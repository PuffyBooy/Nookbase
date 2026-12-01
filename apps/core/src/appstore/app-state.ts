import { z } from 'zod';
import {
  APP_BACKUP_MAX_FILES,
  APP_IMPORT_CONFIG_MAX,
  APP_BACKUP_SCHEDULE_DEFAULT,
  APP_HISTORY_MAX,
  appBackupScheduleSchema,
  appTemplateMetaSchema,
  installedAppIdSchema,
  type AppBackupSchedule,
  type AppTemplateMeta,
} from '@hz/shared';
import type { Db } from '../db/index.js';
import { settings } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { eq } from 'drizzle-orm';

/**
 * M29 per-app state without a migration (settings table, one row per app and
 * kind, keyed by the validated database id of the app):
 * - apps.history.<id>: the rendered compose.yml, template metadata and plain
 *   values of the version that runs now and of up to APP_HISTORY_MAX earlier
 *   ones (rollback). No secrets: those stay encrypted in the apps row.
 * - apps.backup.<id>: backup schedule, last backup time and error.
 * - apps.https.<id> (M43): ports shared as HTTPS on the tailnet (app.https), by
 *   parameter key: the HTTPS port, the loopback port and the host's ts.net name.
 * - apps.imports.<id> (2026-12-01): names and times of the import configurations
 *   the hub wrote to <app>/data/import (template `importConfigs`).
 */

const valueSchema = z.union([z.string().max(8192), z.number(), z.boolean()]);
const entrySchema = z.strictObject({
  version: z.string().max(40),
  compose: z.string().max(64 * 1024),
  meta: appTemplateMetaSchema,
  values: z.record(z.string().max(40), valueSchema),
  /** When this version was written (ms). */
  at: z.number().int(),
});
export type HistoryEntry = z.infer<typeof entrySchema>;
const historySchema = z.strictObject({
  current: entrySchema.nullable(),
  /** Earlier versions, newest first, each with the time it was replaced. */
  previous: z.array(entrySchema.extend({ replacedAt: z.number().int() })).max(APP_HISTORY_MAX),
});
export type AppHistory = z.infer<typeof historySchema>;

const backupStateSchema = z.strictObject({
  schedule: appBackupScheduleSchema,
  lastBackupAt: z.number().int().nullable(),
  lastError: z.string().max(300).nullable(),
  /** Archives the agent reported as not restorable (links in data/). */
  unrestorable: z.array(z.string().max(80)).max(APP_BACKUP_MAX_FILES).default([]),
});
export type BackupState = z.output<typeof backupStateSchema>;

const httpsStateSchema = z.record(
  z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/),
  z.strictObject({
    httpsPort: z.number().int(),
    port: z.number().int(),
    dnsName: z.string().max(253).nullable(),
  }),
);
export type HttpsState = z.infer<typeof httpsStateSchema>;

const importsStateSchema = z
  .array(z.strictObject({ name: z.string().max(60), at: z.number().int() }))
  .max(APP_IMPORT_CONFIG_MAX);
export type ImportsState = z.infer<typeof importsStateSchema>;

const key = (kind: 'history' | 'backup' | 'https' | 'imports', id: string): string => {
  // Only database ids of apps (A-Z a-z 0-9 _ -) ever become part of a key.
  const parsed = installedAppIdSchema.parse(id);
  return `apps.${kind}.${parsed}`;
};

export function readHistory(db: Db, id: string): AppHistory {
  const p = historySchema.safeParse(readSetting(db, key('history', id)));
  return p.success ? p.data : { current: null, previous: [] };
}

export function writeHistory(db: Db, id: string, h: AppHistory, now: number): void {
  writeSetting(db, key('history', id), h, now);
}

/** Records the version just written; the one before moves to `previous`. */
export function pushVersion(
  db: Db,
  id: string,
  entry: {
    version: string;
    compose: string;
    meta: AppTemplateMeta;
    values: Record<string, string | number | boolean>;
  },
  now: number,
): void {
  const h = readHistory(db, id);
  const previous = h.current
    ? [{ ...h.current, replacedAt: now }, ...h.previous].slice(0, APP_HISTORY_MAX)
    : h.previous;
  writeHistory(db, id, { current: { ...entry, at: now }, previous }, now);
}

export function readBackupState(db: Db, id: string): BackupState {
  const p = backupStateSchema.safeParse(readSetting(db, key('backup', id)));
  return p.success
    ? p.data
    : {
        schedule: { ...APP_BACKUP_SCHEDULE_DEFAULT },
        lastBackupAt: null,
        lastError: null,
        unrestorable: [],
      };
}

export function writeBackupState(db: Db, id: string, s: BackupState, now: number): void {
  writeSetting(db, key('backup', id), s, now);
}

export function setSchedule(
  db: Db,
  id: string,
  schedule: AppBackupSchedule,
  now: number,
): BackupState {
  const s = { ...readBackupState(db, id), schedule };
  writeBackupState(db, id, s, now);
  return s;
}

export function readHttpsState(db: Db, id: string): HttpsState {
  const p = httpsStateSchema.safeParse(readSetting(db, key('https', id)));
  return p.success ? p.data : {};
}

export function writeHttpsState(db: Db, id: string, s: HttpsState, now: number): void {
  writeSetting(db, key('https', id), s, now);
}

export function readImportsState(db: Db, id: string): ImportsState {
  const p = importsStateSchema.safeParse(readSetting(db, key('imports', id)));
  return p.success ? p.data : [];
}

export function writeImportsState(db: Db, id: string, s: ImportsState, now: number): void {
  writeSetting(db, key('imports', id), s, now);
}

/** Drops the rows of a removed app. */
export function forgetApp(db: Db, id: string): void {
  db.delete(settings)
    .where(eq(settings.key, key('imports', id)))
    .run();
  db.delete(settings)
    .where(eq(settings.key, key('https', id)))
    .run();
  db.delete(settings)
    .where(eq(settings.key, key('history', id)))
    .run();
  db.delete(settings)
    .where(eq(settings.key, key('backup', id)))
    .run();
}

/** Ids with a backup row (for the schedule tick). */
export function backupStateIds(db: Db): string[] {
  return db
    .select({ key: settings.key })
    .from(settings)
    .all()
    .map((r) => r.key)
    .filter((k) => k.startsWith('apps.backup.'))
    .map((k) => k.slice('apps.backup.'.length))
    .filter((id) => installedAppIdSchema.safeParse(id).success);
}

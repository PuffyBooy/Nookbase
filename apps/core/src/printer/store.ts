import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  PRINTER_HISTORY_MAX,
  printerCameraKindSchema,
  printerFileNameSchema,
  printerFingerprintSchema,
  printerHistoryEntrySchema,
  printerHostSchema,
  printerIdSchema,
  printerModelSchema,
  printerNameSchema,
  printerPemSchema,
  printerSerialSchema,
  serverIdSchema,
  type PrinterHistoryEntry,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { DecryptError, type SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import { settings as settingsTable } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';

/**
 * Printers in `settings` (no own table, no migration):
 * - `printer.list`: configs (no secret), pinned certificates included;
 * - `printer.<id>.code`: access code, AES-256-GCM, AAD `settings.printer.<id>.code`;
 * - `printer.<id>.history`: finished prints (newest first, PRINTER_HISTORY_MAX);
 * - `printer.<id>.job`: the print in progress (start time), survives a restart.
 */

const pinSchema = z.object({ fingerprint: printerFingerprintSchema, pem: printerPemSchema });
export type StoredPin = z.infer<typeof pinSchema>;

export const storedPrinterSchema = z.object({
  id: printerIdSchema,
  name: printerNameSchema,
  model: printerModelSchema,
  serverId: serverIdSchema,
  host: printerHostSchema,
  serial: printerSerialSchema,
  controlEnabled: z.boolean(),
  camera: printerCameraKindSchema.nullable(),
  /** M30: friends' print jobs per share link and week, 0 = off. */
  friendJobsPerWeek: z.number().int().min(0).max(20).default(0),
  pins: z.object({
    mqtt: pinSchema.nullable(),
    ftps: pinSchema.nullable(),
    camera: pinSchema.nullable(),
  }),
  /** Files the Zentrale uploaded (only those may be deleted from here). */
  uploaded: z.array(printerFileNameSchema).max(500),
});
export type StoredPrinter = z.infer<typeof storedPrinterSchema>;

const historySchema = z.array(printerHistoryEntrySchema);
const jobSchema = z.object({
  startedAt: z.number(),
  fileName: z.string().max(200).nullable(),
});
export type StoredJob = z.infer<typeof jobSchema>;

const LIST = 'printer.list';

export class PrinterStore {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly now: Clock,
  ) {}

  list(): StoredPrinter[] {
    const raw = readSetting(this.db, LIST);
    if (!Array.isArray(raw)) return [];
    const out: StoredPrinter[] = [];
    for (const r of raw) {
      const p = storedPrinterSchema.safeParse(r);
      if (p.success) out.push(p.data);
    }
    return out;
  }

  get(id: string): StoredPrinter | null {
    return this.list().find((p) => p.id === id) ?? null;
  }

  save(p: StoredPrinter): void {
    const list = this.list();
    const i = list.findIndex((x) => x.id === p.id);
    if (i >= 0) list[i] = p;
    else list.push(p);
    writeSetting(this.db, LIST, list, this.now());
  }

  remove(id: string): void {
    writeSetting(
      this.db,
      LIST,
      this.list().filter((p) => p.id !== id),
      this.now(),
    );
    for (const k of ['code', 'history', 'job']) this.deleteKey(`printer.${id}.${k}`);
  }

  private aad(id: string): string {
    return `settings.printer.${id}.code`;
  }

  setCode(id: string, code: string): void {
    writeSetting(this.db, `printer.${id}.code`, this.box.encrypt(code, this.aad(id)), this.now());
  }

  dropCode(id: string): void {
    this.deleteKey(`printer.${id}.code`);
  }

  codeSet(id: string): boolean {
    return typeof readSetting(this.db, `printer.${id}.code`) === 'string';
  }

  /** null: not set or not readable (other HZ_SECRET_KEY). */
  code(id: string): string | null {
    const enc = readSetting(this.db, `printer.${id}.code`);
    if (typeof enc !== 'string') return null;
    try {
      return this.box.decrypt(enc, this.aad(id));
    } catch (err) {
      if (err instanceof DecryptError) return null;
      throw err;
    }
  }

  history(id: string): PrinterHistoryEntry[] {
    const p = historySchema.safeParse(readSetting(this.db, `printer.${id}.history`) ?? []);
    return p.success ? p.data : [];
  }

  addHistory(id: string, e: PrinterHistoryEntry): void {
    const next = [e, ...this.history(id)].slice(0, PRINTER_HISTORY_MAX);
    writeSetting(this.db, `printer.${id}.history`, next, this.now());
  }

  job(id: string): StoredJob | null {
    const p = jobSchema.safeParse(readSetting(this.db, `printer.${id}.job`));
    return p.success ? p.data : null;
  }

  setJob(id: string, job: StoredJob | null): void {
    if (job === null) this.deleteKey(`printer.${id}.job`);
    else writeSetting(this.db, `printer.${id}.job`, job, this.now());
  }

  private deleteKey(key: string): void {
    this.db.delete(settingsTable).where(eq(settingsTable.key, key)).run();
  }
}

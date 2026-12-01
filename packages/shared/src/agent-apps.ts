import { z } from 'zod';
import { appIdSchema } from './agent-automation.js';

/**
 * M29 backup per app. Kept apart from agent-protocol.ts like agent-ops.ts (that
 * file only spreads `appBackupRpcParams`). Must not import agent-protocol.ts.
 *
 * Layout: /opt/homelab/app-backups/<appId>/<appId>-YYYYMMDD-HHMMSS.tar.zst (UTC),
 * an archive of /opt/homelab/apps/<appId>/data (the only folder app templates
 * mount; compose.yml and .env are rewritten by the core). The agent builds every
 * path itself from appId; no path comes from the wire. Never follows symlinks.
 */

export const APP_BACKUPS_DIR = 'app-backups';

/** HTTPS ports an app may get on the tailnet (`app.https`); 443 stays the hub's. */
export const APP_HTTPS_PORT_MIN = 8443;
export const APP_HTTPS_PORT_MAX = 8499;

export const APP_BACKUP_MAX_FILES = 60;

const appBackupFileName = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])-\d{8}-\d{6}\.tar\.zst$/);

export const appBackupRpcParams = {
  /**
   * tar --zstd of data/ into a hidden temp file (O_EXCL), renamed when complete,
   * then only the newest `keep` archives of the app stay. The app keeps running
   * (files that change while read are a warning). `not_found` when the app has no
   * data folder, `busy` while another action holds the folder.
   * Result: appBackupDataSchema.
   */
  'app.backup': z.strictObject({
    appId: appIdSchema,
    keep: z.number().int().min(1).max(30).default(7),
  }),
  /** Archives of the app (regular files with the agent's own names only). Result: appBackupsDataSchema. */
  'app.backups': z.strictObject({ appId: appIdSchema }),
  /**
   * Swaps data/ of a stopped app for the archive's (same member checks as
   * game.restore, staging in /opt/homelab/apps/.restore-<id>/, the old data stays
   * as .data-before-restore). `busy` while a container of the app runs
   * (label homelab.app). Never starts the app. Result: appRestoreDataSchema.
   */
  'app.restore': z.strictObject({ appId: appIdSchema, fileName: appBackupFileName }),
  /**
   * M43 (2026-12-01): HTTPS on the tailnet for a loopback-only port of an app, so
   * the admin needs no command line (e.g. the Firefly Data Importer, whose bank
   * redirect needs HTTPS). On: `tailscale serve --bg --https=<httpsPort>
   * http://127.0.0.1:<port>` on the host. Off: `tailscale serve --https=<httpsPort> off`.
   * The agent refuses unless a running container of /opt/homelab/apps/<appId>
   * publishes exactly 127.0.0.1:<port>, refuses an httpsPort that serves anything
   * else, and never turns on funnel. Off only removes its own handler.
   * Result: appHttpsDataSchema.
   */
  'app.https': z.strictObject({
    appId: appIdSchema,
    port: z.number().int().min(1024).max(65535),
    httpsPort: z.number().int().min(APP_HTTPS_PORT_MIN).max(APP_HTTPS_PORT_MAX),
    enable: z.boolean(),
  }),
} as const;

export const appHttpsDataSchema = z.strictObject({
  enabled: z.boolean(),
  /** The host's MagicDNS name ("heimserver.tail1234.ts.net"), null when unknown. */
  dnsName: z
    .string()
    .max(253)
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/)
    .nullable(),
});
export type AppHttpsData = z.infer<typeof appHttpsDataSchema>;

export const appBackupDataSchema = z.strictObject({
  fileName: appBackupFileName,
  sizeBytes: z.number().int().nonnegative(),
  /** Some files changed while they were read. */
  changed: z.boolean(),
  /**
   * False when data/ holds symlinks, hard links or special files: the archive
   * keeps them but app.restore refuses such archives.
   */
  restorable: z.boolean(),
});
export type AppBackupData = z.infer<typeof appBackupDataSchema>;

export const appBackupsDataSchema = z.strictObject({
  files: z
    .array(
      z.strictObject({
        fileName: appBackupFileName,
        sizeBytes: z.number().int().nonnegative(),
        mtimeMs: z.number().int().nonnegative(),
      }),
    )
    .max(APP_BACKUP_MAX_FILES),
});
export type AppBackupsData = z.infer<typeof appBackupsDataSchema>;

export const appRestoreDataSchema = z.strictObject({ entries: z.number().int().nonnegative() });
export type AppRestoreData = z.infer<typeof appRestoreDataSchema>;

import { z } from 'zod';
import {
  printerAccessCodeSchema,
  printerCameraKindSchema,
  printerFileNameSchema,
  printerFileSchema,
  printerFingerprintSchema,
  printerHostSchema,
  printerIdSchema,
  printerModelSchema,
  printerPrintJobSchema,
  printerSerialSchema,
  printerSpeedSchema,
  printerStatusDataSchema,
} from '../agent-printer.js';
import { serverIdSchema } from './servers.js';

/**
 * M30 3D-Drucker Bambu Lab (docs/M30-BAMBU-PLAN.md). Module `printer` (off by
 * default, switching on needs step-up). Every route needs the admin session; the
 * two wall routes also accept a wall device. Module off: 404 module_disabled.
 *
 * A printer is reached through the agent of `serverId` in the same LAN (MQTT over
 * TLS 8883, FTPS 990, camera 6000 or RTSPS 322). The access code is stored AES-256-GCM
 * encrypted (AAD `settings.printer.<id>.code`) and never returned: views carry
 * only `accessCodeSet`. Changing host or serial without a new code drops the
 * stored code and the pinned certificates (they belong to that device).
 *
 * Trust on first use: POST probe shows the certificate fingerprints the printer
 * presents; POST trust stores them only if a fresh probe still shows exactly the
 * confirmed fingerprints. Without a pinned MQTT certificate nothing connects.
 *
 * Routes:
 * GET    /api/printer                         -> PrinterListResponse
 * POST   /api/printer                         PrinterCreateRequest -> PrinterView (max PRINTER_MAX)
 * PUT    /api/printer/:id                     PrinterUpdateRequest -> PrinterView
 * DELETE /api/printer/:id                     -> 204 (disconnects the agent session)
 * POST   /api/printer/:id/probe               {} -> PrinterProbeResponse
 * POST   /api/printer/:id/trust               PrinterTrustRequest -> PrinterView (409 cert_changed)
 * POST   /api/printer/:id/control             PrinterControlRequest -> 204 (pause, resume, light, speed)
 * POST   /api/printer/:id/stop                PrinterStopRequest -> 204; step-up, name must match
 * POST   /api/printer/:id/print               PrinterPrintRequest -> 204; step-up
 * GET    /api/printer/:id/files               -> PrinterFilesResponse
 * POST   /api/printer/:id/files?name=<name>   body application/octet-stream (.3mf/.gcode,
 *                                             <= PRINTER_UPLOAD_MAX_BYTES) -> PrinterFilesResponse
 * DELETE /api/printer/:id/files/:name         -> 204; only files the Zentrale uploaded (403 otherwise)
 * GET    /api/printer/:id/camera              -> image/jpeg (no-store); 404 no_camera, 409 offline
 * GET    /api/printer/:id/history             -> PrinterHistoryResponse
 * GET    /api/printer/wall                    -> PrinterWallResponse (wall device or admin)
 * GET    /api/printer/wall/camera?i=<n>       -> image/jpeg (wall device or admin)
 *
 * Control (pause/resume/light/speed/stop/print) needs `controlEnabled` (the admin
 * confirms that LAN mode plus developer mode are on at the printer), else 409
 * control_disabled. Push alerts: print finished (info), failed/HMS error (warn/crit),
 * paused (warn), offline > 10 min while printing (warn).
 */

export const PRINTER_MAX = 4;
/** Offline this long during a print raises a warn alert. */
export const PRINTER_OFFLINE_ALERT_MS = 10 * 60_000;
/** Prints kept in the history. */
export const PRINTER_HISTORY_MAX = 200;

export const printerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[\p{L}\p{N} ._()-]+$/u, { message: 'Buchstaben, Ziffern, Leerzeichen und ._()-' });

export const printerParamsSchema = z.strictObject({ id: printerIdSchema });
export const printerFileParamsSchema = z.strictObject({
  id: printerIdSchema,
  name: printerFileNameSchema,
});
export const printerUploadQuerySchema = z.strictObject({ name: printerFileNameSchema });
/** Cache buster of camera images (ignored by the core). */
const cacheBuster = z
  .string()
  .regex(/^\d{1,15}$/)
  .optional();
export const printerWallCameraQuerySchema = z.strictObject({
  i: z.coerce
    .number()
    .int()
    .min(0)
    .max(PRINTER_MAX - 1),
  t: cacheBuster,
});
/** Camera of the admin page: only the cache buster. */
export const printerCameraQuerySchema = z.strictObject({ t: cacheBuster });

const friendJobsSchema = z.number().int().min(0).max(20);

export const printerCreateRequestSchema = z.strictObject({
  name: printerNameSchema,
  model: printerModelSchema,
  serverId: serverIdSchema,
  host: printerHostSchema,
  serial: printerSerialSchema,
  accessCode: printerAccessCodeSchema,
  /** LAN mode and developer mode are on at the printer (allows control). */
  controlEnabled: z.boolean().default(false),
  /** null = model default. */
  camera: printerCameraKindSchema.nullable().default(null),
  /** M30: friends' print jobs per share link and week (api/printer-jobs.ts), 0 = off. */
  friendJobsPerWeek: friendJobsSchema.default(0),
});
export type PrinterCreateRequest = z.input<typeof printerCreateRequestSchema>;

export const printerUpdateRequestSchema = z
  .strictObject({
    name: printerNameSchema,
    model: printerModelSchema,
    serverId: serverIdSchema,
    host: printerHostSchema,
    serial: printerSerialSchema,
    accessCode: printerAccessCodeSchema,
    controlEnabled: z.boolean(),
    camera: printerCameraKindSchema.nullable(),
    friendJobsPerWeek: friendJobsSchema,
  })
  .partial()
  .refine((b) => Object.keys(b).length >= 1, { message: 'at least one field' });
export type PrinterUpdateRequest = z.infer<typeof printerUpdateRequestSchema>;

export const printerPinViewSchema = z.strictObject({
  mqtt: printerFingerprintSchema.nullable(),
  ftps: printerFingerprintSchema.nullable(),
  camera: printerFingerprintSchema.nullable(),
});

/** Live part (from the agent, refreshed every few seconds). */
export const printerLiveSchema = printerStatusDataSchema.extend({
  /** Finish time (now + remaining), only while printing. */
  finishAt: z.iso.datetime().nullable(),
});
export type PrinterLive = z.infer<typeof printerLiveSchema>;

/** Why there is no live state: agent offline, agent too old, certificate not confirmed. */
export const printerProblemSchema = z.enum([
  'agent_offline',
  'agent_outdated',
  'not_trusted',
  'no_code',
]);
export type PrinterProblem = z.infer<typeof printerProblemSchema>;

export const printerViewSchema = z.strictObject({
  id: printerIdSchema,
  name: printerNameSchema,
  model: printerModelSchema,
  serverId: serverIdSchema,
  host: printerHostSchema,
  serial: printerSerialSchema,
  accessCodeSet: z.boolean(),
  controlEnabled: z.boolean(),
  /** Effective camera kind (setting or model default). */
  camera: printerCameraKindSchema,
  friendJobsPerWeek: friendJobsSchema,
  pins: printerPinViewSchema,
  live: printerLiveSchema.nullable(),
  problem: printerProblemSchema.nullable(),
});
export type PrinterView = z.infer<typeof printerViewSchema>;

export const printerListResponseSchema = z.strictObject({
  printers: z.array(printerViewSchema).max(PRINTER_MAX),
});
export type PrinterListResponse = z.infer<typeof printerListResponseSchema>;

const certViewSchema = z.strictObject({
  fingerprint: printerFingerprintSchema,
  subject: z.string().max(200),
  issuer: z.string().max(200),
  validTo: z.iso.datetime(),
});
export const printerProbeResponseSchema = z.strictObject({
  mqtt: certViewSchema.nullable(),
  ftps: certViewSchema.nullable(),
  camera: certViewSchema.nullable(),
});
export type PrinterProbeResponse = z.infer<typeof printerProbeResponseSchema>;

export const printerTrustRequestSchema = z.strictObject({
  mqtt: printerFingerprintSchema,
  ftps: printerFingerprintSchema.nullable(),
  camera: printerFingerprintSchema.nullable(),
});
export type PrinterTrustRequest = z.infer<typeof printerTrustRequestSchema>;

export const printerControlRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pause') }),
  z.strictObject({ kind: z.literal('resume') }),
  z.strictObject({ kind: z.literal('light'), on: z.boolean() }),
  z.strictObject({ kind: z.literal('speed'), level: printerSpeedSchema }),
]);
export type PrinterControlRequest = z.infer<typeof printerControlRequestSchema>;

/** Cancel: step-up plus the printer name typed in. */
export const printerStopRequestSchema = z.strictObject({ confirmName: z.string().max(40) });
export const printerPrintRequestSchema = printerPrintJobSchema;
export type PrinterPrintRequest = z.input<typeof printerPrintRequestSchema>;

export const printerFileViewSchema = printerFileSchema.extend({
  /** Uploaded by the Zentrale (only those can be deleted here). */
  ours: z.boolean(),
});
export const printerFilesResponseSchema = z.strictObject({
  files: z.array(printerFileViewSchema).max(500),
});
export type PrinterFilesResponse = z.infer<typeof printerFilesResponseSchema>;

export const printerOutcomeSchema = z.enum(['finished', 'failed', 'cancelled']);
export const printerHistoryEntrySchema = z.strictObject({
  fileName: z.string().max(200).nullable(),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime(),
  durationMin: z.number().int().nonnegative(),
  outcome: printerOutcomeSchema,
  layers: z.number().int().nonnegative().nullable(),
});
export type PrinterHistoryEntry = z.infer<typeof printerHistoryEntrySchema>;
export const printerHistoryResponseSchema = z.strictObject({
  entries: z.array(printerHistoryEntrySchema).max(PRINTER_HISTORY_MAX),
  stats: z.strictObject({
    prints: z.number().int().nonnegative(),
    finished: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    totalMin: z.number().int().nonnegative(),
  }),
});
export type PrinterHistoryResponse = z.infer<typeof printerHistoryResponseSchema>;

/** Wall: no ids, no addresses, no serial numbers. */
export const printerWallItemSchema = z.strictObject({
  name: printerNameSchema,
  online: z.boolean(),
  state: printerStatusDataSchema.shape.state,
  fileName: z.string().max(200).nullable(),
  progress: z.number().int().min(0).max(100).nullable(),
  remainingMin: z.number().int().nonnegative().nullable(),
  finishAt: z.iso.datetime().nullable(),
  camera: z.boolean(),
});
export const printerWallResponseSchema = z.strictObject({
  printers: z.array(printerWallItemSchema).max(PRINTER_MAX),
});
export type PrinterWallResponse = z.infer<typeof printerWallResponseSchema>;

/** Fixed error texts the routes may send (`message`), German. */
export const PRINTER_ERRORS = [
  'Agent nicht verbunden',
  'Agent zu alt für den 3D-Drucker, bitte aktualisieren',
  'Drucker nicht erreichbar',
  'Zertifikat des Druckers hat sich geändert',
  'Zugangscode falsch',
  'Zertifikat noch nicht bestätigt',
  'Zugangscode fehlt',
  'Steuern ist ausgeschaltet (Entwicklermodus am Drucker nötig)',
  'Drucker ist beschäftigt',
  'Aktion fehlgeschlagen',
  'Eine Datei mit diesem Namen liegt schon auf dem Drucker',
] as const;

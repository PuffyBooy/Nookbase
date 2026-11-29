import { z } from 'zod';
import {
  ooklaServerIdSchema,
  OOKLA_CLI_VERSION,
  SPEEDTEST_MAX_BYTES,
  SPEEDTEST_MAX_SECONDS,
  speedtestEngineSchema,
} from '../agent-automation.js';
import { serverIdSchema } from './servers.js';

/**
 * M20 "Speedtest-Verlauf" (ROADMAP M20, SPEC 18.3). Module `speedtest` (off by default).
 *
 * One chosen server (usually the home server) runs `speedtest.run` every
 * `intervalHours` and on "Jetzt messen". Engine: the official Ookla Speedtest CLI
 * (default once the admin accepted the Ookla terms and it is installed on the chosen
 * server), else the built-in Cloudflare measurement (speed.cloudflare.com). When Ookla
 * fails, the same run falls back to Cloudflare; every result records its engine.
 * Results are kept SPEEDTEST_KEEP_DAYS days. A Cloudflare test costs up to 2 × maxMb
 * of traffic (shown in the UI); Ookla has no data cap.
 * When `minDownMbps`/`minUpMbps` is set and SPEEDTEST_SLOW_STREAK results in a row
 * are below, warn alert `speedtest:slow` ("Internet langsam: 12,3 Mbit/s statt 50");
 * the next good result resolves it. A failed test is stored with ok=false and error.
 *
 * Routes (admin session):
 * GET  /api/speedtest?days=7|30|90         -> SpeedtestResponse
 * PUT  /api/speedtest/settings             SpeedtestSettingsRequest -> SpeedtestSettings
 * POST /api/speedtest/run                  -> 202 { startedAt }; 409 busy while running,
 *                                             429 within SPEEDTEST_MANUAL_GAP_MS of the last start,
 *                                             409 no_server when no server is chosen/online
 * POST /api/speedtest/ookla/install        OoklaInstallRequest -> SpeedtestSettings; step-up.
 *                                             Stores the acceptance time, then the chosen
 *                                             server downloads + verifies the CLI
 *                                             (speedtest.install). 409 without server/offline
 *                                             or busy, 502/504 when the install failed (the
 *                                             acceptance stays).
 * DELETE /api/speedtest/ookla              -> OoklaWithdrawResponse; withdraws the acceptance,
 *                                             Cloudflare measures again; the server deletes
 *                                             the CLI when online (removed). 409 busy while
 *                                             an install runs.
 */

export const SPEEDTEST_INTERVALS = [1, 2, 3, 4, 6, 12, 24] as const;
export const SPEEDTEST_KEEP_DAYS = 90;
export const SPEEDTEST_SLOW_STREAK = 3;
export const SPEEDTEST_MANUAL_GAP_MS = 5 * 60_000;

export const speedtestSettingsSchema = z.strictObject({
  serverId: serverIdSchema.nullable(),
  intervalHours: z.union(SPEEDTEST_INTERVALS.map((h) => z.literal(h))),
  /** Data cap per direction and test, MB (also caps the traffic per test). */
  maxMb: z
    .number()
    .int()
    .min(10)
    .max(SPEEDTEST_MAX_BYTES / (1024 * 1024)),
  maxSeconds: z.number().int().min(3).max(SPEEDTEST_MAX_SECONDS),
  minDownMbps: z.number().positive().max(100_000).nullable(),
  minUpMbps: z.number().positive().max(100_000).nullable(),
  /** Wanted engine. `ookla` is only used once accepted and installed (`ookla` below). */
  engine: speedtestEngineSchema.default('ookla'),
  /** Optional fixed Ookla server (`--server-id`); null = the CLI picks the nearest. */
  ooklaServerId: ooklaServerIdSchema.nullable().default(null),
  /** Read-only state, changed only through the ookla routes. */
  ookla: z
    .strictObject({
      /** When the admin accepted the Ookla license + GDPR terms (null = not accepted). */
      acceptedAt: z.number().int().nullable(),
      /** Last successful install. Ookla runs only on this server. */
      installed: z
        .strictObject({
          serverId: serverIdSchema,
          version: z.string().max(20),
          at: z.number().int(),
        })
        .nullable(),
    })
    .default({ acceptedAt: null, installed: null }),
});
export type SpeedtestSettings = z.infer<typeof speedtestSettingsSchema>;

/** Engine the next run uses: ookla only when wanted, accepted and installed on serverId. */
export function effectiveSpeedtestEngine(
  s: Pick<SpeedtestSettings, 'engine' | 'ookla' | 'serverId'>,
): z.infer<typeof speedtestEngineSchema> {
  return s.engine === 'ookla' &&
    s.ookla.acceptedAt !== null &&
    s.ookla.installed !== null &&
    s.serverId !== null &&
    s.ookla.installed.serverId === s.serverId &&
    s.ookla.installed.version === OOKLA_CLI_VERSION
    ? 'ookla'
    : 'cloudflare';
}

export const defaultSpeedtestSettings: SpeedtestSettings = {
  serverId: null,
  intervalHours: 6,
  maxMb: 100,
  maxSeconds: 10,
  minDownMbps: null,
  minUpMbps: null,
  engine: 'ookla',
  ooklaServerId: null,
  ookla: { acceptedAt: null, installed: null },
};

/**
 * `ookla` (acceptance/install state) is not settable here, only via the ookla routes.
 * Built without the defaults of speedtestSettingsSchema, so a missing key stays missing.
 */
export const speedtestSettingsRequestSchema = speedtestSettingsSchema
  .omit({ ookla: true, engine: true, ooklaServerId: true })
  .extend({ engine: speedtestEngineSchema, ooklaServerId: ooklaServerIdSchema.nullable() })
  .partial()
  .refine((v) => Object.keys(v).length >= 1, { message: 'nothing to update' });

/** Both terms must be accepted explicitly (checkboxes in the UI). */
export const ooklaInstallRequestSchema = z.strictObject({
  acceptLicense: z.literal(true),
  acceptGdpr: z.literal(true),
});
export type OoklaInstallRequest = z.infer<typeof ooklaInstallRequestSchema>;

export const ooklaWithdrawResponseSchema = z.strictObject({
  settings: speedtestSettingsSchema,
  /** The server deleted the CLI (false: offline or it failed; a new install overwrites it). */
  removed: z.boolean(),
});
export type OoklaWithdrawResponse = z.infer<typeof ooklaWithdrawResponseSchema>;

export const speedtestResultSchema = z.strictObject({
  id: z.number().int(),
  at: z.number().int(),
  serverId: serverIdSchema,
  trigger: z.enum(['schedule', 'manual']),
  ok: z.boolean(),
  downloadMbps: z.number().nullable(),
  uploadMbps: z.number().nullable(),
  latencyMs: z.number().nullable(),
  jitterMs: z.number().nullable(),
  /** Traffic of the test (down + up). */
  bytes: z.number().int().nonnegative(),
  /** Engine that measured this result (also of a failed one: the last one tried). */
  engine: speedtestEngineSchema,
  /** Ookla was wanted but failed; Cloudflare measured instead. */
  fallback: z.boolean(),
  /** Cloudflare data center ("VIE"). */
  colo: z.string().max(8).nullable(),
  /** Ookla server ("Magenta · Wien"). */
  location: z.string().max(170).nullable(),
  /** German short error when ok=false ("Server offline", "Zeitüberschreitung"). */
  error: z.string().max(200).nullable(),
});
export type SpeedtestResult = z.infer<typeof speedtestResultSchema>;

export const speedtestQuerySchema = z.strictObject({
  days: z.coerce
    .number()
    .int()
    .refine((d) => d === 7 || d === 30 || d === 90, { message: '7, 30 or 90' })
    .default(7),
});

export const speedtestSummarySchema = z.strictObject({
  count: z.number().int().nonnegative(),
  avgDownMbps: z.number().nullable(),
  avgUpMbps: z.number().nullable(),
  avgLatencyMs: z.number().nullable(),
  minDownMbps: z.number().nullable(),
  maxDownMbps: z.number().nullable(),
  /** Share of ok results below minDownMbps/minUpMbps (0..1), null without limits. */
  slowShare: z.number().min(0).max(1).nullable(),
});

export const speedtestResponseSchema = z.strictObject({
  settings: speedtestSettingsSchema,
  /** Oldest first, only the requested days. */
  results: z.array(speedtestResultSchema),
  summary: speedtestSummarySchema,
  running: z.boolean(),
  nextRunAt: z.number().int().nullable(),
  /** Engine of the next run (effectiveSpeedtestEngine). */
  engine: speedtestEngineSchema,
  /** The Ookla CLI is being installed on the chosen server. */
  installing: z.boolean(),
});
export type SpeedtestResponse = z.infer<typeof speedtestResponseSchema>;

export const SPEEDTEST_SLOW_ALERT_KEY = 'speedtest:slow';

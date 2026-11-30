import { z } from 'zod';
import { cleanupKindSchema } from '../agent-protocol.js';
import { imageIdSchema, volumeNameSchema } from '../agent-docker.js';
import { containerIdSchema } from './containers.js';
import { serverIdSchema } from './servers.js';

/**
 * M39 Komfort, part 1 (docs/M39-KOMFORT-PLAN.md). No migration, no new agent action:
 *
 * GET  /api/problems?serverId=          -> ProblemsResponse ("Was ist kaputt?", rules only)
 * GET  /api/devices/new                 -> NewDevicesResponse
 * POST /api/devices/new/:id/dismiss {}  -> NewDevicesResponse (never enrolls anything)
 * POST /api/tidy/:serverId/preview {}   -> TidyPreviewResponse (read-only agent calls)
 * POST /api/tidy/:serverId (step-up) TidyRunRequest -> TidyRunResponse
 *
 * The update assistant has no route of its own: it guides through the existing M17,
 * M24 and M25 routes in the web.
 */

/** Relative app path ("/servers/abc", "/cleanup?server=abc"). Never a URL. */
export const comfortHrefSchema = z.string().regex(/^\/[A-Za-z0-9/_?=&.-]{0,200}$/);

// ---------------------------------------------------------------------------
// "Was ist kaputt?"

export const PROBLEM_KINDS = [
  'server_offline',
  'check_down',
  'container_unhealthy',
  'container_exited',
  'container_restarting',
  'backup_failed',
  'disk',
  'ram',
  'cert',
  'alert',
] as const;
export const problemKindSchema = z.enum(PROBLEM_KINDS);
export type ProblemKind = z.infer<typeof problemKindSchema>;

/** Fixed order after the level (index = rank, lower first). */
export const PROBLEM_KIND_RANK: Record<ProblemKind, number> = Object.fromEntries(
  PROBLEM_KINDS.map((k, i) => [k, i]),
) as Record<ProblemKind, number>;

export const PROBLEMS_MAX = 100;

export const problemSchema = z.strictObject({
  /** Dedupe key, the same as the alert key where one exists ("server:<id>:offline"). */
  id: z.string().min(1).max(300),
  kind: problemKindSchema,
  level: z.enum(['warn', 'crit']),
  /** "heimserver offline", "nextcloud ungesund". */
  title: z.string().min(1).max(200),
  serverId: serverIdSchema.nullable(),
  serverName: z.string().max(120).nullable(),
  /** Explanation from fixed rules (German). */
  why: z.string().max(600),
  /** Suggested next step (German). */
  nextStep: z.string().max(300),
  /** Where the next step happens. */
  href: comfortHrefSchema,
  /** Button text for href ("Logs ansehen"). */
  hrefLabel: z.string().min(1).max(60),
  /** The open alert behind this entry: "Warum?" (and the AI on top) work only on alerts. */
  alertId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{8,64}$/)
    .nullable(),
  since: z.iso.datetime().nullable(),
});
export type Problem = z.infer<typeof problemSchema>;

export const problemsQuerySchema = z.strictObject({ serverId: serverIdSchema.optional() });

export const problemsResponseSchema = z.strictObject({
  problems: z.array(problemSchema).max(PROBLEMS_MAX),
  counts: z.strictObject({
    crit: z.number().int().nonnegative(),
    warn: z.number().int().nonnegative(),
  }),
  /** Module ai is on: alert entries offer "KI fragen" inside "Warum?". */
  ai: z.boolean(),
  checkedAt: z.iso.datetime(),
});
export type ProblemsResponse = z.infer<typeof problemsResponseSchema>;

// ---------------------------------------------------------------------------
// "Neues Gerät erkannt"

export const deviceSourceSchema = z.enum(['fritzbox', 'homeassistant']);
export type DeviceSource = z.infer<typeof deviceSourceSchema>;

/** Sources without data in the hub (listed, never scanned). */
export const DEVICE_SKIPPED = ['tailscale'] as const;
export const deviceSkippedSchema = z.enum(DEVICE_SKIPPED);

/** sha256 prefix of source + MAC or name: the settings never hold a MAC. */
export const newDeviceIdSchema = z.string().regex(/^[a-f0-9]{16}$/);
export const newDeviceParamsSchema = z.strictObject({ id: newDeviceIdSchema });

export const NEW_DEVICES_MAX = 20;
/** Devices seen after the baseline (oldest dropped first). */
export const DEVICES_FRESH_MAX = 1000;
/** Baseline and dismissed ids: kept generously, only beyond this the oldest go. */
export const DEVICES_QUIET_MAX = 20_000;

export const newDeviceSchema = z.strictObject({
  id: newDeviceIdSchema,
  source: deviceSourceSchema,
  /** Host name of the box or HA friendly name. */
  name: z.string().min(1).max(200),
  /** "WLAN", "LAN", "Licht im Wohnzimmer". */
  detail: z.string().max(200),
  /** LAN address from the box (the admin sees it there too); null for HA. */
  ip: z.string().max(45).nullable(),
  firstSeenAt: z.iso.datetime(),
  /** "Anbinden" opens the M11 enrollment dialog (a computer, not an HA entity). */
  enrollable: z.boolean(),
});
export type NewDevice = z.infer<typeof newDeviceSchema>;

export const newDevicesResponseSchema = z.strictObject({
  devices: z.array(newDeviceSchema).max(NEW_DEVICES_MAX),
  /** Sources that were read (module on and set up). */
  sources: z.array(deviceSourceSchema),
  skipped: z.array(deviceSkippedSchema),
});
export type NewDevicesResponse = z.infer<typeof newDevicesResponseSchema>;

// ---------------------------------------------------------------------------
// Aufräumen

export const tidyParamsSchema = z.strictObject({ serverId: serverIdSchema });

/** System kinds offered here; docker-images is covered by the image list. */
export const TIDY_SYSTEM_KINDS = [
  'apt-cache',
  'old-kernels',
  'journal',
  'docker-build-cache',
] as const;
export const tidySystemKindSchema = cleanupKindSchema.extract([...TIDY_SYSTEM_KINDS]);
export type TidySystemKind = z.infer<typeof tidySystemKindSchema>;

export const TIDY_SYSTEM_LABEL: Record<TidySystemKind, string> = {
  'apt-cache': 'Paket-Cache (APT)',
  'old-kernels': 'Alte Kernel',
  journal: 'Alte Logs (Journal)',
  'docker-build-cache': 'Docker-Build-Cache',
};

export const TIDY_ITEMS_MAX = 200;

export const tidyImageSchema = z.strictObject({
  id: imageIdSchema,
  /** "nginx:1.25" or "<ohne Namen>". */
  label: z.string().max(300),
  sizeBytes: z.number().nonnegative(),
  createdAt: z.iso.datetime(),
});
export const tidyVolumeSchema = z.strictObject({
  name: volumeNameSchema,
  sizeBytes: z.number().nonnegative().nullable(),
  composeProject: z.string().max(100).nullable(),
});
export const tidyContainerSchema = z.strictObject({
  id: containerIdSchema,
  name: z.string().max(256),
  image: z.string().max(300),
});
export const tidySystemSchema = z.strictObject({
  kind: tidySystemKindSchema,
  label: z.string().max(60),
  bytes: z.number().nonnegative(),
});

export const tidyPreviewResponseSchema = z.strictObject({
  serverId: serverIdSchema,
  serverName: z.string().max(120),
  images: z.array(tidyImageSchema).max(TIDY_ITEMS_MAX),
  volumes: z.array(tidyVolumeSchema).max(TIDY_ITEMS_MAX),
  containers: z.array(tidyContainerSchema).max(TIDY_ITEMS_MAX),
  system: z.array(tidySystemSchema).max(TIDY_SYSTEM_KINDS.length),
  /** Sum of all sizes that are known. */
  totalBytes: z.number().nonnegative(),
  /** Fixed German lines on what is already limited automatically (backups, stack versions). */
  automatic: z.array(z.string().max(200)).max(5),
});
export type TidyPreviewResponse = z.infer<typeof tidyPreviewResponseSchema>;

const uniq = <T>(a: T[]): boolean => new Set(a).size === a.length;

export const tidyRunRequestSchema = z
  .strictObject({
    images: z.array(imageIdSchema).max(TIDY_ITEMS_MAX).refine(uniq).default([]),
    volumes: z.array(volumeNameSchema).max(TIDY_ITEMS_MAX).refine(uniq).default([]),
    containers: z.array(containerIdSchema).max(TIDY_ITEMS_MAX).refine(uniq).default([]),
    system: z.array(tidySystemKindSchema).max(TIDY_SYSTEM_KINDS.length).refine(uniq).default([]),
  })
  .refine((r) => r.images.length + r.volumes.length + r.containers.length + r.system.length > 0, {
    message: 'nothing selected',
  });
export type TidyRunRequest = z.infer<typeof tidyRunRequestSchema>;

/**
 * Per item: done, in_use (used meanwhile, not touched), protected (hz.role or game),
 * running, not_offered (not stopped cleanly), gone (no longer there), failed (agent refused or error).
 */
export const tidyOutcomeSchema = z.enum([
  'done',
  'in_use',
  'protected',
  'running',
  /** Not offered by the preview rule (e.g. crashed with an exit code): kept. */
  'not_offered',
  'gone',
  'failed',
]);
export type TidyOutcome = z.infer<typeof tidyOutcomeSchema>;

export const tidyRunResponseSchema = z.strictObject({
  results: z
    .array(
      z.strictObject({
        kind: z.enum(['image', 'volume', 'container', 'system']),
        ref: z.string().max(300),
        outcome: tidyOutcomeSchema,
      }),
    )
    .max(TIDY_ITEMS_MAX * 3 + TIDY_SYSTEM_KINDS.length),
  /** Bytes the selection was estimated at (preview sizes of the removed items). */
  freedBytes: z.number().nonnegative(),
});
export type TidyRunResponse = z.infer<typeof tidyRunResponseSchema>;

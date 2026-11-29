import { z } from 'zod';
import {
  NAS_MAX_MOUNTS,
  nasHostSchema,
  nasMountNameSchema,
  nasMountStatusSchema,
  smbDomainSchema,
  smbPasswordSchema,
  smbShareSchema,
  smbUserSchema,
  smbVersionSchema,
} from '../agent-nas.js';
import { serverIdSchema } from './servers.js';

/**
 * M41 NAS-Integration tiefer (ROADMAP M41, docs/M41-NAS-PLAN.md). Part of module
 * `storage`. All routes need the admin session; changes that store secrets, move
 * trust or break running containers need step-up.
 *
 * GET    /api/storage/nas                        -> NasResponse
 * PUT    /api/storage/nas/mounts/:name   step-up NasMountInput -> NasResponse (also mounts)
 * POST   /api/storage/nas/mounts/:name/mount     -> NasResponse (mount again / check)
 * POST   /api/storage/nas/mounts/:name/unmount   step-up -> NasResponse
 * DELETE /api/storage/nas/mounts/:name   step-up -> NasResponse (unmount + forget)
 * PUT    /api/storage/nas/ssh            step-up NasSshInput -> NasResponse
 * POST   /api/storage/nas/ssh/key        step-up -> NasResponse (new ed25519 key)
 * POST   /api/storage/nas/ssh/scan               -> NasSshScanResponse
 * POST   /api/storage/nas/ssh/trust      step-up NasSshTrustInput -> NasResponse
 * POST   /api/storage/nas/ssh/refresh            -> NasResponse (409 busy)
 * DELETE /api/storage/nas/ssh            step-up -> NasResponse
 * Errors: 400 invalid_input (also unknown server, password missing on a new mount),
 * 404 not_found (unknown mount), 409 conflict (SSH not set up), 409 busy.
 */

export const nasMountParamsSchema = z.strictObject({ name: nasMountNameSchema });

export const nasMountInputSchema = z.strictObject({
  serverId: serverIdSchema,
  host: nasHostSchema,
  share: smbShareSchema,
  username: smbUserSchema,
  domain: smbDomainSchema.nullable().default(null),
  /** Required for a new mount; missing on an existing one keeps the stored password. */
  password: smbPasswordSchema.optional(),
  vers: smbVersionSchema.default('3.0'),
  readOnly: z.boolean().default(false),
  /** Owner of the files on the server; 1000 fits most containers. */
  uid: z.number().int().min(0).max(65534).default(1000),
  gid: z.number().int().min(0).max(65534).default(1000),
  autoRemount: z.boolean().default(true),
});
export type NasMountInput = z.input<typeof nasMountInputSchema>;

export const nasMountViewSchema = z.strictObject({
  name: nasMountNameSchema,
  serverId: serverIdSchema,
  serverName: z.string().max(64),
  online: z.boolean(),
  host: z.string().max(70),
  share: z.string().max(80),
  username: z.string().max(64),
  domain: z.string().max(64).nullable(),
  /** Only whether a password is stored; never the password. */
  passwordSet: z.boolean(),
  vers: smbVersionSchema,
  readOnly: z.boolean(),
  uid: z.number().int(),
  gid: z.number().int(),
  autoRemount: z.boolean(),
  path: z.string().max(80),
  status: nasMountStatusSchema.nullable(),
  statusAt: z.number().int().nonnegative().nullable(),
});
export type NasMountView = z.infer<typeof nasMountViewSchema>;

// ---- SSH ----------------------------------------------------------------------

export const nasSshInputSchema = z.strictObject({
  host: nasHostSchema,
  port: z.number().int().min(1).max(65535).default(22),
  username: smbUserSchema,
});
export type NasSshInput = z.input<typeof nasSshInputSchema>;

/** OpenSSH style: SHA256:<43 base64 chars, no padding>. */
export const sshFingerprintSchema = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
export const nasSshTrustInputSchema = z.strictObject({ fingerprint: sshFingerprintSchema });

export const nasSshErrorSchema = z.enum([
  /** Host/user or key missing. */
  'not_configured',
  /** No pinned host key yet: "Host-Schlüssel abrufen" first. */
  'host_key_unknown',
  /** The NAS showed another host key than the pinned one; nothing was sent. */
  'host_key_mismatch',
  /** The NAS offers no ssh-ed25519 host key (the only type the Zentrale accepts). */
  'host_key_type',
  /** Key not accepted (authorized_keys). */
  'auth',
  'unreachable',
  'timeout',
  'failed',
]);
export type NasSshError = z.infer<typeof nasSshErrorSchema>;

const bytes = z.number().int().nonnegative();

export const nasSshVolumeSchema = z.strictObject({
  mount: z.string().max(128),
  totalBytes: bytes,
  usedBytes: bytes,
  freeBytes: bytes,
});
export const nasSshRaidSchema = z.strictObject({
  name: z.string().regex(/^md\d{1,3}$/),
  level: z.string().max(16),
  active: z.boolean(),
  /** "[UU_]" style: members up / expected. */
  up: z.number().int().nonnegative(),
  expected: z.number().int().nonnegative(),
  /** Rebuild / check progress in %, null when idle. */
  progress: z.number().min(0).max(100).nullable(),
});
export const nasSshSmartSchema = z.enum([
  'ok',
  'failed',
  /** The NAS user may not read SMART (no root, no sudo rule). */
  'no_permission',
  /** The disk sleeps; it was not woken. */
  'standby',
  'unavailable',
]);
export const nasSshDiskSchema = z.strictObject({
  name: z.string().regex(/^(?:sd[a-z]{1,2}|nvme\d{1,2}n\d{1,2})$/),
  model: z.string().max(64).nullable(),
  sizeBytes: bytes,
  rotational: z.boolean(),
  smart: nasSshSmartSchema,
  temperatureC: z.number().int().min(-40).max(150).nullable(),
  powerOnHours: z.number().int().nonnegative().nullable(),
  /** Reallocated + pending sectors (ATA), media errors (NVMe). */
  badSectors: z.number().int().nonnegative().nullable(),
});
export const nasSshStatusSchema = z.strictObject({
  /** `uname -snrm`. */
  system: z.string().max(200).nullable(),
  volumes: z.array(nasSshVolumeSchema).max(32),
  raid: z.array(nasSshRaidSchema).max(16),
  disks: z.array(nasSshDiskSchema).max(16),
  /** Share names from `testparm -s`; null: not readable for the NAS user. */
  shares: z.array(z.string().max(80)).max(64).nullable(),
});
export type NasSshStatus = z.infer<typeof nasSshStatusSchema>;

export const nasSshViewSchema = z.strictObject({
  host: z.string().max(70).nullable(),
  port: z.number().int(),
  username: z.string().max(64).nullable(),
  /** authorized_keys line with `restrict` (public key only). */
  authorizedKey: z.string().max(200).nullable(),
  keyCreatedAt: z.number().int().nonnegative().nullable(),
  hostKey: z
    .strictObject({
      fingerprint: sshFingerprintSchema,
      algo: z.string().max(40),
      pinnedAt: z.number().int().nonnegative(),
    })
    .nullable(),
  running: z.boolean(),
  status: nasSshStatusSchema.nullable(),
  statusAt: z.number().int().nonnegative().nullable(),
  error: nasSshErrorSchema.nullable(),
  errorAt: z.number().int().nonnegative().nullable(),
});
export type NasSshView = z.infer<typeof nasSshViewSchema>;

export const nasSshScanResponseSchema = z.strictObject({
  fingerprint: sshFingerprintSchema,
  algo: z.string().max(40),
  /** Same as the pinned key. */
  pinned: z.boolean(),
  /** A key is pinned and this one differs. */
  changed: z.boolean(),
});
export type NasSshScanResponse = z.infer<typeof nasSshScanResponseSchema>;

export const nasResponseSchema = z.strictObject({
  mountRoot: z.literal('/opt/homelab/nas'),
  mounts: z.array(nasMountViewSchema).max(NAS_MAX_MOUNTS),
  ssh: nasSshViewSchema,
});
export type NasResponse = z.infer<typeof nasResponseSchema>;

export const NAS_MOUNT_ROOT = '/opt/homelab/nas' as const;
export const nasAlertKey = (
  part: { kind: 'mount'; name: string } | { kind: 'ssh' } | { kind: 'hostkey' },
): string => (part.kind === 'mount' ? `nas:mount:${part.name}` : `nas:${part.kind}`);
export const NAS_ALERT_PREFIX = 'nas:';

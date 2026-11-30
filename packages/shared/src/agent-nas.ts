import { z } from 'zod';

/**
 * M41: an SMB share of a NAS in the LAN, mounted by the agent of one server
 * (usually the home server) at /opt/homelab/nas/<name>.
 *
 * - The mount point is never sent: the agent derives it from `name`.
 * - Host: a private IPv4 address (10/8, 172.16/12, 192.168/16) or `<label>.local`.
 * - Share, user and domain use small fixed character sets, so nothing can break
 *   out of the UNC path, the `-o` option list or the credentials file.
 * - The password only travels in `nas.mount` when the core sets or replaces it.
 *   The agent writes it to /opt/homelab/nas/.credentials/<name> (folder 0700,
 *   file 0600, root, never through a symlink); `mount` only gets
 *   `credentials=<that file>`. It is never logged, never echoed in a result.
 * - Without `password`, `nas.mount` reuses the existing credentials file
 *   (automatic remount); a missing file is reported as `credentials: false`.
 *
 * Kept apart from agent-protocol.ts like agent-backup-target.ts (that file only
 * spreads `nasRpcParams`). Must not import agent-protocol.ts.
 */

/** Below the homelab root (/opt/homelab/nas/<name>). */
export const NAS_DIR = 'nas';
/** Below NAS_DIR; a dot name, so it can never be a mount name. */
export const NAS_CREDENTIALS_DIR = '.credentials';
export const NAS_MAX_MOUNTS = 8;

export const nasMountNameSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/);

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const LOCAL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/;

/** A host in the own LAN: private IPv4 (not .0 / .255 of a /24) or an mDNS name. */
export function isPrivateLanHost(host: string): boolean {
  if (LOCAL_NAME.test(host)) return true;
  if (!IPV4.test(host)) return false;
  const [a, b, , d] = host.split('.').map(Number) as [number, number, number, number];
  if (d === 0 || d === 255) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export const nasHostSchema = z
  .string()
  .min(1)
  .max(70)
  .transform((h) => h.toLowerCase())
  .refine(isPrivateLanHost, { message: 'private LAN IPv4 or <name>.local only' });

/** SMB share name: no slash, backslash, comma, space, quote or leading dot. */
export const smbShareSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/)
  .refine((s) => !s.includes('..') && !s.endsWith('.'), { message: 'invalid share name' });
export const smbUserSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/);
export const smbDomainSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,63}$/);
/** One line in the credentials file: no control characters (no \n, \r, \0). */
export const smbPasswordSchema = z
  .string()
  .min(1)
  .max(256)
  // eslint-disable-next-line no-control-regex
  .refine((p) => !/[\u0000-\u001f\u007f]/.test(p), { message: 'invalid characters' });
export const smbVersionSchema = z.enum(['3.1.1', '3.0', '2.1']);
const ownerId = z.number().int().min(0).max(65534);

export const nasRpcParams = {
  /**
   * Writes the credentials file (when `password` is set) and mounts
   * //<host>/<share> at /opt/homelab/nas/<name> on the host (mount -t cifs via
   * nsenter, fixed options nosuid,nodev,noexec). Already mounted with the same
   * source: nothing to do. Mounted with another source: refused (unmount first).
   * Result: nasMountStatusSchema.
   */
  'nas.mount': z.strictObject({
    name: nasMountNameSchema,
    host: nasHostSchema,
    share: smbShareSchema,
    username: smbUserSchema,
    domain: smbDomainSchema.nullable().default(null),
    password: smbPasswordSchema.optional(),
    vers: smbVersionSchema.default('3.0'),
    readOnly: z.boolean().default(false),
    uid: ownerId.default(1000),
    gid: ownerId.default(1000),
  }),
  /**
   * Unmounts /opt/homelab/nas/<name> (never lazy: a busy share stays mounted
   * and the result says so). `forget` also deletes the credentials file and the
   * empty mount folder. Result: nasMountStatusSchema.
   */
  'nas.unmount': z.strictObject({ name: nasMountNameSchema, forget: z.boolean().default(false) }),
  /** State of these mounts. Result: nasStatusDataSchema. */
  'nas.status': z.strictObject({
    names: z.array(nasMountNameSchema).max(NAS_MAX_MOUNTS),
  }),
} as const;

/**
 * missing: no folder. not_mounted: folder without a mount. mounted / read_only.
 * stale: mounted but statfs or a listing hung (> 5 s, NAS gone). foreign: a mount
 * with another source or file system sits there; nothing is written.
 */
export const nasMountStateSchema = z.enum([
  'missing',
  'not_mounted',
  'mounted',
  'read_only',
  'stale',
  'foreign',
]);
export type NasMountState = z.infer<typeof nasMountStateSchema>;

const count = z.number().int().nonnegative();

export const nasMountStatusSchema = z.strictObject({
  name: nasMountNameSchema,
  state: nasMountStateSchema,
  /** /opt/homelab/nas/<name> (for bind mounts in compose files). */
  path: z.string().max(80),
  /** Credentials file present. */
  credentials: z.boolean(),
  freeBytes: count.nullable(),
  totalBytes: count.nullable(),
  /**
   * Why the last mount/unmount did not work. cifs_missing: mount.cifs is not
   * installed on the host. auth: user or password wrong. unreachable: host or
   * share not reachable. busy: still in use (unmount). no_credentials: no file and
   * no password sent. host_exec: the agent may not run host commands. failed: other.
   */
  error: z
    .enum(['cifs_missing', 'auth', 'unreachable', 'busy', 'no_credentials', 'host_exec', 'failed'])
    .nullable(),
});
export type NasMountStatus = z.infer<typeof nasMountStatusSchema>;

export const nasStatusDataSchema = z.strictObject({
  mounts: z.array(nasMountStatusSchema).max(NAS_MAX_MOUNTS),
});
export type NasStatusData = z.infer<typeof nasStatusDataSchema>;

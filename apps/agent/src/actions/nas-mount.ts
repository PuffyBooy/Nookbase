import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rmdir,
  statfs,
  unlink,
  chmod,
  readdir,
} from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  NAS_CREDENTIALS_DIR,
  NAS_DIR,
  nasRpcParams,
  type NasMountState,
  type NasMountStatus,
  type NasStatusData,
  type RpcParams,
} from '@hz/shared';
import { isMissingProgram, type RunResult } from '../exec.js';
import { hostPath } from '../host.js';
import type { DevOf } from './backup-target.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * M41: nas.mount / nas.unmount / nas.status (contract in packages/shared/src/agent-nas.ts).
 *
 * Host paths (seen by the agent through hostRoot like backup-target.ts):
 *   /opt/homelab/nas/<name>                 the mount point (derived, never sent)
 *   /opt/homelab/nas/.credentials/<name>    username/password/domain, 0600, folder 0700
 *
 * - `mount` runs on the host (nsenter), with an argument array built only from values
 *   the schema checked again here (buildMountArgs); the option list never contains
 *   the password, only `credentials=<file>`.
 * - The credentials file is written to a dot-name temp file with O_EXCL|O_NOFOLLOW and
 *   mode 0600, then renamed into place; the folder chain is checked with lstat
 *   (real folders, no symlinks) and the credentials folder is forced to 0700.
 * - Error output of mount/umount is only mapped to a fixed error code; it is never
 *   returned or logged (it can echo the share and user).
 * - One mount or unmount at a time.
 */

const FS_TYPES = new Set(['cifs', 'smb3']);
const HEALTH_TIMEOUT_MS = 5_000;
const MOUNT_TIMEOUT_MS = 30_000;
const CIFS_HELPERS = ['/sbin/mount.cifs', '/usr/sbin/mount.cifs', '/usr/bin/mount.cifs'];
const OPTION_RE = /^[A-Za-z0-9=,._/-]+$/;

let busy = false;
/** Tests only. */
export function resetNasLock(): void {
  busy = false;
}
function acquire(): () => void {
  if (busy) throw new ActionError('busy', 'a nas mount or unmount is already running', false);
  busy = true;
  return () => {
    busy = false;
  };
}

export interface NasPaths {
  /** Host path of the mount point. */
  mountPath: string;
  /** Host path of the credentials file. */
  credPath: string;
  /** Where the agent sees them (hostRoot). */
  nasView: string;
  mountView: string;
  credDirView: string;
  credView: string;
}

export function nasPaths(ctx: Pick<ActionContext, 'homelabRoot' | 'host'>, name: string): NasPaths {
  // Defence in depth: the schema already allows only [a-z0-9-].
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(name)) {
    throw new ActionError('bad_path', 'invalid nas name');
  }
  const nasDir = path.join(ctx.homelabRoot, NAS_DIR);
  const mountPath = path.join(nasDir, name);
  const credPath = path.join(nasDir, NAS_CREDENTIALS_DIR, name);
  return {
    mountPath,
    credPath,
    nasView: hostPath(ctx.host, nasDir),
    mountView: hostPath(ctx.host, mountPath),
    credDirView: hostPath(ctx.host, path.join(nasDir, NAS_CREDENTIALS_DIR)),
    credView: hostPath(ctx.host, credPath),
  };
}

type MountParams = RpcParams<'nas.mount'>;

/**
 * argv of `mount` (without the program). Re-validates every value with the shared
 * schema, so a caller that skipped parseRpc still cannot inject anything.
 */
export function buildMountArgs(
  p: MountParams,
  paths: Pick<NasPaths, 'mountPath' | 'credPath'>,
): string[] {
  const v = nasRpcParams['nas.mount'].parse({ ...p, password: undefined });
  const source = `//${v.host}/${v.share}`;
  const options = [
    `credentials=${paths.credPath}`,
    `vers=${v.vers}`,
    `uid=${v.uid}`,
    `gid=${v.gid}`,
    'file_mode=0660',
    'dir_mode=0770',
    'nosuid',
    'nodev',
    'noexec',
    'iocharset=utf8',
    v.readOnly ? 'ro' : 'rw',
  ].join(',');
  if (!OPTION_RE.test(options)) throw new ActionError('invalid_params', 'invalid mount options');
  if (!path.isAbsolute(paths.mountPath) || path.normalize(paths.mountPath) !== paths.mountPath) {
    throw new ActionError('bad_path', 'invalid mount point');
  }
  return ['-t', 'cifs', '-o', options, source, paths.mountPath];
}

/** Content of the credentials file (one key per line, values checked by the schema). */
export function credentialsText(p: {
  username: string;
  password: string;
  domain: string | null;
}): string {
  // eslint-disable-next-line no-control-regex
  const bad = /[\u0000-\u001f\u007f]/;
  if ([p.username, p.password, p.domain ?? ''].some((x) => bad.test(x))) {
    throw new ActionError('invalid_params', 'invalid credentials');
  }
  return `username=${p.username}\npassword=${p.password}\n${p.domain ? `domain=${p.domain}\n` : ''}`;
}

const devOf: DevOf = (p) =>
  lstat(p).then(
    (s) => s.dev,
    () => null,
  );

/** A real folder (no symlink); created with `mode` when missing. */
async function realDir(p: string, mode: number): Promise<void> {
  let st = await lstat(p).catch(() => null);
  if (!st) {
    try {
      await mkdir(p, { mode });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new ActionError('failed', 'creating a nas folder failed');
      }
    }
    st = await lstat(p).catch(() => null);
  }
  if (!st?.isDirectory() || st.isSymbolicLink()) {
    throw new ActionError('bad_path', 'not a real folder below /opt/homelab/nas');
  }
}

async function ensureCredentialsDir(paths: NasPaths): Promise<void> {
  await realDir(paths.nasView, 0o755);
  await realDir(paths.credDirView, 0o700);
  const st = await lstat(paths.credDirView);
  const euid = process.geteuid?.();
  if (euid !== undefined && st.uid !== euid) {
    throw new ActionError('bad_path', 'credentials folder has a foreign owner');
  }
  if ((st.mode & 0o777) !== 0o700) await chmod(paths.credDirView, 0o700);
}

export async function writeCredentials(
  paths: NasPaths,
  creds: { username: string; password: string; domain: string | null },
): Promise<void> {
  const text = credentialsText(creds);
  await ensureCredentialsDir(paths);
  const tmp = path.join(
    paths.credDirView,
    `.${path.basename(paths.credView)}.${randomBytes(4).toString('hex')}.tmp`,
  );
  const fh = await open(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.chmod(0o600);
    await fh.writeFile(text, 'utf8');
    await fh.sync();
  } catch (err) {
    await fh.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
    throw err instanceof ActionError
      ? err
      : new ActionError('failed', 'writing credentials failed');
  }
  await fh.close();
  // rename replaces a symlink at the target itself, it never follows it.
  try {
    await rename(tmp, paths.credView);
  } catch {
    await unlink(tmp).catch(() => undefined);
    throw new ActionError('failed', 'writing credentials failed');
  }
}

async function hasCredentials(paths: NasPaths): Promise<boolean> {
  const dir = await lstat(paths.credDirView).catch(() => null);
  if (!dir?.isDirectory()) return false;
  const st = await lstat(paths.credView).catch(() => null);
  return !!st?.isFile() && (st.mode & 0o077) === 0;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error('failed'));
      },
    );
  });
}

interface MountEntry {
  source: string;
  fs: string;
  options: string[];
}

const unescape = (x: string) =>
  x.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));

/** The top-most entry of the host mount table for `mountPath` (last line wins). */
export function findMount(text: string, mountPath: string): MountEntry | null {
  let found: MountEntry | null = null;
  for (const line of text.split('\n')) {
    const [src, mnt, fs, opts] = line.split(' ');
    if (!src || !mnt || !fs || !opts) continue;
    if (unescape(mnt) !== mountPath) continue;
    found = { source: unescape(src), fs, options: opts.split(',') };
  }
  return found;
}

async function mountEntry(ctx: ActionContext, mountPath: string): Promise<MountEntry | null> {
  const text = await readFile(path.join(ctx.host.hostProc, '1', 'mounts'), 'utf8').catch(() => '');
  return findMount(text, mountPath);
}

export interface NasOptions {
  dev?: DevOf;
  /** Health probe (statfs + listing); tests inject a hanging one. */
  probe?: (view: string) => Promise<{ free: number; total: number }>;
  healthTimeoutMs?: number;
}

const defaultProbe = async (view: string) => {
  const s = await statfs(view);
  await readdir(view);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
};

export async function mountStatus(
  ctx: ActionContext,
  name: string,
  opts: NasOptions = {},
  expectedSource?: string,
): Promise<NasMountStatus> {
  const paths = nasPaths(ctx, name);
  const base = {
    name,
    path: paths.mountPath,
    credentials: await hasCredentials(paths),
    freeBytes: null,
    totalBytes: null,
    error: null,
  };
  const out = (state: NasMountState, extra: Partial<NasMountStatus> = {}): NasMountStatus => ({
    ...base,
    state,
    ...extra,
  });
  const st = await lstat(paths.mountView).catch(() => null);
  if (!st) return out('missing');
  if (!st.isDirectory()) return out('foreign');
  const entry = await mountEntry(ctx, paths.mountPath);
  if (!entry) return out('not_mounted');
  if (!FS_TYPES.has(entry.fs)) return out('foreign');
  if (expectedSource !== undefined && entry.source.toLowerCase() !== expectedSource.toLowerCase()) {
    return out('foreign');
  }
  const dev = opts.dev ?? devOf;
  const [own, parent] = await Promise.all([dev(paths.mountView), dev(paths.nasView)]);
  if (own === null || parent === null || own === parent) return out('not_mounted');
  const probe = await withTimeout(
    (opts.probe ?? defaultProbe)(paths.mountView),
    opts.healthTimeoutMs ?? HEALTH_TIMEOUT_MS,
  ).catch(() => 'timeout' as const);
  if (probe === 'timeout') return out('stale');
  const state: NasMountState = entry.options.includes('ro') ? 'read_only' : 'mounted';
  return out(state, { freeBytes: probe.free, totalBytes: probe.total });
}

/** Fixed error code from mount's exit; the output itself is never passed on. */
export function mountError(r: RunResult): NasMountStatus['error'] {
  if (r.code === 0) return null;
  const text = `${r.stdout}\n${r.stderr}`;
  if (/error\(13\)|permission denied|error\(1\)|operation not permitted/i.test(text)) return 'auth';
  if (
    /error\((?:2|6|110|111|112|113|115|101)\)|host is down|no route|could not resolve|unable to find suitable address|no such device or address|connection refused|timed out/i.test(
      text,
    )
  ) {
    return 'unreachable';
  }
  if (/bad option|helper program|unknown filesystem type/i.test(text)) return 'cifs_missing';
  return 'failed';
}

async function cifsInstalled(ctx: ActionContext): Promise<boolean> {
  for (const p of CIFS_HELPERS) {
    const st = await lstat(hostPath(ctx.host, p)).catch(() => null);
    if (st && (st.isFile() || st.isSymbolicLink())) return true;
  }
  return false;
}

export async function nasMount(
  params: RpcParams<'nas.mount'>,
  ctx: ActionContext,
  opts: NasOptions = {},
): Promise<NasMountStatus> {
  const release = acquire();
  try {
    const paths = nasPaths(ctx, params.name);
    const source = `//${params.host}/${params.share}`;
    const args = buildMountArgs(params, paths);
    if (params.password !== undefined) {
      await writeCredentials(paths, {
        username: params.username,
        password: params.password,
        domain: params.domain,
      });
    }
    const now = await mountStatus(ctx, params.name, opts, source);
    if (now.state === 'mounted' || now.state === 'read_only') return now;
    if (now.state === 'foreign' || now.state === 'stale') {
      // Another mount (or a hung one) sits there: never mount on top.
      return { ...now, error: now.state === 'stale' ? 'unreachable' : 'failed' };
    }
    if (!now.credentials) return { ...now, error: 'no_credentials' };
    if (ctx.hostExec === 'none') return { ...now, error: 'host_exec' };
    await realDir(paths.nasView, 0o755);
    await realDir(paths.mountView, 0o755);
    if (!(await cifsInstalled(ctx))) {
      return { ...(await mountStatus(ctx, params.name, opts)), error: 'cifs_missing' };
    }
    const r = await ctx.host.exec('mount', args, {
      timeoutMs: MOUNT_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    if (isMissingProgram(r) && r.code !== 127) {
      return { ...(await mountStatus(ctx, params.name, opts)), error: 'host_exec' };
    }
    const after = await mountStatus(ctx, params.name, opts, source);
    const error = r.code === 0 ? null : mountError(r);
    if (error) ctx.log.warn('nas mount failed', { name: params.name, error });
    return {
      ...after,
      error: after.state === 'mounted' || after.state === 'read_only' ? null : (error ?? 'failed'),
    };
  } finally {
    release();
  }
}

export async function nasUnmount(
  params: RpcParams<'nas.unmount'>,
  ctx: ActionContext,
  opts: NasOptions = {},
): Promise<NasMountStatus> {
  const release = acquire();
  try {
    const paths = nasPaths(ctx, params.name);
    const entry = await mountEntry(ctx, paths.mountPath);
    let error: NasMountStatus['error'] = null;
    if (entry) {
      // Only our own kind of mount is taken down.
      if (!FS_TYPES.has(entry.fs)) {
        throw new ActionError('not_allowed', 'not a cifs mount', false);
      }
      if (ctx.hostExec === 'none') {
        return { ...(await mountStatus(ctx, params.name, opts)), error: 'host_exec' };
      }
      const r = await ctx.host.exec('umount', [paths.mountPath], {
        timeoutMs: MOUNT_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      });
      if (r.code !== 0) error = /busy/i.test(`${r.stdout}${r.stderr}`) ? 'busy' : 'failed';
    }
    const after = await mountStatus(ctx, params.name, opts);
    if (
      params.forget &&
      after.state !== 'mounted' &&
      after.state !== 'read_only' &&
      after.state !== 'stale'
    ) {
      const cred = await lstat(paths.credView).catch(() => null);
      if (cred && !cred.isDirectory()) await unlink(paths.credView).catch(() => undefined);
      // rmdir only removes an empty folder; a non-empty one stays.
      if (after.state === 'not_mounted') await rmdir(paths.mountView).catch(() => undefined);
      return { ...(await mountStatus(ctx, params.name, opts)), error };
    }
    return { ...after, error };
  } finally {
    release();
  }
}

export async function nasStatus(
  params: RpcParams<'nas.status'>,
  ctx: ActionContext,
  opts: NasOptions = {},
): Promise<NasStatusData> {
  const mounts: NasMountStatus[] = [];
  for (const name of [...new Set(params.names)]) mounts.push(await mountStatus(ctx, name, opts));
  return { mounts };
}

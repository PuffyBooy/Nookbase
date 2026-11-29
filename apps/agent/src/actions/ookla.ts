import { constants as fsc } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lchown, lstat, mkdir, open, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';
import {
  OOKLA_CLI_VERSION,
  OOKLA_DOWNLOAD_HOST,
  OOKLA_RUN_TIMEOUT_SEC,
  type OoklaInstallData,
  type RpcParams,
  type SpeedtestData,
} from '@hz/shared';
import {
  OOKLA_BIN_NAME,
  OOKLA_DIR_NAME,
  OOKLA_FIXED_ARGS,
  OOKLA_RUN_GID,
  OOKLA_RUN_UID,
  ooklaIdentity,
  runOoklaCli,
  type OoklaIdentity,
  type RunOptions,
} from '../exec.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * Ookla Speedtest CLI (M20): speedtest.install and the `ookla` engine of speedtest.run.
 *
 * License: the CLI is never part of the agent image. The core sends speedtest.install
 * only after the admin accepted the Ookla EULA and GDPR terms in the UI (step-up).
 *
 * Install:
 * - The only download is OOKLA_TARBALLS[arch] = https://install.speedtest.net/app/cli/
 *   ookla-speedtest-<OOKLA_CLI_VERSION>-linux-<arch>.tgz, the official tarball for the
 *   agent's own CPU. No URL comes from the wire; redirects are refused; at most
 *   MAX_TARBALL_BYTES are read.
 * - SHA-256 of the tarball must equal OOKLA_SHA256[arch] before anything is unpacked or
 *   written. A mismatch is refused.
 * - The tarball is gunzipped and parsed here (no tar, no shell); only the regular file
 *   `speedtest` is taken. It is written O_EXCL|O_NOFOLLOW into a temp file and renamed
 *   to <HZ_AGENT_DATA>/speedtest-cli/<version>/speedtest.
 *
 * Layout (the binary is closed source, so it never runs as root):
 * - speedtest-cli/ and speedtest-cli/<version>/: owned by the agent (root), 0755;
 *   speedtest: root, 0755. The run user can read and execute, never write.
 * - speedtest-cli/home/: owned by OOKLA_RUN_UID:OOKLA_RUN_GID (nobody), 0700; HOME and
 *   cwd of the CLI (it keeps its config there).
 * - <HZ_AGENT_DATA> gets o+x (traverse only, no listing) so nobody reaches the binary;
 *   every other file there has its own 0600/0700 mode.
 *
 * Run: exec.ts runOoklaCli as nobody (uid/gid drop, the container's no-new-privileges
 * holds for the child, no file capabilities), fixed argv `--accept-license
 * --accept-gdpr --format=json` plus an optional `--server-id=<n>` (validated number),
 * timeout OOKLA_RUN_TIMEOUT_SEC, stdout/stderr capped at MAX_OUTPUT_BYTES, minimal env,
 * output parsed with zod. Before each run the binary and folders are checked: regular
 * file, one link, owned by the agent, not group/other writable, no setuid/setgid.
 */

export type OoklaArch = 'x86_64' | 'aarch64' | 'armhf';

/**
 * SHA-256 of the official tarballs, version OOKLA_CLI_VERSION. Taken from nixpkgs
 * (pkgs/by-name/oo/ookla-speedtest); the macOS hash of the same list matches Ookla's own
 * Homebrew tap. Bump version and all three hashes together.
 */
export const OOKLA_SHA256: Readonly<Record<OoklaArch, string>> = Object.freeze({
  x86_64: '5690596c54ff9bed63fa3732f818a05dbc2db19ad36ed68f21ca5f64d5cfeeb7',
  aarch64: '3953d231da3783e2bf8904b6dd72767c5c6e533e163d3742fd0437affa431bd3',
  armhf: 'e45fcdebbd8a185553535533dd032d6b10bc8c64eee4139b1147b9c09835d08d',
});

export const OOKLA_TARBALLS: Readonly<Record<OoklaArch, string>> = Object.freeze({
  x86_64: tarballUrl('x86_64'),
  aarch64: tarballUrl('aarch64'),
  armhf: tarballUrl('armhf'),
});

function tarballUrl(arch: OoklaArch): string {
  return `https://${OOKLA_DOWNLOAD_HOST}/app/cli/ookla-speedtest-${OOKLA_CLI_VERSION}-linux-${arch}.tgz`;
}

export const MAX_TARBALL_BYTES = 8 * 1024 * 1024;
export const MAX_BINARY_BYTES = 32 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 64 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

export function ooklaArch(nodeArch: string = process.arch): OoklaArch | null {
  if (nodeArch === 'x64') return 'x86_64';
  if (nodeArch === 'arm64') return 'aarch64';
  if (nodeArch === 'arm') return 'armhf';
  return null;
}

export function ooklaInstallDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), OOKLA_DIR_NAME, OOKLA_CLI_VERSION);
}

export function ooklaBinPath(dataDir: string): string {
  return path.join(ooklaInstallDir(dataDir), OOKLA_BIN_NAME);
}

export function ooklaRootDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), OOKLA_DIR_NAME);
}

/** HOME and cwd of the CLI, owned by the run user. */
export function ooklaHomeDir(dataDir: string): string {
  return path.join(ooklaRootDir(dataDir), 'home');
}

type FetchFn = typeof fetch;

export interface OoklaDeps {
  fetch?: FetchFn;
  /** process.arch by default. */
  arch?: string;
  /** Other pinned hashes: only tests (NODE_ENV=test) with a self-built tarball. */
  pins?: Readonly<Record<OoklaArch, string>>;
}

export { OOKLA_RUN_GID, OOKLA_RUN_UID };

function resolvePins(deps: OoklaDeps): Readonly<Record<OoklaArch, string>> {
  if (deps.pins === undefined) return OOKLA_SHA256;
  if (process.env.NODE_ENV !== 'test') throw new Error('the Ookla checksums are fixed');
  return deps.pins;
}

// ---- install --------------------------------------------------------------------------

/** Downloads one URL, at most `limit` bytes, no redirects. */
async function download(url: string, fetchFn: FetchFn, limit: number): Promise<Buffer> {
  const u = new URL(url);
  // Defense in depth: only the fixed Ookla host over HTTPS.
  if (u.protocol !== 'https:' || u.hostname !== OOKLA_DOWNLOAD_HOST || u.port !== '') {
    throw new ActionError('not_allowed', 'download host not allowed');
  }
  let res: Response;
  try {
    res = await fetchFn(u, {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    // redirect: 'error' rejects the fetch itself (undici: cause "unexpected redirect").
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error && /redirect/i.test(cause.message)) {
      throw new ActionError('failed', 'download redirected, nothing installed', false);
    }
    throw new ActionError('failed', `${OOKLA_DOWNLOAD_HOST} not reachable`, false);
  }
  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    await res.body?.cancel().catch(() => undefined);
    // The core shows "Download umgeleitet, bitte melden": Ookla moved the file.
    throw new ActionError('failed', 'download redirected, nothing installed', false);
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => undefined);
    throw new ActionError('failed', `download failed (status ${res.status})`, false);
  }
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new ActionError('failed', 'download too large', false);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new ActionError('failed', 'download too large', false);
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

export function sha256Matches(data: Buffer, expectedHex: string): boolean {
  const got = createHash('sha256').update(data).digest();
  const want = Buffer.from(expectedHex, 'hex');
  return want.length === 32 && timingSafeEqual(got, want);
}

const cstr = (b: Buffer): string => {
  const nul = b.indexOf(0);
  return (nul === -1 ? b : b.subarray(0, nul)).toString('utf8');
};

/**
 * Returns the content of the regular file `speedtest` (or `./speedtest`) of a tar
 * archive. Everything else (links, folders, other files, pax headers) is skipped.
 */
export function extractFromTar(tar: Buffer, wanted = OOKLA_BIN_NAME): Buffer {
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = cstr(header.subarray(0, 100));
    // The prefix field only exists in POSIX ustar headers ("ustar\0"); GNU headers
    // ("ustar  ") keep other data there.
    const ustar = header.subarray(257, 263).toString('latin1') === 'ustar\0';
    const prefix = ustar ? cstr(header.subarray(345, 500)) : '';
    const sizeText = cstr(header.subarray(124, 136)).trim();
    if (!/^[0-7]{1,12}$/.test(sizeText)) {
      throw new ActionError('failed', 'invalid tarball');
    }
    const size = parseInt(sizeText, 8);
    const type = String.fromCharCode(header[156] ?? 0);
    const full = (prefix ? `${prefix}/${name}` : name).replace(/^\.\//, '');
    const start = off + 512;
    if (start + size > tar.length) throw new ActionError('failed', 'invalid tarball');
    if (full === wanted && (type === '0' || type === '\0')) {
      if (size > MAX_BINARY_BYTES) throw new ActionError('failed', 'binary too large');
      return Buffer.from(tar.subarray(start, start + size));
    }
    off = start + Math.ceil(size / 512) * 512;
  }
  throw new ActionError('failed', 'speedtest binary missing in tarball');
}

const ownUid = (): number | null =>
  typeof process.getuid === 'function' ? process.getuid() : null;

/** Not writable by group/others, no setuid/setgid/sticky. */
const safeMode = (mode: number): boolean => (mode & 0o7022) === 0;

/** mkdir 0755 (EEXIST ok), then: real directory owned by the agent, not group/other writable. */
async function ensureDir(dir: string): Promise<void> {
  try {
    await mkdir(dir, { mode: 0o755 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new ActionError('failed', 'creating the install folder failed');
    }
  }
  const st = await lstat(dir);
  if (!st.isDirectory()) throw new ActionError('failed', 'install folder is not a directory');
  const uid = ownUid();
  if (uid !== null && st.uid !== uid) {
    throw new ActionError('failed', 'install folder has a foreign owner');
  }
  if ((st.mode & 0o7777) !== 0o755) await chmod(dir, 0o755);
}

/** Checks an existing folder of the layout before a run (never creates or fixes it). */
async function checkDir(dir: string): Promise<void> {
  const st = await lstat(dir).catch(() => null);
  const uid = ownUid();
  if (!st || !st.isDirectory() || (uid !== null && st.uid !== uid) || !safeMode(st.mode)) {
    throw new ActionError('failed', 'Ookla install folder is unsafe, install again');
  }
}

/**
 * <HZ_AGENT_DATA> is 0700 in the image; the run user needs to traverse it (x only).
 * Never adds read or write.
 */
async function allowTraverse(dataDir: string, id: OoklaIdentity | null): Promise<void> {
  if (id === null) return;
  const st = await lstat(path.resolve(dataDir));
  if (!st.isDirectory()) throw new ActionError('failed', 'data folder is not a directory');
  if ((st.mode & 0o001) === 0) await chmod(path.resolve(dataDir), (st.mode & 0o7777) | 0o001);
}

/** speedtest-cli/home owned by the run user, 0700, no symlink. */
async function ensureHome(dataDir: string, id: OoklaIdentity | null): Promise<string> {
  const home = ooklaHomeDir(dataDir);
  try {
    await mkdir(home, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new ActionError('failed', 'creating the Ookla home failed');
    }
  }
  const st = await lstat(home);
  if (!st.isDirectory()) throw new ActionError('failed', 'Ookla home is not a directory');
  const want = id?.uid ?? ownUid();
  if (id !== null && (st.uid !== id.uid || st.gid !== id.gid)) {
    await lchown(home, id.uid, id.gid);
  } else if (want !== null && st.uid !== want) {
    throw new ActionError('failed', 'Ookla home has a foreign owner');
  }
  if ((st.mode & 0o7777) !== 0o700) await chmod(home, 0o700);
  return home;
}

async function writeBinary(dir: string, data: Buffer): Promise<void> {
  const tmp = path.join(dir, `.${OOKLA_BIN_NAME}.${randomBytes(6).toString('hex')}`);
  const fh = await open(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o700);
  try {
    await fh.writeFile(data);
    // Read + execute for the unprivileged run user, writable only by the agent.
    await fh.chmod(0o755);
    await fh.sync();
  } catch (err) {
    await fh.close();
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
  await fh.close();
  try {
    await rename(tmp, path.join(dir, OOKLA_BIN_NAME));
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

let installing = false;

export async function installOokla(
  p: RpcParams<'speedtest.install'>,
  dataDir: string,
  deps: OoklaDeps = {},
): Promise<OoklaInstallData> {
  // The schema already demands literal true; checked again so no caller skips it.
  if (p.acceptLicense !== true || p.acceptGdpr !== true) {
    throw new ActionError('not_allowed', 'the Ookla license and GDPR terms must be accepted');
  }
  const pins = resolvePins(deps);
  const arch = ooklaArch(deps.arch);
  if (arch === null) throw new ActionError('failed', 'CPU architecture not supported', false);
  if (installing) throw new ActionError('busy', 'an install is already running', false);
  installing = true;
  try {
    const tgz = await download(OOKLA_TARBALLS[arch], deps.fetch ?? fetch, MAX_TARBALL_BYTES);
    if (!sha256Matches(tgz, pins[arch])) {
      throw new ActionError('failed', 'checksum mismatch, nothing installed');
    }
    let tar: Buffer;
    try {
      tar = gunzipSync(tgz, { maxOutputLength: MAX_BINARY_BYTES + 1024 * 1024 });
    } catch {
      throw new ActionError('failed', 'invalid tarball');
    }
    const bin = extractFromTar(tar);
    const id = ooklaIdentity();
    await allowTraverse(dataDir, id);
    await ensureDir(ooklaRootDir(dataDir));
    const dir = ooklaInstallDir(dataDir);
    await ensureDir(dir);
    await writeBinary(dir, bin);
    await ensureHome(dataDir, id);
    return { version: OOKLA_CLI_VERSION, arch };
  } finally {
    installing = false;
  }
}

// ---- run ------------------------------------------------------------------------------

const num = z.number().finite().nonnegative();
const direction = z.object({
  /** Bytes per second. */
  bandwidth: num,
  bytes: z.number().int().nonnegative(),
  /** Milliseconds. */
  elapsed: z.number().int().nonnegative(),
});
/** The parts of `speedtest --format=json` we use; other keys are ignored. */
export const ooklaResultSchema = z.object({
  type: z.literal('result'),
  ping: z.object({ jitter: num, latency: num }),
  download: direction,
  upload: direction,
  server: z.object({
    id: z.number().int().positive().max(2_147_483_647),
    name: z.string().max(500),
    location: z.string().max(500),
  }),
});

const clean = (s: string): string =>
  s
    // Control characters out of a third-party name (it is shown in the UI).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 80);

const round = (n: number, digits: number) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

/** Parses the CLI's stdout: the last line that is a JSON object of type "result". */
export function parseOoklaOutput(stdout: string): SpeedtestData {
  if (stdout.length > MAX_OUTPUT_BYTES) throw new ActionError('failed', 'output too large');
  const lines = stdout.split('\n').filter((l) => l.trim().startsWith('{'));
  for (const line of lines.reverse()) {
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const r = ooklaResultSchema.safeParse(json);
    if (!r.success) continue;
    const d = r.data;
    return {
      engine: 'ookla',
      downloadMbps: round((d.download.bandwidth * 8) / 1e6, 2),
      uploadMbps: round((d.upload.bandwidth * 8) / 1e6, 2),
      latencyMs: round(d.ping.latency, 1),
      jitterMs: round(d.ping.jitter, 1),
      downloadBytes: d.download.bytes,
      uploadBytes: d.upload.bytes,
      durationMs: d.download.elapsed + d.upload.elapsed,
      colo: null,
      ooklaServer: {
        id: d.server.id,
        name: clean(d.server.name),
        location: clean(d.server.location),
      },
    };
  }
  throw new ActionError('failed', 'unreadable Ookla output');
}

/** The argv of a run: fixed flags plus an optional numeric server id. */
export function ooklaArgs(serverId: number | undefined): string[] {
  const args: string[] = [...OOKLA_FIXED_ARGS];
  if (serverId !== undefined) {
    if (!Number.isInteger(serverId) || serverId <= 0 || serverId > 2_147_483_647) {
      throw new ActionError('invalid_params', 'invalid server id');
    }
    args.push(`--server-id=${serverId}`);
  }
  return args;
}

/** Runs one Ookla test. `not_found` when the CLI is not installed. */
export async function runOokla(
  p: RpcParams<'speedtest.run'>,
  ctx: Pick<ActionContext, 'dataDir'>,
): Promise<SpeedtestData> {
  const bin = ooklaBinPath(ctx.dataDir);
  let st;
  try {
    st = await lstat(bin);
  } catch {
    throw new ActionError('not_found', 'Ookla CLI not installed', false);
  }
  const uid = ownUid();
  if (!st.isFile() || st.nlink !== 1 || (uid !== null && st.uid !== uid) || !safeMode(st.mode)) {
    throw new ActionError('failed', 'Ookla CLI is not a safe file of the agent, install again');
  }
  await checkDir(ooklaRootDir(ctx.dataDir));
  await checkDir(ooklaInstallDir(ctx.dataDir));
  const id = ooklaIdentity();
  await allowTraverse(ctx.dataDir, id);
  const home = await ensureHome(ctx.dataDir, id);
  const args = ooklaArgs(p.ooklaServerId);
  const opts: RunOptions = {
    timeoutMs: OOKLA_RUN_TIMEOUT_SEC * 1000,
    maxBuffer: MAX_OUTPUT_BYTES,
    env: { HOME: home },
  };
  const r = await runOoklaCli(
    bin,
    args,
    { dataDir: ctx.dataDir, version: OOKLA_CLI_VERSION, identity: id, cwd: home },
    opts,
  );
  if (r.error === 'timeout') throw new ActionError('timeout', 'Ookla test timed out', false);
  if (r.error === 'output_too_large') throw new ActionError('failed', 'output too large', false);
  if (r.error !== undefined) throw new ActionError('failed', 'Ookla CLI could not run', false);
  // Never echo the CLI's output into the error (only the exit code).
  if (r.code !== 0) throw new ActionError('failed', `Ookla CLI exited with ${r.code}`, false);
  return parseOoklaOutput(r.stdout);
}

/**
 * speedtest.uninstall: removes <HZ_AGENT_DATA>/speedtest-cli/ (binary, HOME, config).
 * A symlink in its place is only unlinked; rm never follows symlinks inside.
 */
export async function uninstallOokla(dataDir: string): Promise<{ removed: boolean }> {
  if (installing) throw new ActionError('busy', 'an install is running', false);
  const root = ooklaRootDir(dataDir);
  const st = await lstat(root).catch(() => null);
  if (!st) return { removed: false };
  if (!st.isDirectory()) {
    await unlink(root);
    return { removed: true };
  }
  await rm(root, { recursive: true, force: true });
  return { removed: true };
}

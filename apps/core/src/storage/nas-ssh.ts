import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import type { NasSshError, NasSshStatus } from '@hz/shared';

/**
 * M41: read-only status of a NAS over SSH (docs/M41-NAS-PLAN.md).
 *
 * - Own ed25519 key, generated here; the private key is stored AES-256-GCM
 *   encrypted by the caller and never shown again.
 * - The host key is pinned (trust on first use). Every connection compares the
 *   SHA-256 fingerprint of the key the NAS shows with the pin inside the host key
 *   check, so on a mismatch the handshake stops before authentication: no key
 *   signature, no command is sent.
 * - Only the fixed commands below are ever executed (isAllowedCommand is checked
 *   right before exec). The only variable part is a disk name, which must match
 *   DISK_RE. No pty, no forwarding, no environment.
 * - Limits: 10 s connect, 10 s and 256 KiB per command, 60 s per run.
 */

export const SSH_CONNECT_TIMEOUT_MS = 10_000;
export const SSH_COMMAND_TIMEOUT_MS = 10_000;
export const SSH_RUN_TIMEOUT_MS = 60_000;
export const SSH_MAX_OUTPUT = 256 * 1024;
export const SSH_MAX_DISKS = 16;

export const DISK_RE = /^(?:sd[a-z]{1,2}|nvme\d{1,2}n\d{1,2})$/;

/** The fixed command allowlist (sent as-is to the NAS user's shell). */
export const SSH_COMMANDS = {
  uname: 'uname -snrm',
  df: 'df -P -k',
  mdstat: 'cat /proc/mdstat',
  lsblk: 'lsblk -J -b -d -o NAME,SIZE,TYPE,MODEL,ROTA',
  shares: 'testparm -s',
} as const;
const SMART_ARGS = 'smartctl -j -H -A -i -n standby';

export function smartCommand(disk: string, sudo: boolean): string {
  if (!DISK_RE.test(disk)) throw new Error('invalid disk name');
  return `${sudo ? 'sudo -n ' : ''}${SMART_ARGS} /dev/${disk}`;
}

const FIXED = new Set<string>(Object.values(SSH_COMMANDS));
const SMART_RE =
  /^(?:sudo -n )?smartctl -j -H -A -i -n standby \/dev\/(?:sd[a-z]{1,2}|nvme\d{1,2}n\d{1,2})$/;

export function isAllowedCommand(cmd: string): boolean {
  return FIXED.has(cmd) || SMART_RE.test(cmd);
}

// ---- keys ---------------------------------------------------------------------------

export interface SshKeyPair {
  /** OpenSSH private key (store encrypted only). */
  privateKey: string;
  /** `ssh-ed25519 AAAA… homelab-zentrale` */
  publicKey: string;
}

export function generateSshKey(): SshKeyPair {
  // ssh2 occasionally (a few in a thousand) emits an ed25519 private key that its
  // own parser rejects ("Malformed OpenSSH private key"). Such a key would never
  // connect, so only hand out a pair that parses.
  for (let attempt = 0; attempt < 20; attempt++) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519', { comment: 'homelab-zentrale' });
    const priv = ssh2.utils.parseKey(pair.private);
    const pub = ssh2.utils.parseKey(pair.public);
    if (!(priv instanceof Error) && !(pub instanceof Error)) {
      return { privateKey: pair.private, publicKey: pair.public.trim() };
    }
  }
  throw new Error('ssh key generation failed');
}

/** Placeholder the admin replaces with the LAN IP of the Zentrale. */
export const CORE_IP_PLACEHOLDER = 'IP-DER-ZENTRALE';

/**
 * The line for ~/.ssh/authorized_keys: only from the Zentrale's address, no pty,
 * no forwarding, no agent.
 */
export function authorizedKeyLine(publicKey: string): string {
  return `from="${CORE_IP_PLACEHOLDER}",restrict ${publicKey}`;
}

/** OpenSSH style SHA256 fingerprint of a raw host key blob. */
export function hostKeyFingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** Key type from the blob (first SSH string). */
export function hostKeyAlgo(blob: Buffer): string {
  if (blob.length < 4) return 'unknown';
  const len = blob.readUInt32BE(0);
  if (len < 1 || len > 40 || blob.length < 4 + len) return 'unknown';
  const name = blob.subarray(4, 4 + len).toString('latin1');
  return /^[a-z0-9@.-]+$/.test(name) ? name : 'unknown';
}

// ---- client -------------------------------------------------------------------------

export interface SshTarget {
  host: string;
  port: number;
  username: string;
}

export interface SshExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface SshSession {
  exec(cmd: string): Promise<SshExecResult>;
  close(): void;
}

export class SshFailure extends Error {
  constructor(public readonly code: NasSshError) {
    super(code);
    this.name = 'SshFailure';
  }
}

/** Everything the service needs from SSH; tests pass a fake. */
export interface SshClient {
  /** Reads the host key only (handshake is stopped right after it, nothing is sent). */
  scan(target: Pick<SshTarget, 'host' | 'port'>): Promise<{ fingerprint: string; algo: string }>;
  /** Connects only if the host key matches `pin`. */
  open(target: SshTarget, privateKey: string, pin: string): Promise<SshSession>;
}

/** Only ed25519 host keys: the guide compares /etc/ssh/ssh_host_ed25519_key.pub. */
const HOST_KEY_ALGOS = { serverHostKey: ['ssh-ed25519'] as ['ssh-ed25519'] };

function connectError(err: unknown, mismatch: boolean): SshFailure {
  if (mismatch) return new SshFailure('host_key_mismatch');
  const e = err as { level?: string; code?: string; message?: string };
  if (/no matching host key/i.test(e.message ?? '')) return new SshFailure('host_key_type');
  if (e.level === 'client-authentication') return new SshFailure('auth');
  if (e.level === 'client-timeout' || /timed out/i.test(e.message ?? '')) {
    return new SshFailure('timeout');
  }
  if (
    e.level === 'client-socket' ||
    [
      'ECONNREFUSED',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ECONNRESET',
    ].includes(e.code ?? '')
  ) {
    return new SshFailure('unreachable');
  }
  return new SshFailure('failed');
}

/** Real client on top of ssh2. */
export function createSshClient(
  opts: { connectTimeoutMs?: number; commandTimeoutMs?: number; maxOutput?: number } = {},
): SshClient {
  const connectTimeout = opts.connectTimeoutMs ?? SSH_CONNECT_TIMEOUT_MS;
  const commandTimeout = opts.commandTimeoutMs ?? SSH_COMMAND_TIMEOUT_MS;
  const maxOutput = opts.maxOutput ?? SSH_MAX_OUTPUT;

  return {
    scan(target) {
      return new Promise((resolve, reject) => {
        const c = new ssh2.Client();
        let seen: { fingerprint: string; algo: string } | null = null;
        const done = () => {
          c.end();
          if (seen) resolve(seen);
          else reject(new SshFailure('unreachable'));
        };
        c.on('error', (err) => {
          if (seen) done();
          else {
            c.end();
            reject(connectError(err, false));
          }
        });
        c.on('close', done);
        c.on('ready', () => c.end());
        c.connect({
          host: target.host,
          port: target.port,
          username: 'scan',
          readyTimeout: connectTimeout,
          // Collect the key and refuse it: the handshake ends before any authentication.
          hostVerifier: (key: Buffer) => {
            seen = { fingerprint: hostKeyFingerprint(key), algo: hostKeyAlgo(key) };
            return false;
          },
          tryKeyboard: false,
          algorithms: HOST_KEY_ALGOS,
        });
      });
    },

    open(target, privateKey, pin) {
      return new Promise((resolve, reject) => {
        const c = new ssh2.Client();
        let mismatch = false;
        let ready = false;
        c.on('error', (err) => {
          c.end();
          if (!ready) reject(connectError(err, mismatch));
        });
        c.on('close', () => {
          if (!ready) reject(new SshFailure(mismatch ? 'host_key_mismatch' : 'failed'));
        });
        c.on('ready', () => {
          ready = true;
          resolve({
            close: () => c.end(),
            exec: (cmd) => runOne(c, cmd, commandTimeout, maxOutput),
          });
        });
        c.connect({
          host: target.host,
          port: target.port,
          username: target.username,
          privateKey,
          readyTimeout: connectTimeout,
          hostVerifier: (key: Buffer) => {
            const ok = hostKeyFingerprint(key) === pin;
            if (!ok) mismatch = true;
            return ok;
          },
          tryKeyboard: false,
          algorithms: HOST_KEY_ALGOS,
          agentForward: false,
          keepaliveInterval: 0,
        });
      });
    },
  };
}

function runOne(
  c: InstanceType<typeof ssh2.Client>,
  cmd: string,
  timeoutMs: number,
  maxOutput: number,
): Promise<SshExecResult> {
  if (!isAllowedCommand(cmd)) return Promise.reject(new Error('command not allowed'));
  return new Promise((resolve, reject) => {
    c.exec(cmd, { pty: false }, (err, stream) => {
      if (err) {
        reject(new SshFailure('failed'));
        return;
      }
      let out = '';
      let errOut = '';
      let size = 0;
      let finished = false;
      const finish = (r: SshExecResult | Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (r instanceof Error) {
          stream.close();
          reject(r);
        } else resolve(r);
      };
      const timer = setTimeout(() => finish(new SshFailure('timeout')), timeoutMs);
      const add = (chunk: Buffer, to: 'out' | 'err') => {
        size += chunk.length;
        if (size > maxOutput) {
          finish(new SshFailure('failed'));
          return;
        }
        if (to === 'out') out += chunk.toString('utf8');
        else errOut += chunk.toString('utf8');
      };
      stream.on('data', (d: Buffer) => add(d, 'out'));
      stream.stderr.on('data', (d: Buffer) => add(d, 'err'));
      stream.on('close', (code: number | null) => {
        finish({ code: typeof code === 'number' ? code : null, stdout: out, stderr: errOut });
      });
    });
  });
}

// ---- parsers ------------------------------------------------------------------------

const PSEUDO_FS = /^(?:tmpfs|devtmpfs|overlay|udev|none|shm|run|cgroup.*|proc|sysfs)$/;

/** `df -P -k`: real volumes only (no tmpfs/overlay), at most 32. */
export function parseDf(text: string): NasSshStatus['volumes'] {
  const out: NasSshStatus['volumes'] = [];
  for (const line of text.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [fs, total, used, free] = parts;
    const mount = parts.slice(5).join(' ');
    if (!fs || PSEUDO_FS.test(fs) || !mount.startsWith('/')) continue;
    if (/^\/(?:dev|proc|sys|run|boot)(?:\/|$)/.test(mount)) continue;
    const n = (x: string | undefined) => (x && /^\d+$/.test(x) ? Number(x) * 1024 : null);
    const t = n(total);
    const u = n(used);
    const f = n(free);
    if (t === null || u === null || f === null || t === 0) continue;
    out.push({ mount: mount.slice(0, 128), totalBytes: t, usedBytes: u, freeBytes: f });
    if (out.length >= 32) break;
  }
  return out;
}

/** /proc/mdstat: arrays with level, [UU_] members and resync progress. */
export function parseMdstat(text: string): NasSshStatus['raid'] {
  const out: NasSshStatus['raid'] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(md\d{1,3})\s*:\s*(active|inactive)(?:\s+\([^)]*\))?\s*(raid\d+|linear)?/.exec(
      lines[i] ?? '',
    );
    if (!m?.[1]) continue;
    const next = `${lines[i + 1] ?? ''}\n${lines[i + 2] ?? ''}`;
    const members = /\[(\d+)\/(\d+)\]/.exec(next);
    const progress = /(?:recovery|resync|reshape|check)\s*=\s*([\d.]+)%/.exec(next);
    out.push({
      name: m[1],
      level: (m[3] ?? 'unknown').slice(0, 16),
      active: m[2] === 'active',
      expected: members ? Number(members[1]) : 0,
      up: members ? Number(members[2]) : 0,
      progress: progress ? Math.min(100, Number(progress[1])) : null,
    });
    if (out.length >= 16) break;
  }
  return out;
}

interface LsblkDisk {
  name: string;
  model: string | null;
  sizeBytes: number;
  rotational: boolean;
}

/** `lsblk -J -b -d`: whole disks with a valid name only. */
export function parseLsblk(text: string): LsblkDisk[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (data as { blockdevices?: unknown }).blockdevices;
  if (!Array.isArray(list)) return [];
  const out: LsblkDisk[] = [];
  for (const d of list as Record<string, unknown>[]) {
    const name = typeof d.name === 'string' ? d.name : '';
    if (d.type !== 'disk' || !DISK_RE.test(name)) continue;
    const size = Number(d.size);
    const model = typeof d.model === 'string' ? d.model.trim().slice(0, 64) : null;
    const rota = d.rota === true || d.rota === '1' || d.rota === 1;
    out.push({
      name,
      model: model || null,
      sizeBytes: Number.isSafeInteger(size) ? size : 0,
      rotational: rota,
    });
    if (out.length >= SSH_MAX_DISKS) break;
  }
  return out;
}

type Smart = Pick<
  NasSshStatus['disks'][number],
  'smart' | 'temperatureC' | 'powerOnHours' | 'badSectors'
>;

/** smartctl -j: health, temperature, hours, bad sectors; never wakes a sleeping disk (-n standby). */
export function parseSmart(r: SshExecResult): Smart {
  const empty = { temperatureC: null, powerOnHours: null, badSectors: null };
  const text = `${r.stdout}\n${r.stderr}`;
  if (
    /permission denied|a password is required|not allowed to execute|operation not permitted/i.test(
      text,
    )
  ) {
    return { smart: 'no_permission', ...empty };
  }
  if (/standby/i.test(text) && (r.code ?? 0) & 2) return { smart: 'standby', ...empty };
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(r.stdout) as Record<string, unknown>;
  } catch {
    return { smart: 'unavailable', ...empty };
  }
  const passed = (j.smart_status as { passed?: unknown } | undefined)?.passed;
  const temp = (j.temperature as { current?: unknown } | undefined)?.current;
  const hours = (j.power_on_time as { hours?: unknown } | undefined)?.hours;
  let bad: number | null = null;
  const table = (j.ata_smart_attributes as { table?: unknown } | undefined)?.table;
  if (Array.isArray(table)) {
    for (const a of table as { id?: unknown; raw?: { value?: unknown } }[]) {
      if ((a.id === 5 || a.id === 197) && typeof a.raw?.value === 'number') {
        bad = (bad ?? 0) + a.raw.value;
      }
    }
  }
  const nvme = (j.nvme_smart_health_information_log as { media_errors?: unknown } | undefined)
    ?.media_errors;
  if (typeof nvme === 'number') bad = (bad ?? 0) + nvme;
  const int = (x: unknown, lo: number, hi: number) =>
    typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi ? x : null;
  return {
    smart: passed === true ? 'ok' : passed === false ? 'failed' : 'unavailable',
    temperatureC: int(temp, -40, 150),
    powerOnHours: int(hours, 0, 10_000_000),
    badSectors: bad === null ? null : int(bad, 0, Number.MAX_SAFE_INTEGER),
  };
}

const SKIP_SECTIONS = new Set(['global', 'printers', 'print$', 'homes']);

/** `testparm -s`: share sections; null when not readable. */
export function parseTestparm(r: SshExecResult): string[] | null {
  if (r.code !== 0) return null;
  const out: string[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\[([^\]]{1,80})\]\s*$/.exec(line.trim());
    if (!m?.[1] || SKIP_SECTIONS.has(m[1].toLowerCase())) continue;
    out.push(m[1]);
    if (out.length >= 64) break;
  }
  return out;
}

/**
 * Runs the allowlist with a hard deadline: after runTimeoutMs the session is closed
 * (which ends a running command) and the run fails with `timeout`.
 */
export function collectStatus(
  s: SshSession,
  runTimeoutMs = SSH_RUN_TIMEOUT_MS,
): Promise<NasSshStatus> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      s.close();
      reject(new SshFailure('timeout'));
    }, runTimeoutMs);
    collectAll(s, Date.now() + runTimeoutMs).then(
      (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new SshFailure('failed'));
      },
    );
  });
}

async function collectAll(s: SshSession, deadline: number): Promise<NasSshStatus> {
  const run = async (cmd: string): Promise<SshExecResult> => {
    if (Date.now() > deadline) throw new SshFailure('timeout');
    return s.exec(cmd);
  };
  const uname = await run(SSH_COMMANDS.uname);
  const df = await run(SSH_COMMANDS.df);
  const md = await run(SSH_COMMANDS.mdstat);
  const blk = await run(SSH_COMMANDS.lsblk);
  const disks: NasSshStatus['disks'] = [];
  let sudo: boolean | null = null;
  for (const d of parseLsblk(blk.code === 0 ? blk.stdout : '')) {
    let smart = parseSmart(await run(smartCommand(d.name, sudo === true)));
    if (smart.smart === 'no_permission' && sudo === null) {
      // One try with `sudo -n` (only works when the admin allowed smartctl for this user).
      const viaSudo = parseSmart(await run(smartCommand(d.name, true)));
      sudo = viaSudo.smart !== 'no_permission';
      if (sudo) smart = viaSudo;
    } else if (sudo === null && smart.smart !== 'no_permission') {
      sudo = false;
    }
    disks.push({ ...d, ...smart });
  }
  const shares = parseTestparm(await run(SSH_COMMANDS.shares));
  return {
    system: uname.code === 0 ? uname.stdout.trim().slice(0, 200) || null : null,
    volumes: df.code === 0 ? parseDf(df.stdout) : [],
    raid: md.code === 0 ? parseMdstat(md.stdout) : [],
    disks,
    shares,
  };
}

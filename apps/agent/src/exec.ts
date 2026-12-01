import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import path from 'node:path';

/**
 * The only place in the agent that starts programs.
 *
 * - Always `execFile` with an argument array, never through a shell, never a
 *   command string. Arguments reach the program literally (`; rm -rf /` stays
 *   one argument).
 * - Only programs from PROGRAMS may be started.
 * - Every call has a timeout and an output limit.
 * - Children get a minimal environment, so the agent token in our own env
 *   never reaches a child process.
 */

/** Programs the agent may start (directly or on the host via nsenter). */
export const PROGRAMS = new Set([
  'nsenter',
  'apt',
  'apt-get',
  'dpkg-query',
  'journalctl',
  'fail2ban-client',
  'ss',
  'ping',
  'systemctl',
  // M17 system.upgrade: apt-get in a transient unit outside the agent's cgroup (fixed argv).
  'systemd-run',
  // M16 system.du: host `du -x -a -B1 -d1 -- <dir>` (read-only, fixed flags, actions/system-du.ts).
  'du',
  // Docker CLI in the agent image, only for `docker compose` (actions/compose.ts).
  'docker',
  // git in the agent image, only for deploy.run (actions/deploy.ts, fixed argument builders).
  'git',
  // tar in the agent image, only for game.backup (actions/game-backup.ts, fixed arguments;
  // --zstd makes tar start zstd itself).
  'tar',
  // smartctl in the agent image, only for SMART reads (collect/storage.ts, fixed arguments,
  // --nocheck=standby so sleeping disks stay asleep).
  'smartctl',
  // M30, optional in the image (HZ_AGENT_FFMPEG=1): one camera frame of a Bambu RTSPS
  // printer from the agent's own 127.0.0.1 bridge (printer/rtsps.ts, fixed arguments).
  'ffmpeg',
  // M26 share.status: host `tailscale funnel status --json` (read-only, fixed argv,
  // actions/share.ts), so funnel on the host's own node is noticed. M43 app.https:
  // `status --json`, `serve status --json` and serve on/off of one HTTPS port to one
  // loopback port (actions/app-https.ts); never funnel, never anything else.
  'tailscale',
  // M41 nas.mount / nas.unmount: host `mount -t cifs -o <fixed options> //<host>/<share>
  // /opt/homelab/nas/<name>` and `umount /opt/homelab/nas/<name>` (actions/nas-mount.ts,
  // argv only from buildMountArgs, never a password).
  'mount',
  'umount',
]);

/** Host tailscale call of M26 share.status. */
export const TAILSCALE_FUNNEL_STATUS = ['funnel', 'status', '--json'] as const;
/** M43 app.https: the node's own MagicDNS name. */
export const TAILSCALE_STATUS = ['status', '--json'] as const;
/** M43 app.https: what `tailscale serve` already serves. */
export const TAILSCALE_SERVE_STATUS = ['serve', 'status', '--json'] as const;

const HTTPS_PORT_RE = /^--https=(84(?:4[3-9]|[5-9]\d))$/;
const LOOPBACK_TARGET_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/;

/**
 * The only host tailscale calls: the three read-only status calls, and
 * `serve --bg --https=<8443-8499> http://127.0.0.1:<1024-65535>` /
 * `serve --https=<8443-8499> off` (M43 app.https). No funnel, no up/down/set.
 */
export function isTailscaleCall(args: readonly string[]): boolean {
  const same = (fixed: readonly string[]): boolean =>
    args.length === fixed.length && fixed.every((a, i) => args[i] === a);
  if (same(TAILSCALE_FUNNEL_STATUS) || same(TAILSCALE_STATUS) || same(TAILSCALE_SERVE_STATUS)) {
    return true;
  }
  if (args[0] !== 'serve') return false;
  if (args.length === 4 && args[1] === '--bg' && HTTPS_PORT_RE.test(args[2] ?? '')) {
    const m = (args[3] ?? '').match(LOOPBACK_TARGET_RE);
    return m !== null && Number(m[1]) >= 1024 && Number(m[1]) <= 65535;
  }
  return args.length === 3 && HTTPS_PORT_RE.test(args[1] ?? '') && args[2] === 'off';
}

export const CHILD_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LANG: 'C',
  LC_ALL: 'C',
  DEBIAN_FRONTEND: 'noninteractive',
});

/** The only variables a caller may add to CHILD_ENV (never the agent token). */
export const EXTRA_ENV_KEYS = [
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  // M28 project.build: classic builder, so --memory/--memory-swap apply (actions/project.ts).
  'DOCKER_BUILDKIT',
  // deploy.run (actions/deploy.ts): git without prompts, system/global config or upward
  // repository discovery, ssh with the deploy key; DEPLOY_SHA/HOME for deploy.sh.
  'GIT_TERMINAL_PROMPT',
  'GIT_ASKPASS',
  'GIT_SSH_COMMAND',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_CEILING_DIRECTORIES',
  'HOME',
  'DEPLOY_SHA',
  // M25 preview deploys: bind address (a tailnet IP) and port for the compose file.
  'HZ_PREVIEW_HOST',
  'HZ_PREVIEW_PORT',
] as const;
export type ExtraEnv = Partial<Record<(typeof EXTRA_ENV_KEYS)[number], string>>;

export interface RunOptions {
  /** Default 30 s. */
  timeoutMs?: number;
  /** Default 16 MiB per stream. */
  maxBuffer?: number;
  /** Additional environment, restricted to EXTRA_ENV_KEYS. */
  env?: ExtraEnv;
}

function childEnv(extra: ExtraEnv | undefined): Record<string, string> {
  const env: Record<string, string> = { ...CHILD_ENV };
  if (!extra) return env;
  for (const [k, v] of Object.entries(extra)) {
    if (!(EXTRA_ENV_KEYS as readonly string[]).includes(k)) {
      throw new ExecPolicyError(`env not allowed: ${k.slice(0, 40)}`);
    }
    if (typeof v !== 'string' || v.includes('\0')) throw new ExecPolicyError('invalid env value');
    env[k] = v;
  }
  return env;
}

export interface RunResult {
  /** Exit code, null if killed by a signal or not started. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the program could not run to completion. */
  error?: 'not_found' | 'timeout' | 'output_too_large' | 'spawn_failed';
}

export class ExecPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecPolicyError';
  }
}

/**
 * deploy.run's script method: `/bin/sh <dir>/deploy.sh`. The shell is NOT in PROGRAMS
 * (runFile('sh', ...) stays refused); the streaming spawner only allows it with exactly
 * one argument, an absolute normalized path whose file name is deploy.sh (never `-c`).
 * actions/deploy.ts checks before that the file is a regular file inside the project dir.
 */
export const SCRIPT_SHELL = '/bin/sh';
export const DEPLOY_SCRIPT_NAME = 'deploy.sh';

export function isDeployScriptCall(file: string, args: readonly string[]): boolean {
  if (file !== SCRIPT_SHELL || args.length !== 1) return false;
  const script = args[0];
  return (
    typeof script === 'string' &&
    !script.includes('\0') &&
    path.isAbsolute(script) &&
    path.normalize(script) === script &&
    path.basename(script) === DEPLOY_SCRIPT_NAME
  );
}

/**
 * M41: the only argv shapes `mount` and `umount` may have (actions/nas-mount.ts):
 *   mount -t cifs -o <fixed options incl. nosuid,nodev,noexec> //<host>/<share> <root>/nas/<name>
 *   umount <root>/nas/<name>
 */
const NAS_MOUNT_POINT_RE = /^(?:\/[^/\0]+)*\/nas\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const NAS_OPTIONS_RE =
  /^credentials=(?:\/[^/\0,]+)*\/nas\/\.credentials\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?,vers=(?:3\.1\.1|3\.0|2\.1),uid=\d{1,5},gid=\d{1,5},file_mode=0660,dir_mode=0770,nosuid,nodev,noexec,iocharset=utf8,(?:ro|rw)$/;
const NAS_SOURCE_RE = /^\/\/[a-z0-9.-]{1,70}\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,79}$/;

function isNasMountPoint(p: string | undefined): boolean {
  return typeof p === 'string' && NAS_MOUNT_POINT_RE.test(p) && path.posix.normalize(p) === p;
}

export function isNasMountCall(args: readonly string[]): boolean {
  return (
    args.length === 6 &&
    args[0] === '-t' &&
    args[1] === 'cifs' &&
    args[2] === '-o' &&
    NAS_OPTIONS_RE.test(args[3] ?? '') &&
    NAS_SOURCE_RE.test(args[4] ?? '') &&
    !(args[4] ?? '').includes('..') &&
    isNasMountPoint(args[5])
  );
}

export function isNasUmountCall(args: readonly string[]): boolean {
  return args.length === 1 && isNasMountPoint(args[0]);
}

function checkArgs(
  file: string,
  args: readonly string[],
  programs: ReadonlySet<string> = PROGRAMS,
): void {
  if (!programs.has(file)) throw new ExecPolicyError(`program not allowed: ${file.slice(0, 40)}`);
  // tailscale: fixed status reads and serve of one loopback port (isTailscaleCall).
  if (file === 'tailscale' && !isTailscaleCall(args)) {
    throw new ExecPolicyError('tailscale call not allowed');
  }
  for (const a of args) {
    if (typeof a !== 'string') throw new ExecPolicyError('arguments must be strings');
    if (a.includes('\0')) throw new ExecPolicyError('NUL in argument');
  }
  if (file === 'mount' && !isNasMountCall(args))
    throw new ExecPolicyError('mount call not allowed');
  if (file === 'umount' && !isNasUmountCall(args)) {
    throw new ExecPolicyError('umount call not allowed');
  }
}

/** Runs `file` with `args`. Never throws for exit codes; throws ExecPolicyError for disallowed calls. */
export function runFile(
  file: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<RunResult> {
  return runChecked(PROGRAMS, file, args, opts);
}

/**
 * A runner with its own program allowlist. Only tests use this (e.g. with
 * `printf` to prove that arguments stay literal); production code always goes
 * through runFile and PROGRAMS.
 */
export function makeRunner(programs: ReadonlySet<string>) {
  const frozen = new Set(programs);
  return (file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> =>
    runChecked(frozen, file, args, opts);
}

/** Extra execFile options, only set by runOoklaCli. */
export interface SpawnIds {
  uid?: number;
  gid?: number;
  cwd?: string;
}

function runChecked(
  programs: ReadonlySet<string>,
  file: string,
  args: readonly string[],
  opts: RunOptions,
  ids: SpawnIds = {},
): Promise<RunResult> {
  checkArgs(file, args, programs);
  const env = childEnv(opts.env);
  const timeout = opts.timeoutMs ?? 30_000;
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  return new Promise((resolve) => {
    // The single execFile wrapper: allowlisted program, argument array, no shell.
    // nosemgrep
    execFile(
      file,
      [...args],
      {
        ...ids,
        shell: false,
        timeout,
        maxBuffer,
        killSignal: 'SIGKILL',
        windowsHide: true,
        env,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const e = err as NodeJS.ErrnoException & {
          code?: string | number;
          killed?: boolean;
          signal?: string | null;
        };
        const out = { stdout: stdout ?? '', stderr: stderr ?? '' };
        if (e.code === 'ENOENT') resolve({ code: null, ...out, error: 'not_found' });
        else if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          resolve({ code: null, ...out, error: 'output_too_large' });
        else if (e.killed && e.signal === 'SIGKILL')
          resolve({ code: null, ...out, error: 'timeout' });
        else if (typeof e.code === 'number') resolve({ code: e.code, ...out });
        else resolve({ code: null, ...out, error: 'spawn_failed' });
      },
    );
  });
}

/**
 * The Ookla Speedtest CLI (actions/ookla.ts). Not in PROGRAMS: it is not part of the image
 * but downloaded at install time into <HZ_AGENT_DATA>/speedtest-cli/<version>/speedtest.
 * Only that exact layout is accepted as program, and only the fixed flags below
 * (plus an optional numeric --server-id), so no free-form argument ever reaches it.
 */
export const OOKLA_DIR_NAME = 'speedtest-cli';
export const OOKLA_BIN_NAME = 'speedtest';
export const OOKLA_FIXED_ARGS = ['--accept-license', '--accept-gdpr', '--format=json'] as const;
const OOKLA_SERVER_ARG = /^--server-id=[1-9][0-9]{0,9}$/;

export function isOoklaCall(
  file: string,
  args: readonly string[],
  dataDir: string,
  version: string,
): boolean {
  const expected = path.join(path.resolve(dataDir), OOKLA_DIR_NAME, version, OOKLA_BIN_NAME);
  if (file !== expected || file.includes('\0')) return false;
  if (args.length < OOKLA_FIXED_ARGS.length || args.length > OOKLA_FIXED_ARGS.length + 1) {
    return false;
  }
  if (!OOKLA_FIXED_ARGS.every((a, i) => args[i] === a)) return false;
  const extra = args[OOKLA_FIXED_ARGS.length];
  return extra === undefined || (typeof extra === 'string' && OOKLA_SERVER_ARG.test(extra));
}

/** The closed-source CLI runs as nobody, never as root. */
export const OOKLA_RUN_UID = 65534;
export const OOKLA_RUN_GID = 65534;
export interface OoklaIdentity {
  uid: number;
  gid: number;
}

/** The run user when the agent is root; null when the agent is already unprivileged. */
export function ooklaIdentity(
  euid: number | undefined = process.geteuid?.(),
): OoklaIdentity | null {
  return euid === 0 ? { uid: OOKLA_RUN_UID, gid: OOKLA_RUN_GID } : null;
}

/** execFile options of an Ookla run: uid/gid drop and cwd = its own HOME. */
export function ooklaSpawnOptions(
  identity: OoklaIdentity | null,
  cwd: string,
  euid: number | undefined = process.geteuid?.(),
): SpawnIds {
  if (euid === 0 && (identity === null || identity.uid === 0 || identity.gid === 0)) {
    throw new ExecPolicyError('the Ookla CLI must not run as root');
  }
  if (!path.isAbsolute(cwd) || cwd.includes('\0')) throw new ExecPolicyError('invalid cwd');
  return identity === null ? { cwd } : { uid: identity.uid, gid: identity.gid, cwd };
}

/** Runs the Ookla CLI; throws ExecPolicyError for anything but isOoklaCall or as root. */
export function runOoklaCli(
  file: string,
  args: readonly string[],
  ctx: {
    dataDir: string;
    version: string;
    identity: OoklaIdentity | null;
    cwd: string;
    /** Only tests. */
    euid?: number;
  },
  opts: RunOptions = {},
): Promise<RunResult> {
  if (!isOoklaCall(file, args, ctx.dataDir, ctx.version)) {
    throw new ExecPolicyError('ookla call not allowed');
  }
  const ids = ooklaSpawnOptions(ctx.identity, ctx.cwd, 'euid' in ctx ? ctx.euid : undefined);
  return runChecked(new Set([file]), file, args, opts, ids);
}

export type HostExecMode = 'nsenter' | 'direct' | 'none';

/**
 * Runs a program on the host.
 * - `nsenter`: agent in a container with `pid: host`. Enters the namespaces of
 *   host PID 1 and runs the host's own binary (apt, journalctl, systemctl ...).
 * - `direct`: agent runs directly on the host (development).
 * - `none`: host commands are disabled; returns not_found.
 */
export function makeHostExec(mode: HostExecMode) {
  return function hostExec(
    file: string,
    args: readonly string[],
    opts: RunOptions = {},
  ): Promise<RunResult> {
    if (file === 'nsenter') throw new ExecPolicyError('nested nsenter');
    checkArgs(file, args);
    if (mode === 'none')
      return Promise.resolve({ code: null, stdout: '', stderr: '', error: 'not_found' });
    if (mode === 'direct') return runFile(file, args, opts);
    return runFile(
      'nsenter',
      [
        '--target',
        '1',
        '--mount',
        '--uts',
        '--ipc',
        '--net',
        '--pid',
        '--cgroup',
        '--',
        file,
        ...args,
      ],
      opts,
    );
  };
}
export type HostExec = ReturnType<typeof makeHostExec>;

/** nsenter reports a missing host binary with exit code 127 (util-linux EX_EXEC_ENOENT). */
export function isMissingProgram(r: RunResult): boolean {
  return r.error === 'not_found' || r.code === 127;
}

// ---------------------------------------------------------------------------
// Streaming variant (deploy.run): output arrives in pieces while the program runs.

export interface SpawnOptions {
  /** Default 30 s. The child is killed with SIGKILL afterwards. */
  timeoutMs?: number;
  /** Max bytes of stdout + stderr together (default 64 MiB); the child is killed above. */
  maxOutputBytes?: number;
  /** Additional environment, restricted to EXTRA_ENV_KEYS. */
  env?: ExtraEnv;
  /** Working directory (absolute). */
  cwd?: string;
}

export interface SpawnCallbacks {
  onStdout(chunk: Buffer): void;
  onStderr(chunk: Buffer): void;
}

export interface SpawnResult {
  code: number | null;
  error?: 'not_found' | 'timeout' | 'output_too_large' | 'spawn_failed' | 'killed';
}

export interface SpawnHandle {
  readonly done: Promise<SpawnResult>;
  /** Kills the child (SIGKILL). The result then has error 'killed'. */
  kill(): void;
  /** Backpressure: stop / continue reading the child's output. */
  pause(): void;
  resume(): void;
}

export type Spawner = (
  file: string,
  args: readonly string[],
  cb: SpawnCallbacks,
  opts?: SpawnOptions,
) => SpawnHandle;

/** How long the pipes may stay open after the child exited. */
const PIPE_DRAIN_MS = 2000;

type PipedChild = ChildProcessByStdio<null, Readable, Readable>;

/**
 * The single spawn call of the agent: argument array, no shell, stdin closed, own
 * process group, so a timeout or cancel also kills grandchildren (deploy.sh ->
 * sleep/compose, git -> ssh/git-remote-https, task commands -> their children).
 */
function startChild(
  file: string,
  args: readonly string[],
  opts: { cwd: string | undefined; env: Record<string, string> },
): PipedChild {
  // Callers checked the program (allowlist, deploy script or task shell shape).
  // nosemgrep
  return spawn(file, [...args], {
    shell: false,
    cwd: opts.cwd,
    env: opts.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
}

function spawnChecked(
  programs: ReadonlySet<string>,
  file: string,
  args: readonly string[],
  cb: SpawnCallbacks,
  opts: SpawnOptions,
): SpawnHandle {
  // The deploy script is the only call outside the program allowlist (fixed shape).
  if (!isDeployScriptCall(file, args)) checkArgs(file, args, programs);
  if (opts.cwd !== undefined && (!path.isAbsolute(opts.cwd) || opts.cwd.includes('\0'))) {
    throw new ExecPolicyError('cwd must be absolute');
  }
  const env = childEnv(opts.env);
  const timeout = opts.timeoutMs ?? 30_000;
  const maxOutput = opts.maxOutputBytes ?? 64 * 1024 * 1024;
  const child = startChild(file, args, { cwd: opts.cwd, env });
  let reason: SpawnResult['error'];
  let total = 0;
  const kill = (why: NonNullable<SpawnResult['error']>) => {
    reason ??= why;
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  };
  // A grandchild that survives may keep stdout/stderr open; 'close' would then never
  // come and the dir lock would stay. After the child exited, give the pipes a short
  // moment to drain, then close them.
  child.on('exit', () => {
    setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, PIPE_DRAIN_MS).unref();
  });
  const timer = setTimeout(() => kill('timeout'), timeout);
  const count = (chunk: Buffer) => {
    total += chunk.length;
    if (total > maxOutput) kill('output_too_large');
  };
  child.stdout.on('data', (chunk: Buffer) => {
    count(chunk);
    if (reason === undefined) cb.onStdout(chunk);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    count(chunk);
    if (reason === undefined) cb.onStderr(chunk);
  });
  const done = new Promise<SpawnResult>((resolve) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, error: err.code === 'ENOENT' ? 'not_found' : 'spawn_failed' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (reason !== undefined) resolve({ code: null, error: reason });
      else if (typeof code === 'number') resolve({ code });
      else resolve({ code: null, error: 'killed' });
    });
  });
  return {
    done,
    kill: () => kill('killed'),
    pause: () => {
      child.stdout.pause();
      child.stderr.pause();
    },
    resume: () => {
      child.stdout.resume();
      child.stderr.resume();
    },
  };
}

/** Starts an allowlisted program (or the deploy script, see isDeployScriptCall) and streams its output. */
export const spawnFile: Spawner = (file, args, cb, opts = {}) =>
  spawnChecked(PROGRAMS, file, args, cb, opts);

/** Test-only streaming runner with its own program allowlist (like makeRunner). */
export function makeSpawner(programs: ReadonlySet<string>): Spawner {
  const frozen = new Set(programs);
  return (file, args, cb, opts = {}) => spawnChecked(frozen, file, args, cb, opts);
}

// ---------------------------------------------------------------------------
// task.exec (actions/task-exec.ts): the admin's scheduled command on the host.

/**
 * The task shell. Like the deploy script it is NOT in PROGRAMS (runFile('sh', ...)
 * stays refused); spawnTaskShell only allows exactly these two shapes:
 *   /bin/sh -c <command>                                         (direct)
 *   nsenter --target 1 --mount --uts --ipc --net --pid --cgroup --wd=<abs> -- /bin/sh -c <command>
 * The command is one argument; the agent never builds a command string itself.
 */
export const TASK_SHELL = '/bin/sh';

/** Environment of a task command. Fixed values only, nothing from the agent's own env. */
export const TASK_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: CHILD_ENV.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/root',
  LANG: 'C.UTF-8',
});

export const TASK_NSENTER_ARGS = [
  '--target',
  '1',
  '--mount',
  '--uts',
  '--ipc',
  '--net',
  '--pid',
  '--cgroup',
] as const;

export function isTaskShellCall(file: string, args: readonly string[]): boolean {
  if (args.some((a) => typeof a !== 'string' || a.includes('\0'))) return false;
  if (file === TASK_SHELL) return args.length === 2 && args[0] === '-c';
  if (file !== 'nsenter' || args.length !== TASK_NSENTER_ARGS.length + 5) return false;
  const n = TASK_NSENTER_ARGS.length;
  const wd = args[n] ?? '';
  return (
    TASK_NSENTER_ARGS.every((a, i) => args[i] === a) &&
    wd.startsWith('--wd=/') &&
    path.normalize(wd.slice(5)) === wd.slice(5) &&
    args[n + 1] === '--' &&
    args[n + 2] === TASK_SHELL &&
    args[n + 3] === '-c'
  );
}

export type TaskChild = PipedChild;

/** Starts a task command (shape checked) with TASK_ENV only. */
export function spawnTaskShell(file: string, args: readonly string[], cwd: string): TaskChild {
  if (!isTaskShellCall(file, args)) throw new ExecPolicyError('not a task shell call');
  if (!path.isAbsolute(cwd) || cwd.includes('\0'))
    throw new ExecPolicyError('cwd must be absolute');
  return startChild(file, args, { cwd, env: { ...TASK_ENV } });
}

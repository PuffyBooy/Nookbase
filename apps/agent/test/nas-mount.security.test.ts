import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseRpc, type AgentEvent, type RpcEnvelope } from '@hz/shared';
import { Dispatcher, handlers } from '../src/actions/index.js';
import { resolveTarget } from '../src/actions/backup-target.js';
import {
  buildMountArgs,
  credentialsText,
  findMount,
  mountError,
  nasMount,
  nasPaths,
  nasStatus,
  nasUnmount,
  resetNasLock,
  type NasOptions,
} from '../src/actions/nas-mount.js';
import {
  ExecPolicyError,
  isNasMountCall,
  isNasUmountCall,
  makeHostExec,
  type RunResult,
} from '../src/exec.js';
import { makeCtx } from './game-helpers.js';

// A password that must never show up anywhere but the credentials file.
const SECRET = 'pw-' + 'q'.repeat(6) + '-nas';

let base: string;
let n = 0;
beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-nas-')));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(() => resetNasLock());

interface Call {
  file: string;
  args: readonly string[];
}

/**
 * A fake host: hostRoot is a temp folder, /opt/homelab lives below it, the host
 * mount table is a file, `mount` appends a cifs line and `umount` removes it.
 */
async function world(
  opts: {
    cifs?: boolean;
    mountResult?: RunResult;
    umountResult?: RunResult;
    hostExec?: 'nsenter' | 'none';
  } = {},
) {
  const dir = path.join(base, `w${++n}`);
  const hostRoot = path.join(dir, 'root');
  const proc = path.join(dir, 'proc');
  await mkdir(path.join(proc, '1'), { recursive: true });
  await mkdir(path.join(hostRoot, 'opt', 'homelab'), { recursive: true });
  await mkdir(path.join(hostRoot, 'sbin'), { recursive: true });
  if (opts.cifs !== false) await writeFile(path.join(hostRoot, 'sbin', 'mount.cifs'), '');
  const mounts = path.join(proc, '1', 'mounts');
  await writeFile(mounts, '/dev/sda1 / ext4 rw,relatime 0 0\n');
  const calls: Call[] = [];
  const exec = async (file: string, args: readonly string[]): Promise<RunResult> => {
    calls.push({ file, args: [...args] });
    if (file === 'mount') {
      const r = opts.mountResult ?? { code: 0, stdout: '', stderr: '' };
      if (r.code === 0) {
        const src = args[4] ?? '';
        const mp = args[5] ?? '';
        const ro = (args[3] ?? '').split(',').includes('ro') ? 'ro' : 'rw';
        await appendFile(mounts, `${src} ${mp} cifs ${ro},relatime,vers=3.0 0 0\n`);
      }
      return r;
    }
    if (file === 'umount') {
      const r = opts.umountResult ?? { code: 0, stdout: '', stderr: '' };
      if (r.code === 0) {
        const text = await readFile(mounts, 'utf8');
        await writeFile(
          mounts,
          text
            .split('\n')
            .filter((l) => l.split(' ')[1] !== args[0])
            .join('\n'),
        );
      }
      return r;
    }
    return { code: 1, stdout: '', stderr: '' };
  };
  const { ctx, rec } = makeCtx('/opt/homelab', {
    host: { hostProc: proc, hostRoot, docker: null, exec },
    hostExec: opts.hostExec ?? 'nsenter',
  });
  // The mount point has its own device once a line for it is in the table.
  const nasOpts: NasOptions = {
    dev: async (p) => {
      const st = await lstat(p).catch(() => null);
      if (!st) return null;
      const text = await readFile(mounts, 'utf8');
      const mp = path.relative(hostRoot, p);
      return findMount(text, `/${mp}`) ? 2 : 1;
    },
    probe: async () => ({ free: 4_000_000_000, total: 8_000_000_000 }),
  };
  return { dir, hostRoot, mounts, calls, ctx, rec, nasOpts };
}

const params = (over: Record<string, unknown> = {}) =>
  ({
    name: 'nas',
    host: '192.168.1.20',
    share: 'zentrale',
    username: 'zentrale',
    domain: null,
    vers: '3.0',
    readOnly: false,
    uid: 1000,
    gid: 1000,
    ...over,
  }) as const;

let rpcN = 0;
const env = (action: string, p: unknown): RpcEnvelope => ({
  type: 'rpc',
  id: `rpc_nas${String(++rpcN).padStart(6, '0')}`,
  action,
  params: p,
});

describe('nas.mount params (schema)', () => {
  const bad: [string, Record<string, unknown>][] = [
    ['public host', { host: '8.8.8.8' }],
    ['loopback', { host: '127.0.0.1' }],
    ['link-local', { host: '169.254.1.2' }],
    ['broadcast', { host: '192.168.1.255' }],
    ['dns name', { host: 'nas.example.com' }],
    ['option in host', { host: '192.168.1.20,uid=0' }],
    ['ipv6', { host: 'fd00::1' }],
    ['comma in share', { share: 'a,uid=0' }],
    ['slash in share', { share: 'a/b' }],
    ['dotdot share', { share: '..' }],
    ['space in share', { share: 'my share' }],
    ['newline in user', { username: 'a\nb' }],
    ['comma in user', { username: 'a,b' }],
    ['newline in password', { password: 'x\npassword=y' }],
    ['NUL in password', { password: 'x\u0000' }],
    ['path as name', { name: '../etc' }],
    ['upper case name', { name: 'NAS' }],
    ['mount point given', { mountPoint: '/etc' }],
    ['extra options', { options: 'exec' }],
    ['uid out of range', { uid: 70000 }],
    ['unknown version', { vers: '1.0' }],
  ];
  for (const [what, over] of bad) {
    it(`rejects ${what}`, () => {
      const r = parseRpc(env('nas.mount', { ...params(), password: SECRET, ...over }));
      expect(r.ok).toBe(false);
    });
  }

  it('accepts a private IPv4 and a .local name', () => {
    expect(parseRpc(env('nas.mount', params())).ok).toBe(true);
    expect(parseRpc(env('nas.mount', params({ host: 'DH2300.local' }))).ok).toBe(true);
    expect(parseRpc(env('nas.mount', params({ host: '10.0.0.5' }))).ok).toBe(true);
    expect(parseRpc(env('nas.mount', params({ host: '172.20.1.5' }))).ok).toBe(true);
  });

  it('a denied request never puts the password into the denied event or the log', async () => {
    const w = await world();
    const events: AgentEvent[] = [];
    const d = new Dispatcher(w.ctx, (e) => events.push(e), handlers);
    const r = await d.handle(
      env('nas.mount', { ...params({ host: '8.8.8.8' }), password: SECRET }),
    );
    expect(r.ok).toBe(false);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(w.rec.logs.join('\n')).not.toContain(SECRET);
    expect(w.calls).toHaveLength(0);
  });
});

describe('buildMountArgs', () => {
  it('fixed argv: cifs, fixed options, credentials file, derived mount point', async () => {
    const w = await world();
    const paths = nasPaths(w.ctx, 'nas');
    const args = buildMountArgs({ ...params(), password: SECRET }, paths);
    expect(args).toEqual([
      '-t',
      'cifs',
      '-o',
      'credentials=/opt/homelab/nas/.credentials/nas,vers=3.0,uid=1000,gid=1000,file_mode=0660,dir_mode=0770,nosuid,nodev,noexec,iocharset=utf8,rw',
      '//192.168.1.20/zentrale',
      '/opt/homelab/nas/nas',
    ]);
    expect(args.join(' ')).not.toContain(SECRET);
  });

  it('re-validates when called without parseRpc', async () => {
    const w = await world();
    const paths = nasPaths(w.ctx, 'nas');
    expect(() => buildMountArgs({ ...params(), share: 'x,exec' } as never, paths)).toThrow();
    expect(() => buildMountArgs({ ...params(), host: '1.1.1.1' } as never, paths)).toThrow();
    expect(() => nasPaths(w.ctx, '../../etc')).toThrow();
  });

  it('credentials text refuses line breaks', () => {
    expect(() => credentialsText({ username: 'a', password: 'x\ny', domain: null })).toThrow();
    expect(credentialsText({ username: 'a', password: 'p w', domain: 'WG' })).toBe(
      'username=a\npassword=p w\ndomain=WG\n',
    );
  });
});

describe('nas.mount', () => {
  it('writes the credentials file 0600 in a 0700 folder and mounts', async () => {
    const w = await world();
    const r = await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    expect(r.state).toBe('mounted');
    expect(r.error).toBeNull();
    expect(r.path).toBe('/opt/homelab/nas/nas');
    expect(r.credentials).toBe(true);
    const cred = path.join(w.hostRoot, 'opt/homelab/nas/.credentials/nas');
    expect((await stat(path.dirname(cred))).mode & 0o777).toBe(0o700);
    // One handle for mode and content (no check-then-read on the path).
    const fh = await open(cred, 'r');
    try {
      expect((await fh.stat()).mode & 0o777).toBe(0o600);
      expect(await fh.readFile('utf8')).toBe(`username=zentrale\npassword=${SECRET}\n`);
    } finally {
      await fh.close();
    }
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]?.file).toBe('mount');
    // Never in argv, the result or the log.
    expect(JSON.stringify(w.calls)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(w.rec.logs.join('\n')).not.toContain(SECRET);
  });

  it('already mounted with the same source: nothing is run again', async () => {
    const w = await world();
    await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    const r = await nasMount(params(), w.ctx, w.nasOpts);
    expect(r.state).toBe('mounted');
    expect(w.calls).toHaveLength(1);
  });

  it('remount without password reuses the file; no file -> no_credentials, no mount', async () => {
    const w = await world();
    const r = await nasMount(params(), w.ctx, w.nasOpts);
    expect(r.error).toBe('no_credentials');
    expect(w.calls).toHaveLength(0);
  });

  it('a symlinked credentials folder is refused and nothing is written through it', async () => {
    const w = await world();
    const elsewhere = path.join(w.dir, 'elsewhere');
    await mkdir(elsewhere);
    await mkdir(path.join(w.hostRoot, 'opt/homelab/nas'), { recursive: true });
    await symlink(elsewhere, path.join(w.hostRoot, 'opt/homelab/nas/.credentials'));
    await expect(nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts)).rejects.toThrow(
      /real folder/,
    );
    await expect(readFile(path.join(elsewhere, 'nas'), 'utf8')).rejects.toThrow();
    expect(w.calls).toHaveLength(0);
  });

  it('a symlinked credentials file is replaced, never followed', async () => {
    const w = await world();
    const victim = path.join(w.dir, 'victim');
    await writeFile(victim, 'keep');
    await mkdir(path.join(w.hostRoot, 'opt/homelab/nas/.credentials'), {
      recursive: true,
      mode: 0o700,
    });
    await symlink(victim, path.join(w.hostRoot, 'opt/homelab/nas/.credentials/nas'));
    await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    expect(await readFile(victim, 'utf8')).toBe('keep');
    const st = await lstat(path.join(w.hostRoot, 'opt/homelab/nas/.credentials/nas'));
    expect(st.isFile()).toBe(true);
  });

  it('a symlinked mount folder is refused', async () => {
    const w = await world();
    await writeFile(path.join(w.dir, 'x'), '');
    await mkdir(path.join(w.hostRoot, 'opt/homelab/nas'), { recursive: true });
    await symlink(w.dir, path.join(w.hostRoot, 'opt/homelab/nas/nas'));
    const r = await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts).catch(
      (e: unknown) => e,
    );
    // Either refused (bad_path) or reported as foreign; never mounted.
    expect(w.calls).toHaveLength(0);
    expect(r).toBeTruthy();
  });

  it('never mounts on top of another mount', async () => {
    const w = await world();
    await mkdir(path.join(w.hostRoot, 'opt/homelab/nas/nas'), { recursive: true });
    await appendFile(w.mounts, '//192.168.1.99/other /opt/homelab/nas/nas cifs rw 0 0\n');
    const r = await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    expect(r.state).toBe('foreign');
    expect(w.calls).toHaveLength(0);
    await appendFile(w.mounts, '/dev/sdb1 /opt/homelab/nas/nas ext4 rw 0 0\n');
    await expect(nasUnmount({ name: 'nas', forget: false }, w.ctx, w.nasOpts)).rejects.toThrow(
      /not a cifs/,
    );
  });

  it('maps mount errors to codes and never returns the output', async () => {
    const w = await world({
      mountResult: { code: 32, stdout: '', stderr: `mount error(13): Permission denied ${SECRET}` },
    });
    const r = await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    expect(r.error).toBe('auth');
    expect(r.state).toBe('not_mounted');
    expect(JSON.stringify(r)).not.toContain('Permission');
    expect(w.rec.logs.join('\n')).not.toContain(SECRET);
    expect(mountError({ code: 32, stdout: '', stderr: 'mount error(112): Host is down' })).toBe(
      'unreachable',
    );
    expect(mountError({ code: 32, stdout: '', stderr: 'something else' })).toBe('failed');
  });

  it('cifs-utils missing on the host: cifs_missing, mount not run', async () => {
    const w = await world({ cifs: false });
    const r = await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    expect(r.error).toBe('cifs_missing');
    expect(w.calls).toHaveLength(0);
  });

  it('agent without host exec: host_exec', async () => {
    const w = await world({ hostExec: 'none' });
    const r = await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    expect(r.error).toBe('host_exec');
    expect(w.calls).toHaveLength(0);
  });

  it('read-only option is passed and reported', async () => {
    const w = await world();
    const r = await nasMount({ ...params({ readOnly: true }), password: SECRET }, w.ctx, w.nasOpts);
    expect(r.state).toBe('read_only');
    expect(w.calls[0]?.args[3]).toMatch(/,ro$/);
  });
});

describe('nas.status / nas.unmount', () => {
  it('reports missing, mounted, stale', async () => {
    const w = await world();
    expect((await nasStatus({ names: ['nas'] }, w.ctx, w.nasOpts)).mounts[0]?.state).toBe(
      'missing',
    );
    await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    const ok = (await nasStatus({ names: ['nas'] }, w.ctx, w.nasOpts)).mounts[0];
    expect(ok?.state).toBe('mounted');
    expect(ok?.freeBytes).toBe(4_000_000_000);
    const hang = await nasStatus({ names: ['nas'] }, w.ctx, {
      ...w.nasOpts,
      probe: () => new Promise(() => undefined),
      healthTimeoutMs: 20,
    });
    expect(hang.mounts[0]?.state).toBe('stale');
  });

  it('unmount runs exactly `umount <mount point>`; forget deletes the credentials', async () => {
    const w = await world();
    await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    const r = await nasUnmount({ name: 'nas', forget: true }, w.ctx, w.nasOpts);
    expect(w.calls[1]).toEqual({ file: 'umount', args: ['/opt/homelab/nas/nas'] });
    expect(r.state).toBe('missing');
    expect(r.credentials).toBe(false);
    await expect(
      lstat(path.join(w.hostRoot, 'opt/homelab/nas/.credentials/nas')),
    ).rejects.toThrow();
  });

  it('a busy share stays mounted and keeps its credentials', async () => {
    const w = await world({ umountResult: { code: 32, stdout: '', stderr: 'target is busy.' } });
    await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    const r = await nasUnmount({ name: 'nas', forget: true }, w.ctx, w.nasOpts);
    expect(r.error).toBe('busy');
    expect(r.state).toBe('mounted');
    expect(r.credentials).toBe(true);
  });
});

describe('backup target on a nas mount', () => {
  it('uses /opt/homelab/nas/<name> and the same mount checks', async () => {
    const w = await world();
    expect((await resolveTarget(w.ctx, w.nasOpts.dev, 'nas')).state).toBe('missing');
    await nasMount({ ...params(), password: SECRET }, w.ctx, w.nasOpts);
    const t = await resolveTarget(w.ctx, w.nasOpts.dev, 'nas');
    expect(t.state).toBe('mounted');
    expect(t.view).toBe(path.join(w.hostRoot, 'opt/homelab/nas/nas'));
    await expect(resolveTarget(w.ctx, w.nasOpts.dev, '../x')).rejects.toThrow();
    expect(parseRpc(env('backup.target.status', { nas: '../x' })).ok).toBe(false);
    expect(parseRpc(env('backup.target.status', { nas: 'nas' })).ok).toBe(true);
  });
});

describe('exec.ts argv guard for mount/umount', () => {
  const good = [
    '-t',
    'cifs',
    '-o',
    'credentials=/opt/homelab/nas/.credentials/nas,vers=3.0,uid=1000,gid=1000,file_mode=0660,dir_mode=0770,nosuid,nodev,noexec,iocharset=utf8,rw',
    '//192.168.1.20/zentrale',
    '/opt/homelab/nas/nas',
  ];

  it('accepts exactly the buildMountArgs shape', async () => {
    const w = await world();
    const args = buildMountArgs({ ...params(), password: SECRET }, nasPaths(w.ctx, 'nas'));
    expect(isNasMountCall(args)).toBe(true);
    expect(isNasMountCall(good)).toBe(true);
    expect(isNasUmountCall(['/opt/homelab/nas/nas'])).toBe(true);
  });

  it('refuses any other mount or umount call, also through the host exec', () => {
    const bad: string[][] = [
      ['-a'],
      ['--bind', '/', '/opt/homelab/nas/nas'],
      good.map((a, i) => (i === 3 ? a.replace('nosuid,nodev,noexec,', '') : a)),
      good.map((a, i) => (i === 3 ? `${a},exec` : a)),
      good.map((a, i) => (i === 1 ? 'nfs' : a)),
      good.map((a, i) => (i === 5 ? '/etc' : a)),
      good.map((a, i) => (i === 5 ? '/opt/homelab/nas/../../etc' : a)),
      good.map((a, i) => (i === 4 ? '//192.168.1.20/../x' : a)),
      [...good, 'extra'],
    ];
    for (const args of bad) expect(isNasMountCall(args), args.join(' ')).toBe(false);
    for (const args of [[], ['-l', '/opt/homelab/nas/nas'], ['/'], ['/opt/homelab/nas']]) {
      expect(isNasUmountCall(args)).toBe(false);
    }
    const exec = makeHostExec('direct');
    expect(() => exec('mount', ['-a'])).toThrow(ExecPolicyError);
    expect(() => exec('umount', ['/'])).toThrow(ExecPolicyError);
  });
});

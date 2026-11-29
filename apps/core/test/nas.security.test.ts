import { afterEach, describe, expect, it } from 'vitest';
import { nasAlertKey, nasResponseSchema } from '@hz/shared';
import {
  SshFailure,
  isAllowedCommand,
  smartCommand,
  type SshClient,
  type SshExecResult,
} from '../src/storage/nas-ssh.js';
import { enrollAgent, listen, until, withStepUp, type WsClient } from './agent-helpers.js';
import { authHeaders, completeSetup, emptyDir, makeApp, type TestApp } from './helpers.js';

// Never a realistic secret; split so no scanner takes it for one.
const PASSWORD = 'smb-' + 'z'.repeat(8) + '-pw';
const FP_A = 'SHA256:' + 'A'.repeat(43);
const FP_B = 'SHA256:' + 'B'.repeat(43);

let t: TestApp | undefined;
let agent: WsClient | undefined;
let stopResponder: (() => void) | undefined;
const stoppers: (() => void)[] = [];
let piAgent: WsClient | undefined;
const T = (): TestApp => {
  if (!t) throw new Error('no app');
  return t;
};
afterEach(async () => {
  stopResponder?.();
  for (const stop of stoppers.splice(0)) stop();
  piAgent?.close();
  piAgent = undefined;
  agent?.close();
  agent = undefined;
  await t?.app.close();
  t = undefined;
});

/** A fake NAS: host key `key`, records every command, answers with canned output. */
function fakeSsh(state: { key: string; opened: number; commands: string[]; scans: number }) {
  const client: SshClient = {
    scan: async () => {
      state.scans++;
      return { fingerprint: state.key, algo: 'ssh-ed25519' };
    },
    open: async (_target, privateKey, pin) => {
      expect(privateKey).toContain('OPENSSH PRIVATE KEY');
      if (pin !== state.key) throw new SshFailure('host_key_mismatch');
      state.opened++;
      return {
        close: () => undefined,
        exec: async (cmd): Promise<SshExecResult> => {
          state.commands.push(cmd);
          if (cmd === 'df -P -k') {
            return {
              code: 0,
              stdout:
                'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/md0 1000 400 600 40% /volume1\ntmpfs 10 0 10 0% /run\n',
              stderr: '',
            };
          }
          if (cmd === 'cat /proc/mdstat') {
            return {
              code: 0,
              stdout:
                'md0 : active raid1 sdb1[1] sda1[0]\n      100 blocks super 1.2 [2/1] [U_]\n      [==>..]  recovery = 12.5% (1/8) finish=1min\n',
              stderr: '',
            };
          }
          if (cmd.startsWith('lsblk')) {
            return {
              code: 0,
              stdout: JSON.stringify({
                blockdevices: [
                  { name: 'sda', size: 4000, type: 'disk', model: 'WD Red', rota: true },
                  { name: 'sda;reboot', size: 1, type: 'disk', model: 'x', rota: true },
                  { name: 'loop0', size: 1, type: 'loop', model: null, rota: false },
                ],
              }),
              stderr: '',
            };
          }
          if (cmd.startsWith('smartctl')) {
            return { code: 2, stdout: '{}', stderr: 'Permission denied' };
          }
          if (cmd.startsWith('sudo -n smartctl')) {
            return {
              code: 0,
              stdout: JSON.stringify({
                smart_status: { passed: true },
                temperature: { current: 38 },
                power_on_time: { hours: 1200 },
                ata_smart_attributes: { table: [{ id: 5, raw: { value: 0 } }] },
              }),
              stderr: '',
            };
          }
          if (cmd === 'testparm -s') {
            return { code: 0, stdout: '[global]\n[zentrale]\n[homes]\n[Fotos]\n', stderr: '' };
          }
          return { code: 0, stdout: 'Linux dh2300 6.1 aarch64\n', stderr: '' };
        },
      };
    },
  };
  return client;
}

interface Rpc {
  action: string;
  params: Record<string, unknown>;
}

/** Answers nas.* like a healthy agent and records the requests. */
function respond(a: WsClient, rpcs: Rpc[], state = { mounted: false }) {
  let on = true;
  stopResponder = () => {
    on = false;
  };
  stoppers.push(stopResponder);
  void (async () => {
    while (on) {
      const m = await a.next((x) => x.type === 'rpc', 20_000).catch(() => null);
      if (!m) return;
      const params = (m.params ?? {}) as Record<string, unknown>;
      rpcs.push({ action: m.action as string, params });
      const name = (params.name as string) ?? 'nas';
      const st = (mounted: boolean) => ({
        name,
        state: mounted ? 'mounted' : 'not_mounted',
        path: `/opt/homelab/nas/${name}`,
        credentials: true,
        freeBytes: mounted ? 1e9 : null,
        totalBytes: mounted ? 2e9 : null,
        error: null,
      });
      if (m.action === 'nas.mount') state.mounted = true;
      if (m.action === 'nas.unmount') state.mounted = false;
      const data =
        m.action === 'nas.status'
          ? { mounts: [{ ...st(state.mounted), name: 'nas' }] }
          : m.action === 'nas.unmount' && params.forget
            ? { ...st(false), state: 'missing', credentials: false }
            : st(state.mounted);
      a.send({ type: 'rpc.result', id: m.id, ok: true, data });
    }
  })();
}

async function setup(ssh?: ReturnType<typeof fakeSsh>) {
  t = await makeApp({
    env: { HZ_DATA_DIR: emptyDir() },
    captureLogs: true,
    ...(ssh ? { nasSsh: ssh } : {}),
  });
  const { cookie } = await completeSetup(t);
  const url = await listen(t);
  const e = await enrollAgent(t, url, cookie);
  agent = e.agent;
  return { cookie, url, serverId: e.serverId, agent: e.agent };
}

const mountBody = (serverId: string, over: Record<string, unknown> = {}) => ({
  serverId,
  host: '192.168.1.20',
  share: 'zentrale',
  username: 'zentrale',
  password: PASSWORD,
  uid: 1000,
  gid: 1000,
  ...over,
});

const ROUTES = [
  ['GET', '/api/storage/nas'],
  ['PUT', '/api/storage/nas/mounts/nas'],
  ['POST', '/api/storage/nas/mounts/nas/mount'],
  ['POST', '/api/storage/nas/mounts/nas/unmount'],
  ['DELETE', '/api/storage/nas/mounts/nas'],
  ['PUT', '/api/storage/nas/ssh'],
  ['POST', '/api/storage/nas/ssh/key'],
  ['POST', '/api/storage/nas/ssh/scan'],
  ['POST', '/api/storage/nas/ssh/trust'],
  ['POST', '/api/storage/nas/ssh/refresh'],
  ['DELETE', '/api/storage/nas/ssh'],
] as const;

const STEP_UP = [
  ['PUT', '/api/storage/nas/mounts/nas'],
  ['POST', '/api/storage/nas/mounts/nas/unmount'],
  ['DELETE', '/api/storage/nas/mounts/nas'],
  ['PUT', '/api/storage/nas/ssh'],
  ['POST', '/api/storage/nas/ssh/key'],
  ['POST', '/api/storage/nas/ssh/trust'],
  ['DELETE', '/api/storage/nas/ssh'],
] as const;

describe('nas routes: session, step-up, module', () => {
  it('every route needs an admin session', async () => {
    t = await makeApp();
    for (const [method, url] of ROUTES) {
      const res = await t.app.inject({ method, url, payload: {} });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('changes need step-up', async () => {
    const s = await setup();
    for (const [method, url] of STEP_UP) {
      const res = await T().app.inject({
        method,
        url,
        headers: authHeaders(s.cookie),
        payload:
          method === 'PUT' && url.includes('mounts')
            ? mountBody(s.serverId)
            : url.endsWith('/ssh')
              ? { host: '192.168.1.20', username: 'zentrale' }
              : url.endsWith('trust')
                ? { fingerprint: FP_A }
                : {},
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json()).toMatchObject({ error: 'step_up_required' });
    }
  });

  it('module storage off: 404 and alerts resolved', async () => {
    const s = await setup();
    const key = nasAlertKey({ kind: 'mount', name: 'nas' });
    T().app.hzCore.alerts.raise(key, 'warn', 'x', 'y', s.serverId, 'system');
    await T().app.inject({
      method: 'PUT',
      url: '/api/settings/modules',
      headers: authHeaders(s.cookie),
      payload: { storage: false },
    });
    expect(T().app.hzCore.alerts.active(key)).toBeNull();
    const res = await T().app.inject({
      method: 'GET',
      url: '/api/storage/nas',
      headers: authHeaders(s.cookie),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('nas mounts', () => {
  it('rejects injection in host, share, user, password, name and extra fields', async () => {
    const s = await setup();
    const bad: [string, Record<string, unknown>][] = [
      ['nas', { host: '8.8.8.8' }],
      ['nas', { host: '127.0.0.1' }],
      ['nas', { host: 'evil.example.com' }],
      ['nas', { host: '192.168.1.20/x' }],
      ['nas', { share: 'a,uid=0' }],
      ['nas', { share: '../etc' }],
      ['nas', { username: 'a\nb' }],
      ['nas', { password: 'a\nusername=root' }],
      ['nas', { domain: 'a,b' }],
      ['nas', { mountPoint: '/etc' }],
      ['nas', { serverId: 'unknownserver01' }],
      ['..%2Fetc', {}],
      ['NAS', {}],
    ];
    for (const [name, over] of bad) {
      const res = await withStepUp(T(), () =>
        T().app.inject({
          method: 'PUT',
          url: `/api/storage/nas/mounts/${name}`,
          headers: authHeaders(s.cookie),
          payload: mountBody(s.serverId, over),
        }),
      );
      expect(res.statusCode, JSON.stringify(over)).toBe(400);
    }
    expect(T().app.hzCore.nas.view().mounts).toHaveLength(0);
  });

  it('a new mount needs a password; the password is never returned, logged or stored in clear', async () => {
    const s = await setup();
    const rpcs: Rpc[] = [];
    respond(s.agent, rpcs);
    const noPw = await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId, { password: undefined }),
      }),
    );
    expect(noPw.statusCode).toBe(400);
    const res = await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId),
      }),
    );
    expect(res.statusCode).toBe(200);
    const body = nasResponseSchema.parse(res.json());
    expect(body.mounts[0]).toMatchObject({
      name: 'nas',
      passwordSet: true,
      path: '/opt/homelab/nas/nas',
    });
    expect(body.mounts[0]?.status?.state).toBe('mounted');
    expect(res.body).not.toContain(PASSWORD);
    // The agent got it exactly once, with the derived name and no path.
    const mounts = rpcs.filter((r) => r.action === 'nas.mount');
    expect(mounts).toHaveLength(1);
    expect(mounts[0]?.params.password).toBe(PASSWORD);
    expect(Object.keys(mounts[0]?.params ?? {})).not.toContain('mountPoint');
    // Not in clear in any table, not in the log.
    const dump =
      JSON.stringify(T().db.sqlite.prepare('SELECT value_json FROM settings').all()) +
      JSON.stringify(T().db.sqlite.prepare('SELECT * FROM audit_log').all());
    expect(dump).not.toContain(PASSWORD);
    expect(T().logs.join('\n')).not.toContain(PASSWORD);
    const get = await T().app.inject({
      method: 'GET',
      url: '/api/storage/nas',
      headers: authHeaders(s.cookie),
    });
    expect(get.body).not.toContain(PASSWORD);
  });

  it('a new host drops the stored password', async () => {
    const s = await setup();
    respond(s.agent, []);
    await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId),
      }),
    );
    const moved = await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId, { host: '192.168.1.99', password: undefined }),
      }),
    );
    expect(moved.statusCode).toBe(400);
  });

  it('auto-remount sends no password; unmount stops it; delete forgets', async () => {
    const s = await setup();
    const rpcs: Rpc[] = [];
    const state = { mounted: false };
    respond(s.agent, rpcs, state);
    await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId),
      }),
    );
    // The share drops; the next check mounts it again, without the password.
    state.mounted = false;
    await T().app.hzCore.nas.checkMounts();
    const again = rpcs.filter((r) => r.action === 'nas.mount');
    expect(again).toHaveLength(2);
    expect(again[1]?.params).not.toHaveProperty('password');
    // Lost share: a warning first, then the OK once it is mounted again.
    const key = nasAlertKey({ kind: 'mount', name: 'nas' });
    const rows = T()
      .db.sqlite.prepare('SELECT level, state FROM alerts WHERE key = ? ORDER BY opened_at')
      .all(key) as { level: string; state: string }[];
    expect(rows.map((r) => r.level)).toEqual(['warn', 'ok']);
    expect(rows[0]?.state).not.toBe('open');
    expect(T().app.hzCore.alerts.active(key)).toBeNull();
    // Unmount by the admin: not mounted again.
    await withStepUp(T(), () =>
      T().app.inject({
        method: 'POST',
        url: '/api/storage/nas/mounts/nas/unmount',
        headers: authHeaders(s.cookie),
      }),
    );
    await T().app.hzCore.nas.checkMounts();
    expect(rpcs.filter((r) => r.action === 'nas.mount')).toHaveLength(2);
    const del = await withStepUp(T(), () =>
      T().app.inject({
        method: 'DELETE',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
      }),
    );
    expect(del.statusCode).toBe(200);
    expect(rpcs.at(-1)).toMatchObject({ action: 'nas.unmount', params: { forget: true } });
    expect(T().app.hzCore.nas.view().mounts).toHaveLength(0);
  });

  it('backup target: only an existing share, and only its own server writes there', async () => {
    const s = await setup();
    const target = (nasMount: string | null) =>
      withStepUp(T(), () =>
        T().app.inject({
          method: 'PUT',
          url: '/api/storage/backup-target',
          headers: authHeaders(s.cookie),
          payload: {
            enabled: true,
            serverIds: [s.serverId, pi.serverId],
            dbServerId: null,
            keep: 7,
            time: '05:00',
            nasMount,
          },
        }),
      );
    const pi = await enrollAgent(T(), s.url, s.cookie, 'pi');
    piAgent = pi.agent;
    // Unknown share: refused.
    expect((await target('nas')).statusCode).toBe(400);
    const rpcs: Rpc[] = [];
    respond(s.agent, rpcs);
    const piRpcs: Rpc[] = [];
    respond(pi.agent, piRpcs);
    await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId),
      }),
    );
    expect((await target('nas')).statusCode).toBe(200);
    expect(T().app.hzCore.backupTarget.settings().nasMount).toBe('nas');
    void T()
      .app.hzCore.backupTarget.start()
      .catch(() => undefined);
    await until(() => rpcs.some((r) => r.action === 'backup.target.status'), 5000);
    expect(rpcs.find((r) => r.action === 'backup.target.status')?.params).toEqual({ nas: 'nas' });
    await until(() => piRpcs.some((r) => r.action === 'backup.target.status'), 5000);
    // The other server keeps /opt/homelab/backup-target.
    expect(piRpcs.find((r) => r.action === 'backup.target.status')?.params).toEqual({});
  });

  it('moving a share away from an offline server is refused', async () => {
    const s = await setup();
    respond(s.agent, []);
    const pi = await enrollAgent(T(), s.url, s.cookie, 'pi');
    piAgent = pi.agent;
    await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(s.serverId),
      }),
    );
    stopResponder?.();
    s.agent.close();
    await until(() => !T().app.hzCore.hub.isConnected(s.serverId), 5000);
    const res = await withStepUp(T(), () =>
      T().app.inject({
        method: 'PUT',
        url: '/api/storage/nas/mounts/nas',
        headers: authHeaders(s.cookie),
        payload: mountBody(pi.serverId),
      }),
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'agent_offline' });
    expect(T().app.hzCore.nas.view().mounts[0]?.serverId).toBe(s.serverId);
  });
});

describe('nas ssh', () => {
  const sshSetup = async () => {
    const state = { key: FP_A, opened: 0, commands: [] as string[], scans: 0 };
    const s = await setup(fakeSsh(state));
    const put = (method: 'PUT' | 'POST', url: string, payload?: unknown) =>
      withStepUp(T(), () =>
        T().app.inject({
          method,
          url,
          headers: authHeaders(s.cookie),
          ...(payload ? { payload } : {}),
        }),
      );
    return { s, state, put };
  };

  it('generates an ed25519 key; only the public key is ever shown', async () => {
    const { put } = await sshSetup();
    await put('PUT', '/api/storage/nas/ssh', { host: 'dh2300.local', username: 'zentrale' });
    const res = await put('POST', '/api/storage/nas/ssh/key');
    const body = nasResponseSchema.parse(res.json());
    expect(body.ssh.authorizedKey).toMatch(
      /^from="IP-DER-ZENTRALE",restrict ssh-ed25519 [A-Za-z0-9+/=]+ homelab-zentrale$/,
    );
    expect(res.body).not.toContain('PRIVATE KEY');
    const dump = JSON.stringify(T().db.sqlite.prepare('SELECT value_json FROM settings').all());
    expect(dump).not.toContain('PRIVATE KEY');
    expect(T().logs.join('\n')).not.toContain('PRIVATE KEY');
  });

  it('rejects public hosts', async () => {
    const { put } = await sshSetup();
    for (const host of ['8.8.8.8', 'nas.example.com', '127.0.0.1', '169.254.0.5']) {
      const res = await put('PUT', '/api/storage/nas/ssh', { host, username: 'zentrale' });
      expect(res.statusCode).toBe(400);
    }
  });

  it('no command before the host key is pinned; trust only the key just seen', async () => {
    const { s, state, put } = await sshSetup();
    await put('PUT', '/api/storage/nas/ssh', { host: '192.168.1.20', username: 'zentrale' });
    await put('POST', '/api/storage/nas/ssh/key');
    const r1 = await T().app.inject({
      method: 'POST',
      url: '/api/storage/nas/ssh/refresh',
      headers: authHeaders(s.cookie),
    });
    expect(nasResponseSchema.parse(r1.json()).ssh.error).toBe('host_key_unknown');
    expect(state.opened).toBe(0);
    const scan = await T().app.inject({
      method: 'POST',
      url: '/api/storage/nas/ssh/scan',
      headers: authHeaders(s.cookie),
    });
    expect(scan.json()).toMatchObject({ fingerprint: FP_A, pinned: false, changed: false });
    // Confirming a different key than the NAS shows now is refused.
    const wrong = await put('POST', '/api/storage/nas/ssh/trust', { fingerprint: FP_B });
    expect(wrong.statusCode).toBe(409);
    const ok = await put('POST', '/api/storage/nas/ssh/trust', { fingerprint: FP_A });
    expect(nasResponseSchema.parse(ok.json()).ssh.hostKey?.fingerprint).toBe(FP_A);
  });

  it('runs only allowlisted commands and builds the status', async () => {
    const { s, state, put } = await sshSetup();
    await put('PUT', '/api/storage/nas/ssh', { host: '192.168.1.20', username: 'zentrale' });
    await put('POST', '/api/storage/nas/ssh/key');
    await put('POST', '/api/storage/nas/ssh/trust', { fingerprint: FP_A });
    const res = await T().app.inject({
      method: 'POST',
      url: '/api/storage/nas/ssh/refresh',
      headers: authHeaders(s.cookie),
    });
    const ssh = nasResponseSchema.parse(res.json()).ssh;
    expect(ssh.error).toBeNull();
    expect(ssh.status?.volumes).toEqual([
      { mount: '/volume1', totalBytes: 1024000, usedBytes: 409600, freeBytes: 614400 },
    ]);
    expect(ssh.status?.raid[0]).toMatchObject({
      name: 'md0',
      level: 'raid1',
      up: 1,
      expected: 2,
      progress: 12.5,
    });
    // The disk with an injected name was dropped; sudo -n fallback was used.
    expect(ssh.status?.disks.map((d) => d.name)).toEqual(['sda']);
    expect(ssh.status?.disks[0]).toMatchObject({
      smart: 'ok',
      temperatureC: 38,
      powerOnHours: 1200,
    });
    expect(ssh.status?.shares).toEqual(['zentrale', 'Fotos']);
    expect(state.commands.length).toBeGreaterThan(0);
    for (const c of state.commands) expect(isAllowedCommand(c), c).toBe(true);
    expect(state.commands.join('\n')).not.toContain('reboot');
  });

  it('a changed host key is refused and raises a crit alert', async () => {
    const { s, state, put } = await sshSetup();
    await put('PUT', '/api/storage/nas/ssh', { host: '192.168.1.20', username: 'zentrale' });
    await put('POST', '/api/storage/nas/ssh/key');
    await put('POST', '/api/storage/nas/ssh/trust', { fingerprint: FP_A });
    state.key = FP_B;
    const res = await T().app.inject({
      method: 'POST',
      url: '/api/storage/nas/ssh/refresh',
      headers: authHeaders(s.cookie),
    });
    expect(nasResponseSchema.parse(res.json()).ssh.error).toBe('host_key_mismatch');
    expect(state.commands).toHaveLength(0);
    expect(T().app.hzCore.alerts.active(nasAlertKey({ kind: 'hostkey' }))?.level).toBe('crit');
    const scan = await T().app.inject({
      method: 'POST',
      url: '/api/storage/nas/ssh/scan',
      headers: authHeaders(s.cookie),
    });
    expect(scan.json()).toMatchObject({ fingerprint: FP_B, changed: true });
  });

  it('a new address forgets the pinned host key', async () => {
    const { put } = await sshSetup();
    await put('PUT', '/api/storage/nas/ssh', { host: '192.168.1.20', username: 'zentrale' });
    await put('POST', '/api/storage/nas/ssh/trust', { fingerprint: FP_A });
    expect(T().app.hzCore.nas.view().ssh.hostKey).not.toBeNull();
    await put('PUT', '/api/storage/nas/ssh', { host: '192.168.1.21', username: 'zentrale' });
    expect(T().app.hzCore.nas.view().ssh.hostKey).toBeNull();
  });
});

describe('ssh command allowlist', () => {
  it('smartCommand only takes plain disk names', () => {
    for (const d of ['sda;reboot', 'sda $(id)', '../sda', 'sda\n', 'mmcblk0', '']) {
      expect(() => smartCommand(d, false)).toThrow();
    }
    expect(smartCommand('nvme0n1', true)).toBe(
      'sudo -n smartctl -j -H -A -i -n standby /dev/nvme0n1',
    );
  });
  it('isAllowedCommand refuses anything else', () => {
    for (const c of [
      'rm -rf /',
      'df -P -k; reboot',
      'cat /etc/shadow',
      'smartctl -j /dev/sda',
      'sudo reboot',
      'df -P -k\n',
    ]) {
      expect(isAllowedCommand(c), c).toBe(false);
    }
  });
});

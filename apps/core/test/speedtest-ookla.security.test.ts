import { afterEach, describe, expect, it } from 'vitest';
import {
  errorResponseSchema,
  speedtestResponseSchema,
  speedtestSettingsSchema,
  type SpeedtestResponse,
} from '@hz/shared';
import type { Received, WsClient } from './agent-helpers.js';
import type { TestApp } from './helpers.js';
import {
  api,
  dropStepUp,
  grantStepUp,
  ok,
  rpcFail,
  rpcsOf,
  settle,
  withAutomation,
  type AutoSetup,
} from './tasks-helpers.js';
import { installErrorText } from '../src/speedtest/service.js';
import { RpcError } from '../src/agents/hub.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const MIB = 1024 * 1024;
const ACCEPT = { acceptLicense: true, acceptGdpr: true };

const cloudflare = {
  downloadMbps: 200,
  uploadMbps: 40,
  latencyMs: 12,
  jitterMs: 1,
  downloadBytes: 40 * MIB,
  uploadBytes: 10 * MIB,
  durationMs: 21_000,
  colo: 'VIE',
};
const ookla = {
  engine: 'ookla',
  downloadMbps: 94,
  uploadMbps: 40,
  latencyMs: 7.4,
  jitterMs: 0.8,
  downloadBytes: 120 * MIB,
  uploadBytes: 50 * MIB,
  durationMs: 20_000,
  colo: null,
  ooklaServer: { id: 12345, name: 'Magenta', location: 'Wien' },
};

interface Sim {
  install: (m: Received) => Record<string, unknown> | 'silent';
  ooklaRun: (m: Received) => Record<string, unknown> | 'silent';
}

async function setup(sim: Partial<Sim> = {}): Promise<AutoSetup> {
  const s = await withAutomation(clients, {
    reply: (m) => {
      if (m.action === 'speedtest.install') {
        return sim.install?.(m) ?? ok(m, { version: '1.2.0', arch: 'x86_64' });
      }
      if (m.action !== 'speedtest.run') return null;
      const p = m.params as Record<string, unknown>;
      if (p.engine === 'ookla') return sim.ooklaRun?.(m) ?? ok(m, ookla);
      return ok(m, cloudflare);
    },
  });
  t = s.t;
  const res = await api(s, 'PUT', '/api/speedtest/settings', { serverId: s.serverId });
  expect(res.statusCode, res.body).toBe(200);
  return s;
}

async function view(s: AutoSetup): Promise<SpeedtestResponse> {
  const res = await api(s, 'GET', '/api/speedtest?days=7');
  expect(res.statusCode, res.body).toBe(200);
  return speedtestResponseSchema.parse(res.json());
}

async function install(s: AutoSetup) {
  grantStepUp(s.t);
  const res = await api(s, 'POST', '/api/speedtest/ookla/install', ACCEPT);
  dropStepUp(s.t);
  return res;
}

async function measure(s: AutoSetup): Promise<void> {
  const res = await api(s, 'POST', '/api/speedtest/run');
  expect(res.statusCode, res.body).toBe(202);
  await settle(s);
}

const storedOokla = (s: AutoSetup) => {
  const row = s.t.db.sqlite
    .prepare("SELECT value_json FROM settings WHERE key = 'speedtest'")
    .get() as { value_json: string };
  return speedtestSettingsSchema.parse(JSON.parse(row.value_json)).ookla;
};

describe('speedtest Ookla: acceptance and install', () => {
  it('install needs step-up; without it nothing is accepted and no RPC is sent', async () => {
    const s = await setup();
    const res = await api(s, 'POST', '/api/speedtest/ookla/install', ACCEPT);
    expect(res.statusCode).toBe(403);
    expect(errorResponseSchema.parse(res.json()).error).toBe('step_up_required');
    expect(rpcsOf(s, 'speedtest.install')).toHaveLength(0);
    expect(storedOokla(s)).toEqual({ acceptedAt: null, installed: null });
  });

  it('install needs both terms literally accepted', async () => {
    const s = await setup();
    grantStepUp(s.t);
    for (const bad of [
      {},
      { acceptLicense: true },
      { acceptLicense: true, acceptGdpr: false },
      { acceptLicense: 'true', acceptGdpr: 'true' },
      { ...ACCEPT, url: 'https://evil.example/speedtest.tgz' },
      { ...ACCEPT, sha256: 'a'.repeat(64) },
    ]) {
      const res = await api(s, 'POST', '/api/speedtest/ookla/install', bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(rpcsOf(s, 'speedtest.install')).toHaveLength(0);
    expect(storedOokla(s).acceptedAt).toBeNull();
  });

  it('accepts with step-up, sends only the two flags, records time and install', async () => {
    const s = await setup();
    const before = await view(s);
    expect(before.engine).toBe('cloudflare');
    const res = await install(s);
    expect(res.statusCode, res.body).toBe(200);
    const sent = rpcsOf(s, 'speedtest.install');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.params).toEqual(ACCEPT);
    expect(storedOokla(s)).toEqual({
      acceptedAt: s.t.clock.t,
      installed: { serverId: s.serverId, version: '1.2.0', at: s.t.clock.t },
    });
    expect((await view(s)).engine).toBe('ookla');
    const audit = s.t.db.sqlite
      .prepare("SELECT action FROM audit_log WHERE action LIKE 'speedtest.ookla.%' ORDER BY id")
      .all() as { action: string }[];
    expect(audit.map((a) => a.action)).toEqual([
      'speedtest.ookla.accept',
      'speedtest.ookla.install',
    ]);
  });

  it('a failed install keeps the acceptance and stays on Cloudflare', async () => {
    const s = await setup({
      install: (m) => rpcFail(m, 'failed', 'checksum mismatch, nothing installed'),
    });
    const res = await install(s);
    expect(res.statusCode).toBe(502);
    expect(errorResponseSchema.parse(res.json()).error).toBe('agent_error');
    expect(res.body).toContain('Prüfsumme falsch, nichts installiert');
    expect(res.body).not.toContain('checksum');
    expect(storedOokla(s).acceptedAt).toBe(s.t.clock.t);
    expect(storedOokla(s).installed).toBeNull();
    expect((await view(s)).engine).toBe('cloudflare');
  });

  it('the settings PUT can not set the acceptance', async () => {
    const s = await setup();
    const res = await api(s, 'PUT', '/api/speedtest/settings', {
      ookla: { acceptedAt: 1, installed: { serverId: s.serverId, version: '1.2.0', at: 1 } },
    });
    expect(res.statusCode).toBe(400);
    expect(storedOokla(s)).toEqual({ acceptedAt: null, installed: null });
  });

  it('withdraw switches back to Cloudflare and has the server delete the CLI', async () => {
    const s = await setup();
    expect((await install(s)).statusCode).toBe(200);
    const res = await api(s, 'DELETE', '/api/speedtest/ookla');
    expect(res.statusCode, res.body).toBe(200);
    expect((res.json() as { removed: boolean }).removed).toBe(true);
    const un = rpcsOf(s, 'speedtest.uninstall');
    expect(un).toHaveLength(1);
    expect(un[0]?.params).toEqual({});
    expect(storedOokla(s)).toEqual({ acceptedAt: null, installed: null });
    await measure(s);
    const runs = rpcsOf(s, 'speedtest.run');
    expect(runs.map((r) => (r.params as Record<string, unknown>).engine)).toEqual([undefined]);
  });
});

describe('speedtest Ookla: withdraw during install', () => {
  it('refuses DELETE with 409 busy while an install runs; the install result stands', async () => {
    let pending: Received | null = null;
    const s = await setup({
      install: (m) => {
        pending = m;
        return 'silent';
      },
    });
    grantStepUp(s.t);
    const installing = api(s, 'POST', '/api/speedtest/ookla/install', ACCEPT);
    await new Promise<void>((r) => {
      const tick = (): void => {
        if (pending) r();
        else setTimeout(tick, 5);
      };
      tick();
    });
    expect((await view(s)).installing).toBe(true);
    const del = await api(s, 'DELETE', '/api/speedtest/ookla');
    expect(del.statusCode).toBe(409);
    expect(errorResponseSchema.parse(del.json()).error).toBe('busy');
    const m = pending as unknown as Received;
    s.agent.send(ok(m, { version: '1.2.0', arch: 'x86_64' }));
    expect((await installing).statusCode).toBe(200);
    dropStepUp(s.t);
    expect(storedOokla(s).installed).not.toBeNull();
    expect(storedOokla(s).acceptedAt).not.toBeNull();
  });

  it('install errors get fixed German texts, agent messages are never shown', () => {
    const cases: [RpcError, string][] = [
      [new RpcError('not_allowed', 'action not allowed'), 'Agent zu alt, bitte aktualisieren'],
      [
        new RpcError('failed', 'checksum mismatch, nothing installed'),
        'Prüfsumme falsch, nichts installiert',
      ],
      [
        new RpcError('failed', 'download redirected, nothing installed'),
        'Download umgeleitet, bitte melden',
      ],
      [new RpcError('failed', 'download failed (status 404)'), 'Download fehlgeschlagen'],
      [new RpcError('failed', 'install.speedtest.net not reachable'), 'Download fehlgeschlagen'],
      [
        new RpcError('failed', 'CPU architecture not supported'),
        'CPU-Architektur nicht unterstützt',
      ],
      [new RpcError('timeout'), 'Zeitüberschreitung'],
      [new RpcError('failed', '<script>x</script>'), 'Installation fehlgeschlagen'],
    ];
    for (const [err, text] of cases) expect(installErrorText(err), err.detail).toBe(text);
  });
});

describe('speedtest Ookla: runs and fallback', () => {
  it('without acceptance the agent only ever gets the Cloudflare run (no engine key)', async () => {
    const s = await setup();
    await measure(s);
    const runs = rpcsOf(s, 'speedtest.run');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.params).toEqual({ maxSeconds: 10, maxBytes: 100 * MIB });
    const [r] = (await view(s)).results;
    expect(r).toMatchObject({ engine: 'cloudflare', fallback: false, colo: 'VIE' });
  });

  it('Ookla measures once installed; the history records engine and server', async () => {
    const s = await setup();
    await api(s, 'PUT', '/api/speedtest/settings', { ooklaServerId: 12345 });
    expect((await install(s)).statusCode).toBe(200);
    await measure(s);
    const runs = rpcsOf(s, 'speedtest.run');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.params).toEqual({
      engine: 'ookla',
      ooklaServerId: 12345,
      maxSeconds: 10,
      maxBytes: 100 * MIB,
    });
    const [r] = (await view(s)).results;
    expect(r).toMatchObject({
      ok: true,
      engine: 'ookla',
      fallback: false,
      colo: null,
      location: 'Magenta · Wien',
      downloadMbps: 94,
      bytes: 170 * MIB,
    });
  });

  it('a failed Ookla run falls back to Cloudflare in the same run', async () => {
    const s = await setup({ ooklaRun: (m) => rpcFail(m, 'failed', 'Ookla CLI exited with 1') });
    expect((await install(s)).statusCode).toBe(200);
    await measure(s);
    const runs = rpcsOf(s, 'speedtest.run').map((r) => r.params as Record<string, unknown>);
    expect(runs.map((p) => p.engine)).toEqual(['ookla', undefined]);
    const [r] = (await view(s)).results;
    expect(r).toMatchObject({ ok: true, engine: 'cloudflare', fallback: true, colo: 'VIE' });
    // Still installed: the next run tries Ookla again.
    expect(storedOokla(s).installed).not.toBeNull();
  });

  it('an answer claiming another engine is not trusted', async () => {
    const s = await setup({ ooklaRun: (m) => ok(m, { ...cloudflare, engine: 'cloudflare' }) });
    expect((await install(s)).statusCode).toBe(200);
    await measure(s);
    expect(rpcsOf(s, 'speedtest.run')).toHaveLength(2);
    const [r] = (await view(s)).results;
    expect(r).toMatchObject({ engine: 'cloudflare', fallback: true });
  });

  it('a missing CLI (not_found) falls back and forgets the install', async () => {
    const s = await setup({ ooklaRun: (m) => rpcFail(m, 'not_found', 'Ookla CLI not installed') });
    expect((await install(s)).statusCode).toBe(200);
    await measure(s);
    expect(storedOokla(s).installed).toBeNull();
    expect(storedOokla(s).acceptedAt).not.toBeNull();
    expect((await view(s)).engine).toBe('cloudflare');
  });

  it('settings from before the Ookla engine keep working and are not clobbered', async () => {
    const s = await setup();
    s.t.db.sqlite.prepare("UPDATE settings SET value_json = ? WHERE key = 'speedtest'").run(
      JSON.stringify({
        serverId: s.serverId,
        intervalHours: 3,
        maxMb: 50,
        maxSeconds: 8,
        minDownMbps: 40,
        minUpMbps: null,
      }),
    );
    const v = await view(s);
    expect(v.settings).toMatchObject({ intervalHours: 3, maxMb: 50, engine: 'ookla' });
    await api(s, 'PUT', '/api/speedtest/settings', { engine: 'cloudflare' });
    await api(s, 'PUT', '/api/speedtest/settings', { minUpMbps: 10 });
    expect((await view(s)).settings).toMatchObject({
      intervalHours: 3,
      minDownMbps: 40,
      minUpMbps: 10,
      engine: 'cloudflare',
    });
  });
});

describe('speedtest Ookla: stored columns (migration 20)', () => {
  it('engine, fallback and location are columns; colo keeps the Cloudflare code', async () => {
    const s = await setup({ ooklaRun: (m) => rpcFail(m, 'failed', 'Ookla CLI exited with 1') });
    expect((await install(s)).statusCode).toBe(200);
    await measure(s);
    const row = s.t.db.sqlite
      .prepare('SELECT engine, fallback, colo, location FROM speedtest_results')
      .get();
    expect(row).toEqual({ engine: 'cloudflare', fallback: 1, colo: 'VIE', location: null });
  });
});

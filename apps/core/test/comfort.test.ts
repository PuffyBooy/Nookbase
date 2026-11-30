import { afterEach, describe, expect, it } from 'vitest';
import {
  problemsResponseSchema,
  tidyPreviewResponseSchema,
  tidyRunResponseSchema,
  type Alert,
  type CheckSummary,
  type ContainerSummary,
  type FritzDevice,
  type ServerSummary,
} from '@hz/shared';
import {
  DEVICES_SETTING,
  NewDeviceService,
  deviceId,
  fritzDevicesOf,
  haEntitiesOf,
} from '../src/comfort/devices.js';
import { buildProblems, moduleOfAlert } from '../src/comfort/problems.js';
import { openDatabase } from '../src/db/index.js';
import { readSetting } from '../src/db/settings.js';
import { HttpError } from '../src/http/errors.js';
import { until, withStepUp, type WsClient } from './agent-helpers.js';
import { IMG_FREE, TIDY_CONTAINERS, tidyReplies } from './comfort-helpers.js';
import { containerByName, withAgent, type AgentSetup } from './container-helpers.js';
import { authHeaders, T0, type TestApp } from './helpers.js';

const DAY = 24 * 60 * 60_000;

// Minimal objects: buildProblems reads only these fields.
function server(over: Partial<ServerSummary> = {}): ServerSummary {
  return {
    id: 'srv-aaaaaaaa',
    name: 'heimserver',
    status: 'ok',
    reasons: [],
    lastSeen: null,
    ...over,
  } as unknown as ServerSummary;
}
function container(over: Partial<ContainerSummary> = {}): ContainerSummary {
  return {
    id: 'ctr-aaaaaaaa',
    serverId: 'srv-aaaaaaaa',
    serverName: 'heimserver',
    name: 'nextcloud',
    state: 'running',
    health: 'none',
    status: 'ok',
    exitCode: null,
    restartCount: null,
    startedAt: null,
    ...over,
  } as unknown as ContainerSummary;
}
function check(over: Partial<CheckSummary> = {}): CheckSummary {
  return {
    id: 'chk-aaaaaaaa',
    def: { name: 'blog', serverId: null },
    status: 'ok',
    reason: null,
    consecutiveFailures: 0,
    sslExpiresAt: null,
    domainExpiresAt: null,
    ...over,
  } as unknown as CheckSummary;
}
function alert(over: Partial<Alert> = {}): Alert {
  return {
    id: 'alert-aaaaaaaa',
    key: 'task:abc:failed',
    level: 'warn',
    title: 'Aufgabe fehlgeschlagen',
    body: 'Die Aufgabe „Backup“ ist um 03:00 fehlgeschlagen.',
    serverId: null,
    source: 'server',
    state: 'open',
    openedAt: new Date(T0 - 3600_000).toISOString(),
    ackedAt: null,
    resolvedAt: null,
    ...over,
  };
}

const base = {
  now: T0,
  servers: [],
  containers: [],
  checks: [],
  alerts: [],
  backupFailures: [],
  ai: false,
  moduleOn: () => true,
};

describe('buildProblems ("Was ist kaputt?")', () => {
  it('ranks crit before warn, then by kind, with explanation, next step and link', () => {
    const r = buildProblems({
      ...base,
      servers: [
        server({
          id: 'srv-bbbbbbbb',
          name: 'pi',
          reasons: [{ level: 'crit', code: 'offline', text: 'Offline seit 12:00' }],
        }),
        server({ reasons: [{ level: 'warn', code: 'disk_warn', text: 'Platte zu 88 % voll' }] }),
      ],
      containers: [
        container({ health: 'unhealthy', status: 'crit' }),
        container({
          id: 'ctr-bbbbbbbb',
          name: 'worker',
          state: 'exited',
          status: 'crit',
          exitCode: 137,
        }),
        container({ id: 'ctr-cccccccc', name: 'ok' }),
      ],
      checks: [check({ sslExpiresAt: new Date(T0 + 5 * DAY).toISOString() })],
      alerts: [alert()],
    });
    expect(problemsResponseSchema.parse(r)).toBeTruthy();
    expect(r.problems.map((p) => p.kind)).toEqual([
      'server_offline',
      'container_unhealthy',
      'container_exited',
      'disk',
      'cert',
      'alert',
    ]);
    expect(r.counts).toEqual({ crit: 3, warn: 3 });
    const exited = r.problems.find((p) => p.kind === 'container_exited');
    // Same texts as "Warum?" of M24.
    expect(exited?.why).toContain('Exit-Code 137');
    expect(exited?.href).toBe('/containers/ctr-bbbbbbbb/logs');
    const disk = r.problems.find((p) => p.kind === 'disk');
    expect(disk).toMatchObject({ href: '/cleanup?server=srv-aaaaaaaa', hrefLabel: 'Aufräumen' });
    expect(disk?.why).toContain('88 %');
    const cert = r.problems.find((p) => p.kind === 'cert');
    expect(cert?.why).toContain('5 Tagen');
    expect(r.problems.find((p) => p.kind === 'alert')?.href).toBe('/automation');
  });

  it('merges an open alert into the observation with the same key (Warum? works)', () => {
    const r = buildProblems({
      ...base,
      containers: [container({ health: 'unhealthy', status: 'crit' })],
      alerts: [
        alert({ key: 'container:srv-aaaaaaaa:nextcloud', level: 'crit', id: 'alert-bbbbbbbb' }),
      ],
    });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatchObject({ kind: 'container_unhealthy', alertId: 'alert-bbbbbbbb' });
  });

  it('skips info alerts and powered-off servers; filters by server', () => {
    const r = buildProblems({
      ...base,
      servers: [
        server({ status: 'off', reasons: [{ level: 'crit', code: 'offline', text: 'x' }] }),
        server({
          id: 'srv-bbbbbbbb',
          name: 'vps',
          reasons: [{ level: 'crit', code: 'ram_crit', text: 'RAM 97 %' }],
        }),
      ],
      alerts: [alert({ level: 'info' })],
      serverId: 'srv-bbbbbbbb',
    });
    expect(r.problems.map((p) => p.id)).toEqual(['server:srv-bbbbbbbb:ram']);
  });

  it('a site with SSL in 2 days is a certificate problem, not down', () => {
    const r = buildProblems({
      ...base,
      checks: [
        check({
          status: 'crit',
          consecutiveFailures: 0,
          sslExpiresAt: new Date(T0 + 2 * DAY).toISOString(),
        }),
      ],
    });
    expect(r.problems.map((p) => [p.kind, p.level])).toEqual([['cert', 'crit']]);
    const down = buildProblems({
      ...base,
      checks: [check({ status: 'crit', consecutiveFailures: 2, reason: 'HTTP 503' })],
    });
    expect(down.problems.map((p) => p.kind)).toEqual(['check_down']);
  });

  it('leaves out alerts of switched-off modules (github, homeassistant, games, integrations)', () => {
    const alerts = [
      alert({ id: 'alert-gh000001', key: 'deploy:t1:failed', source: 'github' }),
      alert({ id: 'alert-ha000001', key: 'ha:unreachable', source: 'ha' }),
      alert({ id: 'alert-fb000001', key: 'integration:fritzbox:internet', source: 'system' }),
      alert({ id: 'alert-gm000001', key: 'game:mc:setup', source: 'game' }),
      alert({ id: 'alert-sv000001', key: 'server:s1:cpu', source: 'server' }),
    ];
    const off = new Set(['github', 'homeassistant', 'fritzbox', 'games']);
    const r = buildProblems({ ...base, alerts, moduleOn: (id) => !off.has(id) });
    expect(r.problems.map((p) => p.alertId)).toEqual(['alert-sv000001']);
    expect(buildProblems({ ...base, alerts }).problems).toHaveLength(5);
    expect(moduleOfAlert({ source: 'system', key: 'task:abc' })).toBe('tasks');
    expect(moduleOfAlert({ source: 'server', key: 'server:x:disk' })).toBeNull();
  });

  it('a failed backup links to the game', () => {
    const r = buildProblems({
      ...base,
      backupFailures: [{ gameId: 'mc-aaaaaaaa', gameName: 'minecraft', serverId: null, at: T0 }],
    });
    expect(r.problems[0]).toMatchObject({ kind: 'backup_failed', href: '/games/mc-aaaaaaaa' });
  });
});

const KEY = Buffer.alloc(32, 7);

describe('NewDeviceService', () => {
  const dev = (name: string, mac: string | null): FritzDevice => ({
    name,
    ip: '192.168.178.20',
    mac,
    active: true,
    interface: 'wlan',
  });

  function setup() {
    const db = openDatabase(':memory:');
    let now = T0;
    const box: FritzDevice[] = [
      dev('handy', 'AA:BB:CC:DD:EE:01'),
      dev('heimserver', 'AA:BB:CC:DD:EE:02'),
    ];
    let haOn = false;
    let hold: Promise<void> | null = null;
    const svc = new NewDeviceService({
      db: db.db,
      now: () => now,
      idKey: KEY,
      fritz: async () => {
        const list = [...box];
        if (hold) await hold;
        return list;
      },
      ha: () =>
        haOn
          ? [
              {
                entityId: 'light.flur',
                name: 'Flur',
                state: 'on',
                unit: null,
                deviceClass: null,
                area: 'Flur',
                kinds: ['toggle'],
              },
            ]
          : null,
      serverNames: () => ['heimserver'],
    });
    return {
      db,
      svc,
      box,
      tick: () => (now += 60_000),
      ha: (on: boolean) => (haOn = on),
      hold: (p: Promise<void> | null) => (hold = p),
    };
  }
  const id = (mac: string) => deviceId(KEY, 'fritzbox', mac);

  it('takes a baseline first, then reports only new devices; servers do not count', async () => {
    const s = setup();
    const first = await s.svc.list();
    expect(first.devices).toEqual([]);
    expect(first.sources).toEqual(['fritzbox']);
    expect(first.skipped).toEqual(['tailscale']);
    s.tick();
    s.box.push(dev('drucker', 'AA:BB:CC:DD:EE:03'), dev('Heimserver', 'AA:BB:CC:DD:EE:09'));
    const next = await s.svc.list();
    expect(next.devices.map((d) => d.name)).toEqual(['drucker']);
    expect(next.devices[0]).toMatchObject({ source: 'fritzbox', enrollable: true, detail: 'WLAN' });
    // The settings hold keyed ids, never a MAC nor its plain hash.
    const stored = JSON.stringify(readSetting(s.db.db, DEVICES_SETTING));
    expect(stored).not.toMatch(/AA:BB/i);
    expect(stored).toContain(id('AA:BB:CC:DD:EE:03'));
    expect(id('AA:BB:CC:DD:EE:03')).not.toBe(
      deviceId(Buffer.alloc(32, 8), 'fritzbox', 'AA:BB:CC:DD:EE:03'),
    );
  });

  it('"Ignorieren" hides a device for good; unknown ids are 404', async () => {
    const s = setup();
    await s.svc.list();
    s.tick();
    s.box.push(dev('drucker', 'AA:BB:CC:DD:EE:03'));
    expect((await s.svc.list()).devices.map((d) => d.id)).toEqual([id('AA:BB:CC:DD:EE:03')]);
    expect((await s.svc.dismiss(id('AA:BB:CC:DD:EE:03'))).devices).toEqual([]);
    expect((await s.svc.list()).devices).toEqual([]);
    // Baseline devices and unknown ids cannot be dismissed (nothing to hide).
    await expect(s.svc.dismiss(id('AA:BB:CC:DD:EE:01'))).rejects.toBeInstanceOf(HttpError);
    await expect(s.svc.dismiss('0'.repeat(16))).rejects.toBeInstanceOf(HttpError);
  });

  it('a dismiss during a slow read is not lost', async () => {
    const s = setup();
    await s.svc.list();
    s.tick();
    s.box.push(dev('drucker', 'AA:BB:CC:DD:EE:03'));
    await s.svc.list();
    let release: () => void = () => undefined;
    s.hold(new Promise<void>((r) => (release = r)));
    const slow = s.svc.list();
    s.hold(null);
    await s.svc.dismiss(id('AA:BB:CC:DD:EE:03'));
    release();
    expect((await slow).devices).toEqual([]);
    expect((await s.svc.list()).devices).toEqual([]);
  });

  it('many new devices never push out the baseline or the dismissed ones', async () => {
    const s = setup();
    await s.svc.list();
    s.tick();
    s.box.push(dev('drucker', 'AA:BB:CC:DD:EE:03'));
    await s.svc.list();
    await s.svc.dismiss(id('AA:BB:CC:DD:EE:03'));
    // More new devices than DEVICES_FRESH_MAX (1000).
    for (let i = 0; i < 1100; i++) {
      s.box.push(
        dev(
          `gast-${i}`,
          `02:00:00:00:${String(Math.floor(i / 100)).padStart(2, '0')}:${String(i % 100).padStart(2, '0')}`,
        ),
      );
    }
    s.tick();
    await s.svc.list();
    s.tick();
    const names = (await s.svc.list()).devices.map((d) => d.name);
    expect(names).not.toContain('handy');
    expect(names).not.toContain('drucker');
    const stored = readSetting(s.db.db, DEVICES_SETTING) as { fresh: unknown[]; quiet: string[] };
    expect(stored.fresh.length).toBeLessThanOrEqual(1000);
    expect(stored.quiet).toEqual(
      expect.arrayContaining([id('AA:BB:CC:DD:EE:01'), id('AA:BB:CC:DD:EE:03')]),
    );
  });

  it('Home Assistant devices start their own baseline and are not enrollable', async () => {
    const s = setup();
    await s.svc.list();
    s.ha(true);
    expect((await s.svc.list()).devices).toEqual([]);
    expect((await s.svc.list()).sources).toEqual(['fritzbox', 'homeassistant']);
  });

  it('an unavailable source takes no baseline (never fetched, failing, HA empty)', async () => {
    const devices = [dev('handy', 'AA:BB:CC:DD:EE:01')];
    expect(fritzDevicesOf({ fetchedAt: null, error: null, devices: [] })).toBeNull();
    expect(fritzDevicesOf({ fetchedAt: 'x', error: 'Zeitüberschreitung', devices })).toBeNull();
    expect(fritzDevicesOf({ fetchedAt: 'x', error: null, devices })).toEqual(devices);
    expect(haEntitiesOf([])).toBeNull();
    // With the source unavailable first, the later first answer is still the baseline.
    const db = openDatabase(':memory:');
    let ready = false;
    const svc = new NewDeviceService({
      db: db.db,
      now: () => T0,
      idKey: KEY,
      fritz: () => Promise.resolve(ready ? devices : null),
      ha: () => null,
      serverNames: () => [],
    });
    expect((await svc.list()).sources).toEqual([]);
    ready = true;
    expect((await svc.list()).devices).toEqual([]);
  });
});

// ---- Aufräumen against a simulated agent ---------------------------------------------

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

describe('Aufräumen (tidy)', () => {
  async function setup(): Promise<AgentSetup> {
    const s = await withAgent(clients, { containers: TIDY_CONTAINERS, reply: tidyReplies() });
    t = s.t;
    return s;
  }

  it('preview lists only what is free, with sizes; protected and game containers are left out', async () => {
    const s = await setup();
    const res = await s.t.app.inject({
      method: 'POST',
      url: `/api/tidy/${s.serverId}/preview`,
      headers: authHeaders(s.cookie),
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    const p = tidyPreviewResponseSchema.parse(res.json());
    expect(p.images.map((i) => i.label)).toEqual(['nginx:1.25']);
    expect(p.volumes.map((v) => v.name)).toEqual(['old_data']);
    expect(p.containers.map((c) => c.name)).toEqual(['old']);
    expect(p.system).toEqual([
      { kind: 'apt-cache', label: 'Paket-Cache (APT)', bytes: 50_000_000 },
    ]);
    expect(p.totalBytes).toBe(150_000_000 + 2_000_000 + 50_000_000);
    expect(p.automatic).toHaveLength(2);
    // Only reading actions were sent.
    expect(new Set(s.rpcs.map((r) => r.action))).toEqual(
      new Set(['docker.images', 'docker.volumes', 'system.cleanupPreview']),
    );
  });

  it('removes exactly the selection after step-up', async () => {
    const s = await setup();
    const old = containerByName(s.t, 'old');
    const res = await withStepUp(s.t, () =>
      s.t.app.inject({
        method: 'POST',
        url: `/api/tidy/${s.serverId}`,
        headers: authHeaders(s.cookie),
        payload: {
          images: [IMG_FREE],
          volumes: ['old_data'],
          containers: [old?.id],
          system: ['apt-cache'],
        },
      }),
    );
    expect(res.statusCode).toBe(200);
    const r = tidyRunResponseSchema.parse(res.json());
    expect(r.results.every((x) => x.outcome === 'done')).toBe(true);
    expect(r.freedBytes).toBe(150_000_000 + 2_000_000 + 50_000_000);
    const changes = s.rpcs.filter((x) =>
      ['image.remove', 'volume.remove', 'container.remove', 'system.cleanup'].includes(
        x.action as string,
      ),
    );
    // Containers first, then the fresh image and volume lists.
    expect(changes.map((x) => [x.action, x.params])).toEqual([
      ['container.remove', { id: old?.dockerId, removeVolumes: false }],
      ['image.remove', { id: IMG_FREE }],
      ['volume.remove', { name: 'old_data' }],
      ['system.cleanup', { items: ['apt-cache'] }],
    ]);
    const order = s.rpcs.map((x) => x.action);
    expect(order.indexOf('container.remove')).toBeLessThan(order.lastIndexOf('docker.images'));
    expect(order.indexOf('container.remove')).toBeLessThan(order.lastIndexOf('docker.volumes'));
    await until(() => containerByName(s.t, 'old') === undefined);
  });
});

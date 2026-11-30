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
import { DEVICES_SETTING, NewDeviceService, deviceId } from '../src/comfort/devices.js';
import { buildProblems } from '../src/comfort/problems.js';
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

  it('a failed backup links to the game', () => {
    const r = buildProblems({
      ...base,
      backupFailures: [{ gameId: 'mc-aaaaaaaa', gameName: 'minecraft', serverId: null, at: T0 }],
    });
    expect(r.problems[0]).toMatchObject({ kind: 'backup_failed', href: '/games/mc-aaaaaaaa' });
  });
});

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
    const svc = new NewDeviceService({
      db: db.db,
      now: () => now,
      fritz: () => Promise.resolve([...box]),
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
    };
  }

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
    // The settings hold ids, never a MAC.
    expect(JSON.stringify(readSetting(s.db.db, DEVICES_SETTING))).not.toMatch(/AA:BB/i);
  });

  it('"Ignorieren" hides a device for good; unknown ids are 404', async () => {
    const s = setup();
    await s.svc.list();
    s.tick();
    s.box.push(dev('drucker', 'AA:BB:CC:DD:EE:03'));
    const id = deviceId('fritzbox', 'AA:BB:CC:DD:EE:03');
    expect((await s.svc.list()).devices.map((d) => d.id)).toEqual([id]);
    expect((await s.svc.dismiss(id)).devices).toEqual([]);
    expect((await s.svc.list()).devices).toEqual([]);
    // Baseline devices and unknown ids cannot be dismissed (nothing to hide).
    await expect(s.svc.dismiss(deviceId('fritzbox', 'AA:BB:CC:DD:EE:01'))).rejects.toBeInstanceOf(
      HttpError,
    );
    await expect(s.svc.dismiss('0'.repeat(16))).rejects.toBeInstanceOf(HttpError);
  });

  it('Home Assistant devices start their own baseline and are not enrollable', async () => {
    const s = setup();
    await s.svc.list();
    s.ha(true);
    expect((await s.svc.list()).devices).toEqual([]);
    expect((await s.svc.list()).sources).toEqual(['fritzbox', 'homeassistant']);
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
    expect(changes.map((x) => [x.action, x.params])).toEqual([
      ['image.remove', { id: IMG_FREE }],
      ['volume.remove', { name: 'old_data' }],
      ['container.remove', { id: old?.dockerId, removeVolumes: false }],
      ['system.cleanup', { items: ['apt-cache'] }],
    ]);
    await until(() => containerByName(s.t, 'old') === undefined);
  });
});

import { describe, expect, it } from 'vitest';
import {
  BACKUP_TARGET_DEFAULTS,
  mapResponseSchema,
  type CheckSummary,
  type ContainerSummary,
  type GameSummary,
  type Ingress,
  type ServerSummary,
} from '@hz/shared';
import { buildMap, limit, noAddr, type MapInput } from '../src/map/build.js';

const T = Date.UTC(2026, 10, 29, 12, 0, 0);

function server(id: string, name: string, over: Partial<ServerSummary> = {}): ServerSummary {
  return {
    id,
    name,
    location: 'Zuhause',
    arch: 'x64',
    os: 'Ubuntu',
    tailscaleIp: '100.64.0.9',
    publicIp: null,
    status: 'ok',
    reasons: [],
    connected: true,
    lastSeen: new Date(T).toISOString(),
    agentVersion: '1.0.0',
    cpu: 10,
    ramPct: 20,
    diskPct: 30,
    temp: null,
    uptimeS: 100,
    allowTerminal: false,
    network: 'home',
    containersRunning: 2,
    containersTotal: 3,
    ...over,
  };
}

function container(
  id: string,
  serverId: string,
  name: string,
  over: Partial<ContainerSummary> = {},
): ContainerSummary {
  return {
    id,
    serverId,
    serverName: 'x',
    dockerId: 'a'.repeat(12),
    name,
    image: `${name}:latest`,
    composeProject: null,
    composeService: null,
    composeManaged: false,
    state: 'running',
    health: 'none',
    status: 'ok',
    statusText: 'Up 1 hour',
    exitCode: null,
    startedAt: null,
    ports: [],
    cpu: null,
    memBytes: null,
    restartCount: null,
    updatedAt: new Date(T).toISOString(),
    game: null,
    priority: 'normal',
    allowStop: true,
    protected: false,
    gameId: null,
    throttled: null,
    autoStopped: false,
    ...over,
  };
}

function input(over: Partial<MapInput> = {}): MapInput {
  return {
    now: T,
    servers: [
      server('srvhome0001', 'heimserver'),
      server('srvcloud001', 'oracle-a1', { network: 'cloud', connected: false, status: 'crit' }),
    ],
    containers: [
      container('cont000001', 'srvhome0001', 'nextcloud-db', { composeProject: 'nextcloud' }),
      container('cont000002', 'srvhome0001', 'nextcloud-app', {
        composeProject: 'nextcloud',
        status: 'crit',
        state: 'exited',
      }),
      container('cont000003', 'srvhome0001', 'pihole'),
      container('cont000004', 'srvhome0001', 'mc-paper', { game: 'minecraft' }),
    ],
    gamesOn: true,
    games: [
      {
        id: 'game000001',
        name: 'minecraft',
        serverId: 'srvhome0001',
        game: 'Minecraft',
        status: 'ok',
        statusText: 'Läuft',
        players: { online: 2, max: 10, names: [] },
      } as unknown as GameSummary,
    ],
    ingresses: [
      {
        serverId: 'srvcloud001',
        serverName: 'oracle-a1',
        enabled: true,
        publicIp: '203.0.113.5',
        portFrom: 25565,
        portTo: 25600,
        capable: true,
        connected: false,
        games: [{ id: 'game000001', name: 'minecraft' }],
        firewallHint: 'x',
      } satisfies Ingress,
    ],
    storage: [],
    backupTarget: {
      settings: { ...BACKUP_TARGET_DEFAULTS, enabled: true, serverIds: ['srvhome0001'] },
      running: false,
      nextRunAt: null,
      servers: [
        {
          serverId: 'srvhome0001',
          name: 'heimserver',
          online: true,
          status: null,
          statusAt: null,
          lastRun: { at: T, ok: false, copied: 0, bytes: 0, error: 'failed' },
        },
      ],
      db: { lastRun: null },
    },
    integrations: [{ id: 'fritzbox', label: 'FRITZ!Box', status: 'error' }],
    ha: 'connected',
    checks: [
      {
        id: 'chk0000001',
        def: { name: 'example.at', kind: 'http', url: 'https://example.at/' },
        status: 'crit',
        reason: 'Keine Antwort von 192.0.2.44:443',
        lastMs: 120.4,
        uptime24h: 99.5,
      } as unknown as CheckSummary,
    ],
    ...over,
  };
}

describe('buildMap', () => {
  it('is deterministic and passes the strict schema', () => {
    const a = buildMap(input());
    const b = buildMap({ ...input(), servers: [...input().servers].reverse() });
    expect(mapResponseSchema.parse(a)).toEqual(a);
    expect(b.nodes.map((n) => n.id)).toEqual(a.nodes.map((n) => n.id));
    expect(b.edges).toEqual(a.edges);
  });

  it('groups containers under stacks and servers, games replace their container', () => {
    const m = buildMap(input());
    const byId = new Map(m.nodes.map((n) => [n.id, n]));
    const stack = m.nodes.find((n) => n.kind === 'stack');
    expect(stack).toMatchObject({
      label: 'nextcloud',
      parent: 'server:srvhome0001',
      status: 'crit',
      sub: '1 von 2 Containern läuft',
    });
    expect(byId.get('container:cont000001')?.parent).toBe(stack?.id);
    expect(byId.get('container:cont000003')?.parent).toBe('server:srvhome0001');
    expect(byId.has('container:cont000004')).toBe(false);
    expect(byId.get('game:game000001')).toMatchObject({
      parent: 'server:srvhome0001',
      sub: 'Minecraft · 2/10 Spieler',
      href: '/games/game000001',
    });
    expect(byId.get('server:srvcloud001')?.kind).toBe('cloud');
  });

  it('draws tailscale, relay, backup, integration and check edges with their state', () => {
    const m = buildMap(input());
    const e = (kind: string, from: string, to: string) =>
      m.edges.find((x) => x.kind === kind && x.from === from && x.to === to);
    expect(e('tailscale', 'server:srvhome0001', 'core:zentrale')?.up).toBe(true);
    expect(e('tailscale', 'server:srvcloud001', 'core:zentrale')).toMatchObject({
      up: false,
      label: 'Tailscale · getrennt',
    });
    expect(e('relay', 'ingress:srvcloud001', 'game:game000001')?.up).toBe(false);
    expect(e('backup', 'server:srvhome0001', 'backup:nas')?.up).toBe(false);
    expect(e('integration', 'core:zentrale', 'integration:fritzbox')?.up).toBe(false);
    expect(e('integration', 'core:zentrale', 'homeassistant:ha')?.up).toBe(true);
    expect(e('check', 'core:zentrale', 'check:chk0000001')?.up).toBe(false);
    const backup = m.nodes.find((n) => n.id === 'backup:nas');
    expect(backup).toMatchObject({ status: 'warn', statusText: '1 Kopie fehlgeschlagen' });
  });

  it('never lets addresses through, not even inside status texts', () => {
    const json = JSON.stringify(buildMap(input()));
    expect(json).not.toContain('100.64.0.9');
    expect(json).not.toContain('203.0.113.5');
    expect(json).not.toContain('192.0.2.44');
    expect(json).not.toContain('https://example.at/');
  });

  it('strips URLs and addresses from names, images and sub lines', () => {
    const m = buildMap(
      input({
        containers: [
          container('cont000009', 'srvhome0001', 'registry', { image: '100.64.0.7:5000/x' }),
        ],
        checks: [
          {
            ...(input().checks[0] as CheckSummary),
            def: { name: 'https://intern.example.lan/admin', kind: 'http', url: 'https://x/' },
          } as CheckSummary,
        ],
      }),
    );
    const json = JSON.stringify(m);
    expect(json).not.toContain('100.64.0.7');
    expect(json).not.toContain('intern.example.lan');
    expect(m.nodes.find((n) => n.id === 'container:cont000009')?.sub).toBe('…/x');
  });

  it('noAddr: IPv6 with :: and full form, but no clock times', () => {
    expect(noAddr('an ::1 und [fe80::1]:8080')).toBe('an … und …');
    expect(noAddr('2001:db8:0:0:0:0:0:1 weg')).toBe('… weg');
    expect(noAddr('seit 23:04:10')).toBe('seit 23:04:10');
    expect(noAddr('http://192.0.2.1:80/a b')).toBe('… b');
  });

  it('collapses containers instead of failing above the schema limits', () => {
    const many = Array.from({ length: 6000 }, (_, i) =>
      container(`cnt${String(i).padStart(7, '0')}`, 'srvhome0001', `c${i}`, {
        composeProject: `p${i % 50}`,
      }),
    );
    const m = buildMap(input({ containers: many }));
    expect(() => mapResponseSchema.parse(m)).not.toThrow();
    expect(m.nodes.some((n) => n.kind === 'container')).toBe(false);
    expect(m.nodes.filter((n) => n.kind === 'stack')).toHaveLength(50);
    expect(limit(m.nodes, m.edges).nodes).toHaveLength(m.nodes.length);
  });

  it('leaves out switched-off modules', () => {
    const m = buildMap(
      input({ gamesOn: false, games: [], ingresses: [], backupTarget: null, ha: null }),
    );
    expect(
      m.nodes.some((n) => ['game', 'ingress', 'backup', 'homeassistant'].includes(n.kind)),
    ).toBe(false);
    // Without module games the game container is an ordinary container.
    expect(m.nodes.some((n) => n.id === 'container:cont000004')).toBe(true);
  });
});

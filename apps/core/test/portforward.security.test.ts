import { afterEach, describe, expect, it } from 'vitest';
import {
  isPrivateLanIpv4,
  portForwardDenied,
  PORTFORWARD_DENY,
  PORTFORWARD_MIN_PORT,
  portForwardServerRequestSchema,
} from '@hz/shared';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { auditLog } from '../src/db/schema.js';
import { readSetting, writeSetting } from '../src/db/settings.js';
import {
  PortArgumentError,
  portSoapEnvelope,
  type PortAction,
} from '../src/integrations/fritz-portmap.js';
import { PORTFORWARD_SETTING } from '../src/portforward/service.js';
import type { WsClient } from './agent-helpers.js';
import { gameRequest, readyGame } from './games-helpers.js';
import { HOST } from './helpers.js';
import { SENTINEL } from './integrations-helpers.js';
import { approvedGame, LAN_IP, withPortForward, type PortSetup } from './portforward-helpers.js';
import { createShare, friend } from './share-helpers.js';

const clients: WsClient[] = [];
let p: PortSetup | undefined;
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.close();
  await p?.s.t.app.close();
  await p?.box.stop();
  p = undefined;
});

const ROUTES = [
  ['GET', '/api/portforward'],
  ['PUT', '/api/portforward/settings'],
  ['PUT', '/api/portforward/servers/:id'],
  ['PUT', '/api/portforward/games/:id'],
  ['DELETE', '/api/portforward/mappings/:proto/:port'],
  ['POST', '/api/portforward/check'],
] as const;

describe('deny list', () => {
  it('never forwards a port of the hub, the agent, Tailscale or below 1024', () => {
    for (const d of PORTFORWARD_DENY) {
      for (const proto of ['tcp', 'udp'] as const) {
        if (d.proto === 'both' || d.proto === proto) {
          expect(portForwardDenied(d.port, proto), `${d.port}/${proto}`).not.toBeNull();
        }
      }
    }
    for (const port of [0, 1, 22, 53, 80, 443, 1023]) {
      expect(portForwardDenied(port, 'tcp')).toBe('Systemport');
    }
    expect(portForwardDenied(PORTFORWARD_MIN_PORT, 'tcp')).toBeNull();
    expect(portForwardDenied(8080, 'tcp')).toBe('Core der Zentrale');
    expect(portForwardDenied(8090, 'udp')).toBe('Share-Gateway');
    expect(portForwardDenied(41641, 'udp')).toBe('Tailscale');
    expect(portForwardDenied(9000, 'tcp', [9000])).toBe('Core der Zentrale');
    expect(portForwardDenied(25565, 'tcp')).toBeNull();
    expect(portForwardDenied(65536, 'tcp')).not.toBeNull();
    expect(portForwardDenied(1.5 + 25565, 'tcp')).not.toBeNull();
  });

  it('a game on a denied port is refused and nothing reaches the box', async () => {
    p = await withPortForward(clients);
    const g = await readyGame(p.s, { ports: { game: 8080 } });
    await p.stepUp();
    const r = await gameRequest(p.s, 'PUT', `/api/portforward/games/${g.id}`, { enabled: true });
    expect(r.statusCode).toBe(409);
    expect(r.body).toContain('gesperrt');
    expect(p.box.added()).toEqual([]);
  });

  it('only private LAN IPv4 targets', () => {
    for (const ip of ['192.168.178.20', '10.0.0.5', '172.16.1.1', '172.31.255.254']) {
      expect(isPrivateLanIpv4(ip), ip).toBe(true);
    }
    for (const ip of [
      '8.8.8.8',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.32.0.1',
      '192.168.178.0',
      '192.168.178.255',
      '192.168.1.1 ',
      '0192.168.1.1',
      'fritz.box',
      '::1',
    ]) {
      expect(isPrivateLanIpv4(ip), ip).toBe(false);
      expect(portForwardServerRequestSchema.safeParse({ lanIp: ip }).success).toBe(false);
    }
  });

  it('SOAP arguments are checked and escaped before anything is sent', () => {
    const add = (o: Partial<Extract<PortAction, { action: 'AddPortMapping' }>>): PortAction => ({
      action: 'AddPortMapping',
      port: 25565,
      proto: 'tcp',
      client: LAN_IP,
      enabled: true,
      description: 'HZ survival',
      leaseS: 3600,
      ...o,
    });
    expect(portSoapEnvelope('ip', add({}))).toContain(
      '<NewExternalPort>25565</NewExternalPort><NewProtocol>TCP</NewProtocol>',
    );
    for (const bad of [
      add({ port: 0 }),
      add({ port: 70000 }),
      add({ client: '8.8.8.8' }),
      add({ client: `${LAN_IP}</NewInternalClient><x>` }),
      add({ description: 'a<b>' }),
      add({ leaseS: -1 }),
      add({ proto: 'icmp' as 'tcp' }),
      { action: 'GetGenericPortMappingEntry', index: -1 } as PortAction,
    ]) {
      expect(() => portSoapEnvelope('ip', bad)).toThrow(PortArgumentError);
    }
  });
});

describe('only game ports, only with step-up', () => {
  it('every route needs the admin session', async () => {
    p = await withPortForward(clients);
    const routes = p.s.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    for (const [method, url] of ROUTES) {
      expect(routes).toContain(`${method} ${url}`);
      expect(PUBLIC_API_ROUTES).not.toContain(url);
      const res = await p.s.t.app.inject({
        method,
        url: url.replace(':id', p.s.serverId).replace(':proto', 'tcp').replace(':port', '25565'),
        headers: { host: HOST, origin: `https://${HOST}` },
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('the first approval of a game needs step-up; so do switching on, LAN IP and check', async () => {
    p = await withPortForward(clients, { enabled: false, lanIp: false });
    const g = await readyGame(p.s);
    p.s.t.clock.advance(16 * 60_000);
    const on = await gameRequest(p.s, 'PUT', '/api/portforward/settings', { enabled: true });
    expect(on.statusCode).toBe(403);
    const ip = await gameRequest(p.s, 'PUT', `/api/portforward/servers/${p.s.serverId}`, {
      lanIp: LAN_IP,
    });
    expect(ip.statusCode).toBe(403);
    const chk = await gameRequest(p.s, 'POST', '/api/portforward/check', {});
    expect(chk.statusCode).toBe(403);
    await p.stepUp();
    await gameRequest(p.s, 'PUT', '/api/portforward/settings', { enabled: true });
    await gameRequest(p.s, 'PUT', `/api/portforward/servers/${p.s.serverId}`, { lanIp: LAN_IP });
    p.s.t.clock.advance(16 * 60_000);
    const first = await gameRequest(p.s, 'PUT', `/api/portforward/games/${g.id}`, {
      enabled: true,
    });
    expect(first.statusCode).toBe(403);
    expect(first.json()).toMatchObject({ error: 'step_up_required' });
    await p.settle();
    expect(p.box.added()).toEqual([]);
    await p.stepUp();
    const ok = await gameRequest(p.s, 'PUT', `/api/portforward/games/${g.id}`, { enabled: true });
    expect(ok.statusCode).toBe(200);
    expect(p.box.table).toHaveLength(1);
    const audit = p.s.t.app.hzCore.db.db.select().from(auditLog).all();
    expect(audit.find((a) => a.action === 'portforward.approved')?.actor).toBe('admin');
  });

  it('changed ports need a new approval; a tampered approval opens nothing extra', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const db = p.s.t.app.hzCore.db.db;
    const st = readSetting(db, PORTFORWARD_SETTING) as {
      games: Record<string, { approval: { ports: string[] } }>;
    };
    // Somebody writes extra ports (SSH, the core) into the stored approval.
    st.games[id]?.approval.ports.push('tcp:22', 'tcp:8080');
    writeSetting(db, PORTFORWARD_SETTING, st, p.s.t.clock.t);
    p.s.t.app.hzCore.features.portforward.service.tick();
    await p.settle();
    expect(p.box.table).toEqual([]);
    const v = await p.view();
    expect(v.games[0]?.state).toBe('needs_approval');
    for (const c of p.box.added()) {
      expect(['22', '8080', '8090', '41641']).not.toContain(c.args.NewExternalPort);
    }
  });

  it('only the public game ports are forwarded, never RCON', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const v = await p.view();
    const game = v.games.find((g) => g.gameId === id);
    const allowed = new Set(game?.ports.map((x) => `${x.proto.toUpperCase()}:${x.port}`));
    expect(p.box.added().length).toBeGreaterThan(0);
    for (const c of p.box.added()) {
      expect(allowed.has(`${c.args.NewProtocol}:${c.args.NewExternalPort}`)).toBe(true);
      expect(c.args.NewInternalClient).toBe(LAN_IP);
    }
    const row = p.s.t.app.hzCore.games.row(id);
    expect(p.box.added().map((c) => Number(c.args.NewExternalPort))).not.toContain(row?.rconPort);
  });

  it('a server outside the home network is never a target', async () => {
    p = await withPortForward(clients);
    const g = await readyGame(p.s);
    const { servers } = await import('../src/db/schema.js');
    const { eq } = await import('drizzle-orm');
    p.s.t.app.hzCore.db.db
      .update(servers)
      .set({ network: 'vps' })
      .where(eq(servers.id, p.s.serverId))
      .run();
    await p.stepUp();
    const r = await gameRequest(p.s, 'PUT', `/api/portforward/games/${g.id}`, { enabled: true });
    expect(r.statusCode).toBe(409);
    expect(p.box.added()).toEqual([]);
  });
});

describe('friends never open anything', () => {
  it('a friend starting an unapproved game opens no port and cannot reach the routes', async () => {
    p = await withPortForward(clients);
    const g = await readyGame(p.s);
    expect((await gameRequest(p.s, 'POST', `/api/games/${g.id}/stop`)).statusCode).toBe(200);
    const link = await createShare(p.s, g.id, { perms: ['power'] });
    const start = await friend(p.s, 'POST', 'action', {
      token: link.token,
      payload: { action: 'start' },
    });
    expect(start.statusCode).toBe(200);
    await p.settle();
    expect(p.box.added()).toEqual([]);
    expect(p.box.table).toEqual([]);
    // The link token is no session for /api/portforward.
    for (const auth of [`Bearer ${link.token}`, undefined]) {
      const r = await p.s.t.app.inject({
        method: 'PUT',
        url: `/api/portforward/games/${g.id}`,
        headers: {
          host: HOST,
          origin: `https://${HOST}`,
          ...(auth ? { authorization: auth } : {}),
          cookie: `hz_share=${link.token}`,
        },
        payload: { enabled: true },
      });
      expect(r.statusCode).toBe(401);
    }
    const st = readSetting(p.s.t.app.hzCore.db.db, PORTFORWARD_SETTING) as {
      games: Record<string, unknown>;
    };
    expect(st.games[g.id]).toBeUndefined();
  });
});

describe('credentials', () => {
  it('the FRITZ!Box password never shows up in responses, settings, audit or logs', async () => {
    p = await withPortForward(clients, { captureLogs: true });
    const id = await approvedGame(p);
    p.box.refuseAdd = 606;
    await gameRequest(p.s, 'POST', `/api/games/${id}/restart`);
    await p.stepUp();
    const bodies = [
      (await gameRequest(p.s, 'GET', '/api/portforward')).body,
      (await gameRequest(p.s, 'POST', '/api/portforward/check', {})).body,
      (await gameRequest(p.s, 'DELETE', '/api/portforward/mappings/udp/1')).body,
    ];
    await p.box.stop();
    p.s.t.app.hzCore.features.portforward.service.tick();
    await p.settle();
    bodies.push((await gameRequest(p.s, 'GET', '/api/portforward')).body);
    const db = p.s.t.app.hzCore.db.db;
    const all = [
      ...bodies,
      JSON.stringify(readSetting(db, PORTFORWARD_SETTING)),
      JSON.stringify(db.select().from(auditLog).all()),
      ...p.s.t.logs,
    ].join('\n');
    expect(all).not.toContain(SENTINEL);
    expect(all).not.toContain('f00dcafe');
  });
});

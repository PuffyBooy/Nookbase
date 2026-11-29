import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { PORTFORWARD_RENEW_S } from '@hz/shared';
import { gameServers, servers } from '../src/db/schema.js';
import { readSetting } from '../src/db/settings.js';
import { PORTFORWARD_SETTING } from '../src/portforward/service.js';
import type { WsClient } from './agent-helpers.js';
import { gameRequest, tick } from './games-helpers.js';
import { approvedGame, LAN_IP, withPortForward, type PortSetup } from './portforward-helpers.js';

const clients: WsClient[] = [];
let p: PortSetup | undefined;
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.close();
  await p?.s.t.app.close();
  await p?.box.stop();
  p = undefined;
});

const gamePort = async (x: PortSetup, id: string): Promise<number> => {
  const v = await x.view();
  const g = v.games.find((y) => y.gameId === id);
  const port = g?.ports[0]?.port;
  if (port === undefined) throw new Error('no port');
  return port;
};

describe('M32 Automatische Portfreigabe', () => {
  it('opens on start to the LAN IP of the host and closes on stop', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const port = await gamePort(p, id);
    expect(p.box.table).toEqual([
      expect.objectContaining({
        proto: 'TCP',
        port,
        internalPort: port,
        client: LAN_IP,
        enabled: true,
        description: 'HZ survival',
        lease: 3600,
      }),
    ]);
    let v = await p.view();
    expect(v.games[0]).toMatchObject({ state: 'open', enabled: true, approved: true });
    expect(v.mappings).toEqual([
      expect.objectContaining({ owner: 'zentrale', gameId: id, externalPort: port }),
    ]);

    const stop = await gameRequest(p.s, 'POST', `/api/games/${id}/stop`);
    expect(stop.statusCode).toBe(200);
    await p.settle();
    expect(p.box.table).toEqual([]);
    v = await p.view();
    expect(v.games[0]?.state).toBe('closed');

    const start = await gameRequest(p.s, 'POST', `/api/games/${id}/start`);
    expect(start.statusCode).toBe(200);
    await p.settle();
    expect(p.box.table.map((m) => m.port)).toEqual([port]);
  });

  it('stays open while the game sleeps (the first login wakes it)', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    p.s.t.app.hzCore.db.db
      .update(gameServers)
      .set({ phase: 'stopped', sleeping: true })
      .where(eq(gameServers.id, id))
      .run();
    p.s.t.app.hzCore.games.touch(id);
    p.s.t.app.hzCore.features.portforward.service.tick();
    await p.settle();
    expect(p.box.table).toHaveLength(1);
  });

  it('closes on delete and drops the approval', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    expect(p.box.table).toHaveLength(1);
    await p.stepUp();
    const del = await gameRequest(p.s, 'DELETE', `/api/games/${id}`, { confirmName: 'survival' });
    expect(del.statusCode).toBeLessThan(300);
    await p.settle();
    await p.s.t.app.hzCore.features.portforward.service.idle();
    expect(p.box.table).toEqual([]);
    p.s.t.app.hzCore.features.portforward.service.tick();
    await p.settle();
    const stored = readSetting(p.s.t.app.hzCore.db.db, PORTFORWARD_SETTING) as {
      games: Record<string, unknown>;
      mappings: unknown[];
    };
    expect(stored.games[id]).toBeUndefined();
    expect(stored.mappings).toEqual([]);
  });

  it('a move to another server closes the old mapping and needs a new approval', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const db = p.s.t.app.hzCore.db.db;
    const now = p.s.t.clock.t;
    db.insert(servers)
      .values({ id: 'second-server-1', name: 'nas', createdAt: now, network: 'home' })
      .run();
    db.update(gameServers).set({ serverId: 'second-server-1' }).where(eq(gameServers.id, id)).run();
    p.s.t.app.hzCore.games.touch(id);
    await p.settle();
    expect(p.box.table).toEqual([]);
    const v = await p.view();
    expect(v.games[0]).toMatchObject({ approved: false });
    expect(['not_eligible', 'needs_approval']).toContain(v.games[0]?.state);
  });

  it('core start removes mappings it left behind and keeps foreign ones', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const port = await gamePort(p, id);
    // A foreign mapping somebody made in the box.
    p.box.table.push({
      proto: 'UDP',
      port: 30000,
      internalPort: 30000,
      client: '192.168.178.50',
      enabled: true,
      description: 'Konsole',
      lease: 0,
    });
    // The game stops while the hub is "down": mark it stopped without a reconcile.
    p.s.t.app.hzCore.db.db
      .update(gameServers)
      .set({ phase: 'stopped' })
      .where(eq(gameServers.id, id))
      .run();
    expect(p.box.table.map((m) => m.port)).toContain(port);
    // What the core does on start.
    p.s.t.app.hzCore.features.portforward.service.start();
    await p.settle();
    expect(p.box.table.map((m) => m.port)).toEqual([30000]);
    const v = await p.view();
    expect(v.mappings).toEqual([
      expect.objectContaining({ owner: 'unknown', externalPort: 30000, gameId: null }),
    ]);
  });

  it('never overwrites a foreign mapping on the same port', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const port = await gamePort(p, id);
    await gameRequest(p.s, 'POST', `/api/games/${id}/stop`);
    await p.settle();
    p.box.table.push({
      proto: 'TCP',
      port,
      internalPort: port,
      client: '192.168.178.99',
      enabled: true,
      description: 'Fremd',
      lease: 0,
    });
    await gameRequest(p.s, 'POST', `/api/games/${id}/start`);
    await p.settle();
    expect(p.box.table).toEqual([expect.objectContaining({ client: '192.168.178.99' })]);
    expect(p.box.added()).toHaveLength(1);
    const v = await p.view();
    expect(v.games[0]?.state).toBe('conflict');
    expect(p.s.t.app.hzCore.alerts.active(`portforward:${id}`)?.level).toBe('warn');
  });

  it('renews the lease and falls back to permanent leases (725)', async () => {
    p = await withPortForward(clients);
    p.box.permanentOnly = true;
    await approvedGame(p);
    expect(p.box.table[0]?.lease).toBe(0);
    p.box.permanentOnly = false;
    const before = p.box.added().length;
    await tick(p.s, PORTFORWARD_RENEW_S * 1000 + 61_000);
    await p.settle();
    // Permanent: no renewal needed.
    expect(p.box.added().length).toBe(before);
  });

  it('renews a lease after 20 minutes', async () => {
    p = await withPortForward(clients);
    await approvedGame(p);
    const before = p.box.added().length;
    await tick(p.s, 61_000);
    await p.settle();
    expect(p.box.added().length).toBe(before);
    p.s.t.clock.advance(PORTFORWARD_RENEW_S * 1000);
    await tick(p.s, 61_000);
    await p.settle();
    expect(p.box.added().length).toBe(before + 1);
    expect(p.box.table).toHaveLength(1);
  });

  it('works with WANPPPConnection (DSL)', async () => {
    p = await withPortForward(clients);
    p.box.wan = 'ppp';
    // New configuration detection: switch the module off and on.
    await p.stepUp();
    await gameRequest(p.s, 'PUT', '/api/settings/modules', { fritzbox: false });
    await gameRequest(p.s, 'PUT', '/api/settings/modules', { fritzbox: true });
    await approvedGame(p);
    expect(p.box.table).toHaveLength(1);
    expect(p.box.added()[0]?.url).toBe('/upnp/control/wanpppconn1');
  });

  it('closing a mapping switches the game off; a foreign one is read only', async () => {
    p = await withPortForward(clients);
    const id = await approvedGame(p);
    const port = await gamePort(p, id);
    p.box.table.push({
      proto: 'UDP',
      port: 30000,
      internalPort: 30000,
      client: '192.168.178.50',
      enabled: true,
      description: 'Konsole',
      lease: 0,
    });
    const foreign = await gameRequest(p.s, 'DELETE', '/api/portforward/mappings/udp/30000');
    expect(foreign.statusCode).toBe(409);
    const res = await gameRequest(p.s, 'DELETE', `/api/portforward/mappings/tcp/${port}`);
    expect(res.statusCode).toBe(200);
    expect(p.box.table.map((m) => m.port)).toEqual([30000]);
    const v = await p.view();
    expect(v.games[0]).toMatchObject({ enabled: false, state: 'off', approved: true });
    // Switching it on again needs no new step-up (same server, same ports).
    p.s.t.clock.advance(16 * 60_000);
    const again = await gameRequest(p.s, 'PUT', `/api/portforward/games/${id}`, { enabled: true });
    expect(again.statusCode).toBe(200);
    expect(p.box.table.map((m) => m.port).sort()).toEqual([30000, port].sort());
  });

  it('switching the feature off closes every mapping of the hub', async () => {
    p = await withPortForward(clients);
    await approvedGame(p);
    expect(p.box.table).toHaveLength(1);
    const off = await gameRequest(p.s, 'PUT', '/api/portforward/settings', { enabled: false });
    expect(off.statusCode).toBe(200);
    expect(p.box.table).toEqual([]);
  });

  it('suggests the LAN IP from the FRITZ!Box device list', async () => {
    p = await withPortForward(clients, { lanIp: false });
    const v = await p.view();
    expect(v.servers[0]).toMatchObject({
      name: 'heimserver',
      home: true,
      lanIp: null,
      suggestion: LAN_IP,
    });
  });

  it('check: works, and shows the hint when the box refuses (606)', async () => {
    p = await withPortForward(clients);
    await (await import('./games-helpers.js')).readyGame(p.s);
    await p.stepUp();
    let r = await gameRequest(p.s, 'POST', '/api/portforward/check', {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ readable: true, servers: [{ result: 'ok' }] });
    // The test mapping was disabled and is gone again.
    expect(p.box.added()[0]?.args.NewEnabled).toBe('0');
    expect(p.box.table).toEqual([]);
    p.box.refuseAdd = 606;
    r = await gameRequest(p.s, 'POST', '/api/portforward/check', {});
    expect(r.json()).toMatchObject({
      servers: [
        { result: 'refused', text: expect.stringContaining('Selbstständige Portfreigaben') },
      ],
    });
    expect((await p.view()).check?.servers[0]?.result).toBe('refused');
  });
});

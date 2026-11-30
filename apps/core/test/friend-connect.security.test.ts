import { afterEach, describe, expect, it } from 'vitest';
import {
  adminFriendCreateRequestResponseSchema,
  friendCreateInfoSchema,
  friendCreateResponseSchema,
  friendOverviewResponseSchema,
  friendPortalSchema,
  shareStatusResponseSchema,
  type FriendCreateQuotaInput,
} from '@hz/shared';
import { eq } from 'drizzle-orm';
import { auditLog } from '../src/db/schema.js';
import { friendAddressOk } from '../src/share/friend-create.js';
import type { WsClient } from './agent-helpers.js';
import { stepUp } from './agent-helpers.js';
import { gameRequest, readyGame, tick, withGames, type GameSetup } from './games-helpers.js';
import { HOST, type TestApp } from './helpers.js';
import { LAN_IP, withPortForward, type PortSetup } from './portforward-helpers.js';
import { addIngress, INGRESS_PUBLIC_IP, putIngress, relayIdle } from './relay-helpers.js';
import { friend, nextIp } from './share-helpers.js';

/*
 * M26c: how players reach a friend's server (relay through an M15 ingress with ports
 * from its range, or a public address), the `own` flag and the quota in the portal.
 */

let t: TestApp | undefined;
let pf: PortSetup | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
  await pf?.box.stop();
  pf = undefined;
});

async function setup(): Promise<GameSetup> {
  const s = await withGames(clients);
  t = s.t;
  return s;
}

const PIN = '4711';
const MC = { templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 4 };

function quota(s: GameSetup, q: Partial<FriendCreateQuotaInput> = {}): FriendCreateQuotaInput {
  return {
    maxServers: 1,
    maxRamGb: 4,
    templateIds: ['minecraft-java'],
    serverIds: [s.serverId],
    approval: 'confirm',
    ...q,
  };
}

async function postFriend(s: GameSetup, body: Record<string, unknown>) {
  await stepUp(s.t, s.secret, s.cookie);
  return gameRequest(s, 'POST', '/api/friends', {
    name: 'Max',
    expires: '30d',
    pin: PIN,
    grants: [],
    ...body,
  });
}

async function creator(s: GameSetup, body: Record<string, unknown>) {
  const res = await postFriend(s, body);
  if (res.statusCode !== 201) throw new Error(`create friend ${res.statusCode} ${res.body}`);
  const p = friendCreateResponseSchema.parse(res.json());
  return { id: p.friend.id, token: p.urls.tailnet.split('/s/')[1] ?? '' };
}

/** Friend asks, admin approves; returns the game id. */
async function createOwn(s: GameSetup, f: { token: string }): Promise<string> {
  const r = await friend(s, 'POST', 'friend/create', { token: f.token, pin: PIN, payload: MC });
  const reqId = friendCreateInfoSchema.parse(r.json()).requests[0]?.id ?? '';
  await stepUp(s.t, s.secret, s.cookie);
  const res = await gameRequest(s, 'POST', `/api/friends/create-requests/${reqId}/approve`);
  const view = adminFriendCreateRequestResponseSchema.parse(res.json()).request;
  expect(view.state, res.body).toBe('approved');
  await s.t.app.hzCore.games.idle();
  return view.gameId ?? '';
}

function gameStatus(s: GameSetup, token: string, key: string) {
  return s.t.app.inject({
    method: 'GET',
    url: '/s/api/status',
    headers: {
      host: HOST,
      'x-forwarded-for': nextIp(),
      authorization: `Share ${token}`,
      'x-share-pin': PIN,
      'x-share-game': key,
    },
  });
}

describe('connect settings', () => {
  it('address check: no tailnet or home address', () => {
    for (const ok of ['', 'mc.example.org', '93.184.216.34', 'spiel.duckdns.org']) {
      expect(friendAddressOk(ok), ok).toBe(true);
    }
    for (const bad of [
      '100.64.1.2',
      '100.127.255.1',
      'heim.tail1234.ts.net',
      'HEIM.TAIL1234.TS.NET',
      '192.168.1.20',
      '10.0.0.5',
      '172.20.1.1',
      '127.0.0.1',
      // Documentation and benchmark ranges.
      '192.0.2.5',
      '198.51.100.7',
      '203.0.113.9',
      '198.18.0.1',
      '198.19.255.1',
      '192.0.0.8',
      'localhost',
      'nas.local',
      'server',
      'mc.example.org:25565',
      'http://mc.example.org',
    ]) {
      expect(friendAddressOk(bad), bad).toBe(false);
    }
  });

  it('tailnet address, unknown ingress, port forward without module: 400', async () => {
    const s = await setup();
    const ing = await addIngress(s, clients);
    for (const connect of [
      { address: '100.64.1.2' },
      { address: 'heim.tail1234.ts.net' },
      { address: '192.168.1.20' },
      // Not an ingress (yet), an unknown server.
      { ingressServerId: ing.serverId },
      { ingressServerId: s.serverId },
      { ingressServerId: 'abcdefgh1234' },
      // Module fritzbox is off.
      { portForward: true },
      { address: 'mc.example.org', unknown: 1 },
    ]) {
      const res = await postFriend(s, { create: quota(s, { connect }) });
      expect(res.statusCode, JSON.stringify(connect)).toBe(400);
    }
    // Same on PUT.
    const f = await creator(s, { create: quota(s) });
    await stepUp(s.t, s.secret, s.cookie);
    const put = await gameRequest(s, 'PUT', `/api/friends/${f.id}`, {
      autoWhitelist: false,
      grants: [],
      create: quota(s, { connect: { address: '100.100.1.1' } }),
    });
    expect(put.statusCode).toBe(400);
    // Switched on as ingress: accepted, but not together with a router port forward.
    expect((await putIngress(s, ing.serverId)).statusCode).toBe(200);
    const withPf = await postFriend(s, {
      create: quota(s, { connect: { ingressServerId: ing.serverId, portForward: true } }),
    });
    expect(withPf.statusCode).toBe(400);
    const ok = await postFriend(s, {
      create: quota(s, { connect: { ingressServerId: ing.serverId } }),
    });
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it('ingress: ports from its range, relay set, the friend sees the ingress address', async () => {
    const s = await setup();
    const ing = await addIngress(s, clients);
    await stepUp(s.t, s.secret, s.cookie);
    expect((await putIngress(s, ing.serverId, { portFrom: 25570, portTo: 25600 })).statusCode).toBe(
      200,
    );
    const f = await creator(s, {
      create: quota(s, { connect: { ingressServerId: ing.serverId } }),
    });
    const gameId = await createOwn(s, f);
    await relayIdle(s);
    const core = s.t.app.hzCore;
    const pub = core.games.publicPortsOf(core.games.row(gameId) ?? ({} as never));
    expect(pub.length).toBeGreaterThan(0);
    for (const p of pub) {
      expect(p.port).toBeGreaterThanOrEqual(25570);
      expect(p.port + p.count - 1).toBeLessThanOrEqual(25600);
    }
    expect(core.relay.relayOf(gameId)?.ingressServerId).toBe(ing.serverId);
    expect(ing.sets.length).toBeGreaterThan(0);
    await tick(s, 5_000);
    const key = core.friends.get(f.id)?.grants[0]?.key ?? '';
    const st = await gameStatus(s, f.token, key);
    expect(st.statusCode).toBe(200);
    const address = shareStatusResponseSchema.parse(st.json()).game.address;
    expect(address).toBe(`${INGRESS_PUBLIC_IP}:${String(pub[0]?.port)}`);
    expect(st.body).not.toContain('edge');
    expect(st.body).not.toContain(ing.serverId);
  });

  it('full ingress range: the request fails with a plain reason', async () => {
    const s = await setup();
    const ing = await addIngress(s, clients);
    await stepUp(s.t, s.secret, s.cookie);
    // A range of one port that the admin's game already uses on the host.
    expect((await putIngress(s, ing.serverId, { portFrom: 25565, portTo: 25565 })).statusCode).toBe(
      200,
    );
    await readyGame(s, { name: 'survival' });
    const f = await creator(s, {
      create: quota(s, { connect: { ingressServerId: ing.serverId } }),
    });
    const r = await friend(s, 'POST', 'friend/create', { token: f.token, pin: PIN, payload: MC });
    const reqId = friendCreateInfoSchema.parse(r.json()).requests[0]?.id ?? '';
    await stepUp(s.t, s.secret, s.cookie);
    const res = await gameRequest(s, 'POST', `/api/friends/create-requests/${reqId}/approve`);
    const view = adminFriendCreateRequestResponseSchema.parse(res.json()).request;
    expect(view.state).toBe('failed');
    expect(view.reason).toBe('Kein Platz frei, frag den Admin');
  });

  it('address: applied as external address, shown to the friend with the port', async () => {
    const s = await setup();
    const f = await creator(s, {
      create: quota(s, { connect: { address: 'mc.example.org' } }),
    });
    const gameId = await createOwn(s, f);
    const core = s.t.app.hzCore;
    expect(core.games.row(gameId)?.externalAddress).toBe('mc.example.org');
    expect(core.relay.relayOf(gameId)).toBeNull();
    await tick(s, 5_000);
    const key = core.friends.get(f.id)?.grants[0]?.key ?? '';
    const st = await gameStatus(s, f.token, key);
    expect(shareStatusResponseSchema.parse(st.json()).game.address).toMatch(
      /^mc\.example\.org:\d+$/,
    );
  });
});

describe('step-up for relay and router changes', () => {
  it('auto approval with an ingress or a port forward is 400; with a plain address fine', async () => {
    const s = await setup();
    const ing = await addIngress(s, clients);
    await stepUp(s.t, s.secret, s.cookie);
    expect((await putIngress(s, ing.serverId)).statusCode).toBe(200);
    const auto = await postFriend(s, {
      create: quota(s, { approval: 'auto', connect: { ingressServerId: ing.serverId } }),
    });
    expect(auto.statusCode).toBe(400);
    expect(auto.body).toContain('bestätigst du jeden Server selbst');
    const plain = await creator(s, {
      create: quota(s, { approval: 'auto', connect: { address: 'mc.example.org' } }),
    });
    // The friend's own request places at once: address only, no relay.
    const r = await friend(s, 'POST', 'friend/create', {
      token: plain.token,
      pin: PIN,
      payload: MC,
    });
    expect(friendCreateInfoSchema.parse(r.json()).requests[0]?.state).toBe('approved');
    const gameId = s.t.app.hzCore.games.list()[0]?.id ?? '';
    expect(s.t.app.hzCore.relay.relayOf(gameId)).toBeNull();
    expect(s.t.app.hzCore.games.row(gameId)?.externalAddress).toBe('mc.example.org');
  });

  it('port forward: needs an address and eligible servers; applied on approval by the admin', async () => {
    pf = await withPortForward(clients, { lanIp: false });
    const s = pf.s;
    t = s.t;
    const withAddress = quota(s, {
      connect: { address: 'mc.example.org', portForward: true },
    });
    // No address.
    expect(
      (await postFriend(s, { create: quota(s, { connect: { portForward: true } }) })).statusCode,
    ).toBe(400);
    // The server has no LAN IP yet: not eligible.
    const noLan = await postFriend(s, { create: withAddress });
    expect(noLan.statusCode).toBe(400);
    expect(noLan.body).toContain('LAN-IP');
    // Auto with a port forward: refused (step-up only on approval).
    expect(
      (
        await postFriend(s, {
          create: { ...withAddress, approval: 'auto' },
        })
      ).statusCode,
    ).toBe(400);
    await pf.stepUp();
    const lan = await gameRequest(s, 'PUT', `/api/portforward/servers/${s.serverId}`, {
      lanIp: LAN_IP,
    });
    expect(lan.statusCode).toBe(200);
    const f = await creator(s, { create: withAddress });
    const gameId = await createOwn(s, f);
    await pf.settle();
    const view = await pf.view();
    expect(JSON.stringify(view)).toContain(gameId);
    const rows = s.t.app.hzCore.db.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.target, gameId))
      .all()
      .filter((x) => x.action.startsWith('portforward.'));
    expect(rows.map((x) => x.action).sort()).toEqual(['portforward.approved', 'portforward.game']);
    expect(rows.every((x) => x.actor === 'admin')).toBe(true);
  });
});

describe('own flag and portal quota', () => {
  it('own only on the own server; portal quota equals the create info', async () => {
    const s = await setup();
    const other = await readyGame(s, { name: 'survival' });
    const f = await creator(s, {
      grants: [{ gameId: other.id, perms: ['power'] }],
      create: quota(s, { maxRamGb: 6 }),
    });
    const gameId = await createOwn(s, f);
    await tick(s, 5_000);
    const ov = friendOverviewResponseSchema.parse(
      (await friend(s, 'GET', 'friend', { token: f.token, pin: PIN })).json(),
    );
    const byName = Object.fromEntries(ov.games.map((g) => [g.game.name, g.own]));
    expect(byName).toEqual({ survival: false, maxwelt: true });
    const portal = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: f.token, pin: PIN })).json(),
    );
    expect(portal.games.find((g) => g.own)?.game.name).toBe('maxwelt');
    const info = friendCreateInfoSchema.parse(
      (await friend(s, 'GET', 'friend/create', { token: f.token, pin: PIN })).json(),
    );
    expect(portal.quota).toEqual({
      maxServers: info.quota.maxServers,
      usedServers: info.quota.usedServers,
      maxRamGb: info.quota.maxRamGb,
      usedRamGb: info.quota.usedRamGb,
    });
    expect(portal.quota).toEqual({ maxServers: 1, usedServers: 1, maxRamGb: 6, usedRamGb: 4 });
    expect(s.t.app.hzCore.games.row(gameId)).toBeDefined();

    // A friend without the right: quota null, nothing is own.
    const plain = await creator(s, {
      pin: undefined,
      grants: [{ gameId: other.id, perms: ['power'] }],
    });
    const pp = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: plain.token })).json(),
    );
    expect(pp.quota).toBeNull();
    expect(pp.games.every((g) => !g.own)).toBe(true);
  });
});

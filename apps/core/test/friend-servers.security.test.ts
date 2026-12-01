import { afterEach, describe, expect, it } from 'vitest';
import {
  accountSessionSchema,
  FRIEND_SERVER_TAG,
  friendCreateResponseSchema,
  friendServerEnrollSchema,
  friendServerListSchema,
  friendServerOverviewSchema,
  shareErrorResponseSchema,
} from '@hz/shared';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { readSetting } from '../src/db/settings.js';
import {
  FRIEND_SERVERS_KEY,
  friendAclWarnings,
  friendServerAcl,
  friendServerIds,
  mergeFriendServerAcl,
} from '../src/share/friend-servers.js';
import { enrollAgent, helloMsg, stepUp, WsClient } from './agent-helpers.js';
import { gameRequest, withGames, type GameSetup } from './games-helpers.js';
import { HOST } from './helpers.js';
import { friend } from './share-helpers.js';

/*
 * M45: friends with an account connect own servers. The server joins the tailnet with
 * its own tag (single-use key per command), the tailnet rule lets that tag reach only
 * the core on 443. A friend sees and removes only own servers; friend servers never
 * serve the admin or another friend automatically. Secrets are built at run time.
 */

const CLIENT_ID = 'kAbC123CNTRL';
const CLIENT_SECRET = ['tskey', 'client', CLIENT_ID + '-' + 's'.repeat(24)].join('-');
const MINTED = ['tskey', 'auth', 'kF' + 'riend1' + 'CNTRL-' + 'k'.repeat(24)].join('-');
const HUB = 'https://heimserver.tail1234.ts.net';
const CORE_IP = '100.64.0.1';
const PASSWORD = 'correct horse 42';

const clients: WsClient[] = [];
let s: GameSetup | undefined;
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await s?.t.app.close();
  s = undefined;
});

function fakeTailscale(o: { policyStatus?: number; policy?: unknown } = {}) {
  const keyBodies: unknown[] = [];
  let policy: unknown = o.policy ?? {
    acls: [{ action: 'accept', src: ['autogroup:member'], dst: ['*:*'] }],
  };
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const u = new URL(url);
    const body = typeof init.body === 'string' ? init.body : '';
    if (u.pathname === '/api/v2/oauth/token')
      return Response.json({ access_token: 'a'.repeat(20) });
    if (u.pathname === '/api/v2/tailnet/-/keys') {
      keyBodies.push(JSON.parse(body) as unknown);
      return Response.json({ id: 'kFriend1CNTRL', key: MINTED });
    }
    if (u.pathname.startsWith('/api/v2/tailnet/-/keys/')) return new Response('{}');
    if (u.pathname === '/api/v2/tailnet/-/acl') {
      if (o.policyStatus) return new Response('{}', { status: o.policyStatus });
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify(policy), { headers: { etag: '"e1"' } });
      }
      policy = JSON.parse(body) as unknown;
      return Response.json(policy);
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch, keyBodies, policy: () => policy };
}

async function setup(ts = fakeTailscale()): Promise<GameSetup> {
  s = await withGames(clients, {
    env: { HZ_BASE_URL: HUB },
    tailscaleFetch: ts.fetch,
    shareSetupOptions: { resolveCoreIp: () => Promise.resolve(CORE_IP) },
  });
  return s;
}

async function connectTailscale(g: GameSetup): Promise<void> {
  await stepUp(g.t, g.secret, g.cookie);
  const r = await gameRequest(g, 'PUT', '/api/tailscale', {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  });
  expect(r.statusCode).toBe(200);
}

async function setAcl(g: GameSetup, mode: 'auto' | 'manual' = 'auto') {
  await stepUp(g.t, g.secret, g.cookie);
  return gameRequest(g, 'POST', '/api/accounts/servers/acl', { mode });
}

async function linkFriend(g: GameSetup, name: string, body: Record<string, unknown> = {}) {
  await stepUp(g.t, g.secret, g.cookie);
  const res = await gameRequest(g, 'POST', '/api/friends', {
    name,
    expires: '30d',
    grants: [],
    ...body,
  });
  if (res.statusCode !== 201) throw new Error(`create friend ${res.statusCode} ${res.body}`);
  const p = friendCreateResponseSchema.parse(res.json());
  return { id: p.friend.id, token: p.urls.tailnet.split('/s/')[1] ?? '' };
}

async function account(g: GameSetup, username: string) {
  const f = await linkFriend(g, username);
  const r = await friend(g, 'POST', 'account/setup', {
    token: f.token,
    payload: { username, password: PASSWORD },
  });
  if (r.statusCode !== 200) throw new Error(`setup ${r.statusCode} ${r.body}`);
  return { ...f, session: accountSessionSchema.parse(r.json()).token };
}

const errorOf = (body: string) => shareErrorResponseSchema.parse(JSON.parse(body)).error;

const listOf = async (g: GameSetup, token: string) => {
  const r = await friend(g, 'GET', 'account/servers', { token });
  expect(r.statusCode).toBe(200);
  return friendServerListSchema.parse(r.json());
};

const enroll = (g: GameSetup, token: string, name = 'pi') =>
  friend(g, 'POST', 'account/servers', { token, payload: { name } });

/** Runs the command's exchange and connects a fake agent; resolves with its server id. */
async function connectFriendServer(g: GameSetup, command: string, name: string) {
  const code = /sh "\$f" ([A-Z0-9-]+);/.exec(command)?.[1];
  expect(code).toBeDefined();
  const ex = await g.t.app.inject({
    method: 'POST',
    url: '/api/onboarding/exchange',
    headers: { host: HOST },
    payload: { code },
  });
  expect(ex.statusCode).toBe(200);
  const token = /HZ_AGENT_TOKEN=(\S+)/.exec(ex.body)?.[1] ?? '';
  const agent = await WsClient.connect(`${g.url}/agent`);
  clients.push(agent);
  agent.send(helloMsg(token, { name }));
  const enrolled = await agent.nextOfType('enrolled');
  await agent.nextOfType('welcome');
  return enrolled.serverId as string;
}

describe('tailnet rule', () => {
  it('lets the friend tag reach only the core on 443', () => {
    const acl = friendServerAcl(CORE_IP, 'tag:homelab-server');
    expect(acl.acls).toEqual([
      { action: 'accept', src: [FRIEND_SERVER_TAG], dst: ['hz-core:443'] },
    ]);
    expect(acl.hosts).toEqual({ 'hz-core': CORE_IP });
    expect(acl.tagOwners[FRIEND_SERVER_TAG]).toEqual(['autogroup:admin', 'tag:homelab-server']);
    // No funnel or other node attribute for friend servers.
    expect(Object.keys(acl)).not.toContain('nodeAttrs');
  });

  it('merge keeps existing rules and adds ours once', () => {
    const base = { acls: [{ action: 'accept', src: ['autogroup:member'], dst: ['*:*'] }] };
    const once = mergeFriendServerAcl(base, CORE_IP);
    const twice = mergeFriendServerAcl(once, CORE_IP);
    expect(twice).toEqual(once);
    expect((once['acls'] as unknown[]).length).toBe(2);
    expect(() => mergeFriendServerAcl([], CORE_IP)).toThrow();
  });

  it('warns about sources that cover friend servers', () => {
    for (const src of ['autogroup:tagged', '100.64.0.0/10', FRIEND_SERVER_TAG]) {
      expect(
        friendAclWarnings({ acls: [{ action: 'accept', src: [src], dst: ['*:*'] }] }),
      ).not.toEqual([]);
    }
    expect(
      friendAclWarnings({
        acls: [{ action: 'accept', src: ['autogroup:member', '100.64.0.5/32'], dst: ['*:*'] }],
      }),
    ).toEqual([]);
  });

  it('warns about src "*" and wider rules for the friend tag', () => {
    expect(
      friendAclWarnings({ acls: [{ action: 'accept', src: ['*'], dst: ['*:*'] }] }),
    ).not.toEqual([]);
    expect(
      friendAclWarnings({
        acls: [{ action: 'accept', src: [FRIEND_SERVER_TAG], dst: ['tag:homelab-server:*'] }],
      }),
    ).not.toEqual([]);
    expect(friendAclWarnings(mergeFriendServerAcl({}, CORE_IP))).toEqual([]);
  });
});

describe('admin routes', () => {
  it('need a session; the rule and removing need step-up', async () => {
    const g = await setup();
    const routes = g.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    for (const [method, url, step] of [
      ['GET', '/api/accounts/servers', false],
      ['POST', '/api/accounts/servers/acl', true],
      ['DELETE', '/api/accounts/servers/:id', true],
    ] as const) {
      expect(routes).toContain(`${method} ${url}`);
      expect(PUBLIC_API_ROUTES).not.toContain(url);
      const path = url.replace(':id', 'abcdefgh1234');
      const anon = await g.t.app.inject({ method, url: path, headers: { host: HOST } });
      expect(anon.statusCode).toBe(401);
      if (step) {
        g.t.clock.advance(20 * 60_000);
        const r = await gameRequest(g, method, path, { mode: 'auto' });
        expect(r.statusCode).toBe(403);
        expect(r.json<{ error: string }>().error).toBe('step_up_required');
      }
    }
  });

  it('without Tailscale the rule cannot be set', async () => {
    const g = await setup();
    const o = friendServerOverviewSchema.parse(
      (await gameRequest(g, 'GET', '/api/accounts/servers')).json(),
    );
    expect(o.acl).toBe('no_tailscale');
    expect((await setAcl(g)).statusCode).toBe(409);
  });

  it('auto writes the rule; a policy with src "*" is refused', async () => {
    const open = fakeTailscale({
      policy: { acls: [{ action: 'accept', src: ['*'], dst: ['*:*'] }] },
    });
    const g = await setup(open);
    await connectTailscale(g);
    expect((await setAcl(g)).statusCode).toBe(409);
    await g.t.app.close();
    clients.splice(0).forEach((c) => c.ws.terminate());

    const ts = fakeTailscale();
    const h = await setup(ts);
    await connectTailscale(h);
    const r = await setAcl(h);
    expect(r.statusCode).toBe(200);
    expect(friendServerOverviewSchema.parse(r.json()).acl).toBe('ready');
    const acls = (ts.policy() as { acls: unknown[] }).acls;
    expect(acls).toContainEqual({
      action: 'accept',
      src: [FRIEND_SERVER_TAG],
      dst: ['hz-core:443'],
    });
  });
});

describe('friend side', () => {
  it('a bare link (no login) may not add servers', async () => {
    const g = await setup();
    await connectTailscale(g);
    await setAcl(g);
    const f = await linkFriend(g, 'Ohne', { pin: '4711' });
    const list = await friend(g, 'GET', 'account/servers', { token: f.token, pin: '4711' });
    expect(friendServerListSchema.parse(list.json()).max).toBe(0);
    const r = await friend(g, 'POST', 'account/servers', {
      token: f.token,
      pin: '4711',
      payload: { name: 'pi' },
    });
    expect(r.statusCode).toBe(403);
  });

  it('no command before the admin set the rule', async () => {
    const g = await setup();
    await connectTailscale(g);
    const a = await account(g, 'max');
    expect((await listOf(g, a.session)).ready).toBe(false);
    const r = await enroll(g, a.session);
    expect(r.statusCode).toBe(409);
    expect(errorOf(r.body)).toBe('not_ready');
  });

  it('strict body: bad names and extra fields are refused', async () => {
    const g = await setup();
    const a = await account(g, 'max');
    for (const payload of [{ name: '../x' }, { name: 'pi', tag: 'tag:homelab-server' }, {}]) {
      const r = await friend(g, 'POST', 'account/servers', { token: a.session, payload });
      expect(r.statusCode).toBe(400);
    }
  });

  it('adds a server with the friend tag, own servers stay apart', async () => {
    const ts = fakeTailscale();
    const g = await setup(ts);
    await connectTailscale(g);
    await setAcl(g);
    const a = await account(g, 'max.mustermann');
    const b = await account(g, 'eva');

    const r = await enroll(g, a.session, 'pi');
    expect(r.statusCode).toBe(200);
    const e = friendServerEnrollSchema.parse(r.json());
    expect(e.name).toBe('max-mustermann-pi');
    expect(e.command).toContain(MINTED);
    expect(e.command).toContain(HUB);
    // The key is tagged with the friend tag only, single use, preauthorized.
    const body = ts.keyBodies.at(-1) as {
      capabilities: { devices: { create: { tags: string[]; reusable: boolean } } };
    };
    expect(body.capabilities.devices.create.tags).toEqual([FRIEND_SERVER_TAG]);
    expect(body.capabilities.devices.create.reusable).toBe(false);
    // The key is never stored.
    expect(JSON.stringify(readSetting(g.t.app.hzCore.db.db, FRIEND_SERVERS_KEY))).not.toContain(
      MINTED,
    );

    // Role "Freund" allows one server: a second command is refused.
    const second = await enroll(g, a.session, 'nas');
    expect(second.statusCode).toBe(409);
    expect(errorOf(second.body)).toBe('limit_reached');

    const serverId = await connectFriendServer(g, e.command, e.name);
    // Bound on connect, before anyone opens a list (isolation must not wait for a read).
    expect(friendServerIds(g.t.app.hzCore.db.db).has(serverId)).toBe(true);
    const list = await listOf(g, a.session);
    expect(list.servers).toHaveLength(1);
    expect(list.servers[0]).toMatchObject({ id: serverId, state: 'connected', online: true });

    // The other friend sees nothing of it and cannot remove it.
    expect((await listOf(g, b.session)).servers).toEqual([]);
    const steal = await friend(g, 'POST', 'account/servers/remove', {
      token: b.session,
      payload: { id: serverId },
    });
    expect(steal.statusCode).toBe(404);

    // Not "every server" of a role: only the owner's quota has it, first.
    const db = g.t.app.hzCore.db.db;
    expect(friendServerIds(db).has(serverId)).toBe(true);
    const fc = g.t.app.hzCore.friendCreate;
    const fa = g.t.app.hzCore.friends.stored(a.id);
    const fb = g.t.app.hzCore.friends.stored(b.id);
    if (!fa || !fb) throw new Error('friends missing');
    const qa = fc.quotaFor(fa);
    const qb = fc.quotaFor(fb);
    expect(qa?.serverIds[0]).toBe(serverId);
    expect(qb?.serverIds).not.toContain(serverId);
    expect(qb?.serverIds).toContain(g.serverId);

    // An admin quota naming a friend server is refused.
    await stepUp(g.t, g.secret, g.cookie);
    const role = await gameRequest(g, 'POST', '/api/accounts/roles', {
      name: 'Mit Freundserver',
      gamePerms: [],
      print: false,
      create: {
        serverIds: [serverId],
        connect: { address: '', ingressServerId: null, portForward: false },
      },
    });
    expect(role.statusCode).toBe(400);
    expect(role.body).toContain('Unbekannter Server');

    // The admin sees it, with its owner.
    const o = friendServerOverviewSchema.parse(
      (await gameRequest(g, 'GET', '/api/accounts/servers')).json(),
    );
    expect(o.servers).toContainEqual(
      expect.objectContaining({ serverId, friendId: a.id, state: 'connected' }),
    );

    // The owner removes it: the server is gone from the core.
    const rm = await friend(g, 'POST', 'account/servers/remove', {
      token: a.session,
      payload: { id: serverId },
    });
    expect(rm.statusCode).toBe(200);
    expect(friendServerListSchema.parse(rm.json()).servers).toEqual([]);
    expect(g.t.app.hzCore.servers.summary(serverId)).toBeNull();
  });

  it('never the name of an existing server; parallel commands respect the limit', async () => {
    const g = await setup();
    await connectTailscale(g);
    await setAcl(g);
    // An admin server whose name a friend could build (`max` + `pi`).
    const other = await enrollAgent(g.t, g.url, g.cookie, 'max-pi');
    clients.push(other.agent);
    const a = await account(g, 'max');
    const taken = await enroll(g, a.session, 'pi');
    expect(taken.statusCode).toBe(409);
    expect(errorOf(taken.body)).toBe('name_taken');

    const results = await Promise.all(['a1', 'a2', 'a3'].map((n) => enroll(g, a.session, n)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect((await listOf(g, a.session)).servers).toHaveLength(1);
  });

  it('the gateway serves the same routes', async () => {
    const g = await setup();
    const routes = g.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    for (const r of [
      'GET account/servers',
      'POST account/servers',
      'POST account/servers/remove',
    ]) {
      const [method, path] = r.split(' ');
      expect(routes).toContain(`${method} /api/share-gateway/${path}`);
      expect(routes).toContain(`${method} /s/api/${path}`);
    }
  });

  it('revoking the friend removes their servers', async () => {
    const g = await setup();
    await connectTailscale(g);
    await setAcl(g);
    const a = await account(g, 'max');
    const e = friendServerEnrollSchema.parse((await enroll(g, a.session)).json());
    const serverId = await connectFriendServer(g, e.command, e.name);
    await stepUp(g.t, g.secret, g.cookie);
    const r = await gameRequest(g, 'POST', `/api/friends/${a.id}/revoke`);
    expect(r.statusCode).toBe(200);
    expect(g.t.app.hzCore.servers.summary(serverId)).toBeNull();
    expect(friendServerIds(g.t.app.hzCore.db.db).size).toBe(0);
  });

  it('locking the account cancels a waiting command', async () => {
    const g = await setup();
    await connectTailscale(g);
    await setAcl(g);
    const a = await account(g, 'max');
    const e = friendServerEnrollSchema.parse((await enroll(g, a.session)).json());
    const r = await gameRequest(g, 'POST', `/api/friends/${a.id}/disable`);
    expect(r.statusCode).toBe(200);
    const code = /sh "\$f" ([A-Z0-9-]+);/.exec(e.command)?.[1];
    const ex = await g.t.app.inject({
      method: 'POST',
      url: '/api/onboarding/exchange',
      headers: { host: HOST },
      payload: { code },
    });
    expect(ex.statusCode).toBe(400);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import {
  friendCreateResponseSchema,
  friendOverviewResponseSchema,
  shareErrorResponseSchema,
  shareStatusResponseSchema,
} from '@hz/shared';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { writeSetting } from '../src/db/settings.js';
import type { WsClient } from './agent-helpers.js';
import { metricsMsg, stepUp } from './agent-helpers.js';
import { gameRequest, readyGame, rpcsOf, withGames, type GameSetup } from './games-helpers.js';
import { HOST, type TestApp } from './helpers.js';
import { createShare, enableGateway, friend, keyPaths, nextIp } from './share-helpers.js';

/*
 * M26 friends: one personal link for several game servers, each with its own rights.
 * Acceptance: a friend with rights on two game servers starts one, gets 403 on a third,
 * and revoking gives 410 at once.
 */

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(): Promise<GameSetup> {
  const s = await withGames(clients);
  t = s.t;
  return s;
}

interface Created {
  id: string;
  token: string;
  keys: Record<string, string>;
}

async function createFriend(s: GameSetup, body: Record<string, unknown>): Promise<Created> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await gameRequest(s, 'POST', '/api/friends', {
    name: 'Max',
    expires: '30d',
    ...body,
  });
  if (res.statusCode !== 201) throw new Error(`create friend ${res.statusCode} ${res.body}`);
  const p = friendCreateResponseSchema.parse(res.json());
  const token = p.urls.tailnet.split('/s/')[1] ?? '';
  return {
    id: p.friend.id,
    token,
    keys: Object.fromEntries(p.friend.grants.map((g) => [g.gameId, g.key])),
  };
}

/** A friend's game call: token + X-Share-Game. */
function game(
  s: GameSetup,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  key: string,
  payload?: Record<string, unknown>,
) {
  return s.t.app.inject({
    method,
    url: `/s/api/${path}`,
    headers: {
      host: HOST,
      'x-forwarded-for': nextIp(),
      authorization: `Share ${token}`,
      'x-share-game': key,
      ...(method === 'POST' ? { origin: `https://${HOST}` } : {}),
    },
    ...(method === 'POST' ? { payload: payload ?? {} } : {}),
  });
}

const ADMIN_ROUTES = [
  ['GET', '/api/friends'],
  ['POST', '/api/friends'],
  ['PUT', '/api/friends/:id'],
  ['POST', '/api/friends/:id/adopt'],
  ['POST', '/api/friends/:id/revoke'],
  ['POST', '/api/friends/:id/link'],
  ['DELETE', '/api/friends/:id'],
] as const;

describe('friends admin routes', () => {
  it('are registered, need a session, and handing out access needs step-up', async () => {
    const s = await setup();
    const routes = s.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    for (const [method, url] of ADMIN_ROUTES) {
      expect(routes).toContain(`${method} ${url}`);
      expect(PUBLIC_API_ROUTES).not.toContain(url);
      const res = await s.t.app.inject({
        method,
        url: url.replace(':id', 'abcdefgh1234'),
        headers: { host: HOST, origin: `https://${HOST}` },
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
    const g = await readyGame(s);
    const res = await gameRequest(s, 'POST', '/api/friends', {
      name: 'Max',
      expires: '7d',
      grants: [{ gameId: g.id, perms: ['power'] }],
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: string }>().error).toBe('step_up_required');
  });

  it('strict input: unknown fields, a game twice, bad names are 400', async () => {
    const s = await setup();
    const g = await readyGame(s);
    await stepUp(s.t, s.secret, s.cookie);
    for (const body of [
      { name: 'Max', expires: '7d', grants: [{ gameId: g.id, perms: ['power'] }], admin: true },
      {
        name: 'Max',
        expires: '7d',
        grants: [
          { gameId: g.id, perms: ['power'] },
          { gameId: g.id, perms: ['restart'] },
        ],
      },
      { name: '<script>', expires: '7d', grants: [{ gameId: g.id, perms: ['power'] }] },
      { name: 'Max', expires: '7d', grants: [{ gameId: g.id, perms: ['create'] }] },
      { name: 'Max', expires: '7d', grants: [] },
    ]) {
      const res = await gameRequest(s, 'POST', '/api/friends', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });
});

describe('friend link', () => {
  it('two games: starts one, 403 on a third, revoke is 410 at once', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const b = await readyGame(s, { name: 'creative' });
    const c = await readyGame(s, { name: 'third' });
    // Someone else's link on the third game: its id is a valid key, but not Max's.
    const other = await createShare(s, c.id);
    const f = await createFriend(s, {
      grants: [
        { gameId: a.id, perms: ['power'] },
        { gameId: b.id, perms: ['restart'] },
      ],
    });
    const keyA = f.keys[a.id] ?? '';
    const keyB = f.keys[b.id] ?? '';

    const ov = await friend(s, 'GET', 'friend', { token: f.token });
    expect(ov.statusCode).toBe(200);
    const overview = friendOverviewResponseSchema.parse(ov.json());
    expect(overview.games.map((x) => x.game.name).sort()).toEqual(['creative', 'survival']);
    // Never internal ids or addresses.
    const paths = keyPaths(ov.json());
    for (const bad of ['serverId', 'gameId', 'containerId', 'ip', 'tailnetIp']) {
      expect(paths.some((p) => p.endsWith(bad))).toBe(false);
    }
    expect(ov.body).not.toContain(s.serverId);
    expect(ov.body).not.toContain(a.id);

    const st = await game(s, 'GET', 'status', f.token, keyA);
    expect(st.statusCode).toBe(200);
    expect(shareStatusResponseSchema.parse(st.json()).game.name).toBe('survival');

    expect((await gameRequest(s, 'POST', `/api/games/${a.id}/stop`)).statusCode).toBe(200);
    // Fresh metrics for the RAM reserve check (the clock moved on while setting up).
    s.agent.send(metricsMsg({ ramPct: 40 }));
    await s.keepAlive();
    const ups = rpcsOf(s, 'compose.up').length;
    const start = await game(s, 'POST', 'action', f.token, keyA, { action: 'start' });
    expect(start.statusCode, start.body).toBe(200);
    expect(rpcsOf(s, 'compose.up').length).toBe(ups + 1);
    // Rights per game: on B only restart.
    expect((await game(s, 'POST', 'action', f.token, keyB, { action: 'stop' })).statusCode).toBe(
      403,
    );
    // Third game: another link's id, a random id, a malformed key.
    expect((await game(s, 'GET', 'status', f.token, other.id)).statusCode).toBe(403);
    expect((await game(s, 'GET', 'status', f.token, 'Zz9_random-key1')).statusCode).toBe(403);
    expect((await game(s, 'GET', 'status', f.token, '../x')).statusCode).toBe(400);
    // The friend token alone is no share link, and a share link cannot pick a game.
    expect((await friend(s, 'GET', 'status', { token: f.token })).statusCode).toBe(404);
    expect((await game(s, 'GET', 'status', other.token, keyA)).statusCode).toBe(404);
    expect((await friend(s, 'GET', 'friend', { token: other.token })).statusCode).toBe(404);

    await stepUp(s.t, s.secret, s.cookie);
    const rv = await gameRequest(s, 'POST', `/api/friends/${f.id}/revoke`);
    expect(rv.statusCode).toBe(200);
    const after = await friend(s, 'GET', 'friend', { token: f.token });
    expect(after.statusCode).toBe(410);
    expect(shareErrorResponseSchema.parse(after.json()).error).toBe('revoked');
    expect((await game(s, 'GET', 'status', f.token, keyA)).statusCode).toBe(410);
    // The grants are revoked too (also visible in the game's share list).
    const list = await gameRequest(s, 'GET', `/api/games/${a.id}/shares`);
    expect(
      list.json<{ shares: { state: string }[] }>().shares.every((x) => x.state === 'revoked'),
    ).toBe(true);
  });

  it('taking a game away is 403 at once; a new link makes the old one 404', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const b = await readyGame(s, { name: 'creative' });
    const f = await createFriend(s, {
      grants: [
        { gameId: a.id, perms: ['power'] },
        { gameId: b.id, perms: ['power'] },
      ],
    });
    await stepUp(s.t, s.secret, s.cookie);
    const up = await gameRequest(s, 'PUT', `/api/friends/${f.id}`, {
      autoWhitelist: false,
      grants: [{ gameId: a.id, perms: ['power', 'restart'] }],
    });
    expect(up.statusCode).toBe(200);
    expect((await game(s, 'GET', 'status', f.token, f.keys[b.id] ?? '')).statusCode).toBe(403);
    const st = await game(s, 'GET', 'status', f.token, f.keys[a.id] ?? '');
    expect(shareStatusResponseSchema.parse(st.json()).perms).toEqual(['power', 'restart']);

    const nl = await gameRequest(s, 'POST', `/api/friends/${f.id}/link`);
    expect(nl.statusCode).toBe(200);
    const fresh = friendCreateResponseSchema.parse(nl.json()).urls.tailnet.split('/s/')[1] ?? '';
    expect((await friend(s, 'GET', 'friend', { token: f.token })).statusCode).toBe(404);
    expect((await friend(s, 'GET', 'friend', { token: fresh })).statusCode).toBe(200);
  });

  it('update is all or nothing: a bad new grant leaves the kept rights unchanged', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const vh = await gameRequest(s, 'POST', '/api/games', {
      templateId: 'valheim',
      serverId: s.serverId,
      name: 'wikinger',
      values: { SERVER_PASS: 'geheim123' },
    });
    const vId = vh.json<{ game: { id: string } }>().game.id;
    const f = await createFriend(s, { grants: [{ gameId: a.id, perms: ['power'] }] });
    await stepUp(s.t, s.secret, s.cookie);
    const up = await gameRequest(s, 'PUT', `/api/friends/${f.id}`, {
      autoWhitelist: false,
      grants: [
        { gameId: a.id, perms: ['power', 'restart'] },
        // Valheim has no whitelist: refused.
        { gameId: vId, perms: ['power', 'whitelist_request'] },
      ],
    });
    expect(up.statusCode).toBe(400);
    expect(s.t.app.hzCore.shares.list(vId)).toHaveLength(0);
    const st = await game(s, 'GET', 'status', f.token, f.keys[a.id] ?? '');
    expect(shareStatusResponseSchema.parse(st.json()).perms).toEqual(['power']);
  });

  it('PIN: required, 5 wrong lock for 15 minutes', async () => {
    const s = await setup();
    const a = await readyGame(s);
    const f = await createFriend(s, { pin: '4711', grants: [{ gameId: a.id, perms: ['power'] }] });
    const ip = nextIp();
    const none = await friend(s, 'GET', 'friend', { token: f.token, ip });
    expect(none.statusCode).toBe(401);
    expect(none.json<{ error: string }>().error).toBe('pin_required');
    expect((await friend(s, 'GET', 'friend', { token: f.token, pin: '4711' })).statusCode).toBe(
      200,
    );
    let last = 0;
    for (let i = 0; i < 5; i++) {
      last = (await friend(s, 'GET', 'friend', { token: f.token, pin: '0000' })).statusCode;
    }
    expect(last).toBe(423);
    // Locked: also the right PIN.
    expect((await friend(s, 'GET', 'friend', { token: f.token, pin: '4711' })).statusCode).toBe(
      423,
    );
  });

  it('Minecraft name: strict, becomes a whitelist request for the admin', async () => {
    const s = await setup();
    const a = await readyGame(s);
    const f = await createFriend(s, {
      grants: [{ gameId: a.id, perms: ['power', 'whitelist_request'] }],
    });
    for (const player of ['ab', 'a'.repeat(17), 'max;op me', 'Max Mustermann']) {
      const r = await friend(s, 'POST', 'friend/minecraft', {
        token: f.token,
        payload: { player },
      });
      expect(r.statusCode, player).toBe(400);
    }
    const ok = await friend(s, 'POST', 'friend/minecraft', {
      token: f.token,
      payload: { player: 'Max_123' },
    });
    expect(ok.statusCode).toBe(200);
    const ov = friendOverviewResponseSchema.parse(ok.json());
    expect(ov.minecraftName).toBe('Max_123');
    expect(ov.games[0]?.whitelist).toBe('pending');
    const reqs = await gameRequest(s, 'GET', `/api/games/${a.id}/whitelist-requests`);
    expect(reqs.body).toContain('Max_123');
  });

  it('adopting an existing link: the friend gets that game, the old link still works', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const b = await readyGame(s, { name: 'creative' });
    const link = await createShare(s, b.id);
    const f = await createFriend(s, { grants: [{ gameId: a.id, perms: ['power'] }] });
    await stepUp(s.t, s.secret, s.cookie);
    const ad = await gameRequest(s, 'POST', `/api/friends/${f.id}/adopt`, { shareId: link.id });
    expect(ad.statusCode).toBe(200);
    expect((await game(s, 'GET', 'status', f.token, link.id)).statusCode).toBe(200);
    expect((await friend(s, 'GET', 'status', { token: link.token })).statusCode).toBe(200);
  });

  it('works through the gateway with X-Share-Game; the gateway token alone opens nothing', async () => {
    const s = await setup();
    const a = await readyGame(s);
    const f = await createFriend(s, { grants: [{ gameId: a.id, perms: ['power'] }] });
    const gw = await enableGateway(s);
    const inject = (headers: Record<string, string>, url: string) =>
      s.t.app.inject({ method: 'GET', url, headers: { host: HOST, ...headers } });
    const base = { authorization: `Bearer ${gw}`, 'x-share-client-ip': '203.0.113.7' };
    const ov = await inject({ ...base, 'x-share-token': f.token }, '/api/share-gateway/friend');
    expect(ov.statusCode).toBe(200);
    const st = await inject(
      { ...base, 'x-share-token': f.token, 'x-share-game': f.keys[a.id] ?? '' },
      '/api/share-gateway/status',
    );
    expect(st.statusCode).toBe(200);
    expect((await inject(base, '/api/share-gateway/friend')).statusCode).toBe(404);
    // Admin routes stay closed with the gateway token.
    expect((await inject(base, '/api/friends')).statusCode).toBe(401);
  });
});

describe('share gateway node fence', () => {
  it('the gateway node reaches only /api/share-gateway/*', async () => {
    const s = await setup();
    const nodeIp = '100.101.102.103';
    writeSetting(
      s.t.db.db,
      'share.setup',
      {
        state: 'active',
        serverId: s.serverId,
        acl: 'manual',
        coreUrl: 'https://hz.tail1234.ts.net',
        coreIp: '100.64.0.1',
        publicUrl: 'https://hz-share.tail1234.ts.net',
        nodeIps: [nodeIp],
        steps: {},
        updatedAt: 1,
      },
      1,
    );
    const from = (ip: string, url: string) =>
      s.t.app.inject({ method: 'GET', url, headers: { host: HOST, 'x-forwarded-for': ip } });
    for (const url of ['/api/auth/state', '/api/health', '/', '/s/abc', '/agent', '/api/friends']) {
      expect((await from(nodeIp, url)).statusCode, url).toBe(404);
    }
    // The gateway API itself still asks for its token (401), it is not fenced.
    expect((await from(nodeIp, '/api/share-gateway/status')).statusCode).toBe(401);
    // Everyone else is not affected.
    expect((await from('100.64.0.9', '/api/health')).statusCode).toBe(200);
  });
});

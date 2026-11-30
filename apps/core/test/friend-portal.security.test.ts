import { afterEach, describe, expect, it } from 'vitest';
import {
  friendCreateResponseSchema,
  friendPortalSchema,
  shareErrorResponseSchema,
} from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { stepUp } from './agent-helpers.js';
import { gameRequest, readyGame, withGames, type GameSetup } from './games-helpers.js';
import { HOST, type TestApp } from './helpers.js';
import { createShare, enableGateway, friend, gateway, keyPaths, nextIp } from './share-helpers.js';

/*
 * M38 Freunde-Portal: one page per friend. The portal answer holds only the friend's own
 * games, print jobs and shared things; no admin data, server, address or other friend.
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

async function createFriend(
  s: GameSetup,
  name: string,
  grants: { gameId: string; perms: string[] }[],
): Promise<{ id: string; token: string }> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await gameRequest(s, 'POST', '/api/friends', { name, expires: '30d', grants });
  if (res.statusCode !== 201) throw new Error(`create friend ${res.statusCode} ${res.body}`);
  const p = friendCreateResponseSchema.parse(res.json());
  return { id: p.friend.id, token: p.urls.tailnet.split('/s/')[1] ?? '' };
}

describe('friend portal', () => {
  it('shows only the own games with rights, strict schema, no internal ids', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const b = await readyGame(s, { name: 'creative' });
    const max = await createFriend(s, 'Max', [
      { gameId: a.id, perms: ['power', 'console_read', 'wish'] },
    ]);
    const lena = await createFriend(s, 'Lena', [{ gameId: b.id, perms: ['power'] }]);

    const res = await friend(s, 'GET', 'friend/portal', { token: max.token });
    expect(res.statusCode, res.body).toBe(200);
    const p = friendPortalSchema.parse(res.json());
    expect(p.person).toBe('Max');
    expect(p.games.map((g) => g.game.name)).toEqual(['survival']);
    expect(p.games[0]?.perms).toEqual(['power', 'console_read', 'wish']);
    // No print right on any game: no print section. No invitations yet.
    expect(p.print).toBeNull();
    expect(p.projects).toEqual([]);
    expect(p.invitations).toEqual([]);
    // Nothing of the admin, the server or the other friend.
    const paths = keyPaths(res.json());
    for (const bad of ['serverId', 'gameId', 'containerId', 'ip', 'tailnetIp', 'id']) {
      expect(paths.some((x) => x.endsWith(`.${bad}`) || x === bad)).toBe(false);
    }
    for (const secret of [s.serverId, a.id, b.id, lena.id, 'Lena', 'creative']) {
      expect(res.body).not.toContain(secret);
    }
  });

  it('print jobs: a game grant with `print` shows the quota (printer off: not available)', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const max = await createFriend(s, 'Max', [{ gameId: a.id, perms: ['power', 'print'] }]);
    const p = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: max.token })).json(),
    );
    expect(p.print).toEqual({
      available: false,
      perWeek: 0,
      usedThisWeek: 0,
      canUpload: false,
      own: false,
      jobs: [],
    });
  });

  it('a share link, a random, malformed or revoked token never sees a portal', async () => {
    const s = await setup();
    const a = await readyGame(s);
    const link = await createShare(s, a.id);
    const max = await createFriend(s, 'Max', [{ gameId: a.id, perms: ['power'] }]);
    for (const token of [link.token, 'A'.repeat(43), 'short', '../../etc']) {
      const r = await friend(s, 'GET', 'friend/portal', { token });
      expect(r.statusCode, token).toBe(404);
      expect(shareErrorResponseSchema.parse(r.json()).error).toBe('not_found');
    }
    // A game key header is refused on the friend-level route.
    const withGame = await s.t.app.inject({
      method: 'GET',
      url: '/s/api/friend/portal',
      headers: {
        host: HOST,
        'x-forwarded-for': nextIp(),
        authorization: `Share ${max.token}`,
        'x-share-game': link.id,
      },
    });
    expect(withGame.statusCode).toBe(400);
    // Query parameters are refused (strict empty query).
    const q = await s.t.app.inject({
      method: 'GET',
      url: '/s/api/friend/portal?friend=all',
      headers: { host: HOST, 'x-forwarded-for': nextIp(), authorization: `Share ${max.token}` },
    });
    expect(q.statusCode).toBe(400);

    await stepUp(s.t, s.secret, s.cookie);
    expect((await gameRequest(s, 'POST', `/api/friends/${max.id}/revoke`)).statusCode).toBe(200);
    const gone = await friend(s, 'GET', 'friend/portal', { token: max.token });
    expect(gone.statusCode).toBe(410);
  });

  it('through the gateway: same answer with the gateway token, nothing without it', async () => {
    const s = await setup();
    const a = await readyGame(s, { name: 'survival' });
    const max = await createFriend(s, 'Max', [{ gameId: a.id, perms: ['power'] }]);
    const gw = await enableGateway(s);
    const ok = await gateway(s, 'GET', 'friend/portal', { gatewayToken: gw, token: max.token });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(friendPortalSchema.parse(ok.json()).games).toHaveLength(1);
    const bad = await gateway(s, 'GET', 'friend/portal', {
      gatewayToken: 'x'.repeat(43),
      token: max.token,
    });
    expect(bad.statusCode).toBe(401);
  });

  it('the friend API rate limit covers the portal', async () => {
    const s = await setup();
    const a = await readyGame(s);
    const max = await createFriend(s, 'Max', [{ gameId: a.id, perms: ['power'] }]);
    const ip = nextIp();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      codes.push((await friend(s, 'GET', 'friend/portal', { token: max.token, ip })).statusCode);
    }
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes.at(-1)).toBe(429);
  });
});

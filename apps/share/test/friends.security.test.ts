import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { API_ROUTES } from '../src/proxy.js';
import { freshIp, okStatus, raw, shareHeaders, startHarness } from './helpers.js';
import type { Harness } from './helpers.js';

/*
 * M26 friends through the public gateway: two new routes (overview, Minecraft name), the
 * game key in X-Share-Game is checked and forwarded, nothing else gets through. The
 * gateway (Funnel node) still serves only /s/*.
 */

const KEY = 'Grant_key-0001';
const overview = {
  person: 'Max',
  expiresAt: null,
  minecraftName: null,
  games: [{ key: KEY, perms: ['power'], game: okStatus.game, whitelist: 'none', own: false }],
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => {
  h.setCore((req) =>
    req.url.startsWith('/api/share-gateway/friend') ? { body: overview } : { body: okStatus },
  );
});

const ip = () => ({ 'x-forwarded-for': freshIp() });

describe('friend routes on the gateway', () => {
  it('the only new routes are the friend overview and the Minecraft name', () => {
    expect(API_ROUTES.filter((r) => r.friend).map((r) => `${r.method} ${r.name}`)).toEqual([
      'GET friend',
      'POST friend/minecraft',
      // M38 Freunde-Portal (portal.security.test.ts)
      'GET friend/portal',
      // M39 Teil 2: redeem an invitation (invites.security.test.ts)
      'POST friend/invite',
      // M26b: own game servers (friend-create.security.test.ts)
      'GET friend/create',
      'POST friend/create',
      // M44: own password from the personal link, logout (accounts.security.test.ts)
      'POST account/setup',
      'POST account/logout',
      'GET account/servers',
      'POST account/servers',
      'POST account/servers/remove',
    ]);
  });

  it('GET /s/api/friend goes to /api/share-gateway/friend, strict answer', async () => {
    const r = await raw(h.url, '/s/api/friend', { headers: shareHeaders(ip()) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual(overview);
    expect(h.coreRequests.at(-1)?.url).toBe('/api/share-gateway/friend');
    expect(h.coreRequests.at(-1)?.headers['x-share-game']).toBeUndefined();
  });

  it('an extra field or a tailnet address in the overview is refused (502)', async () => {
    h.setCore(() => ({ body: { ...overview, serverId: 'abc' } }));
    expect((await raw(h.url, '/s/api/friend', { headers: shareHeaders(ip()) })).status).toBe(502);
    h.setCore(() => ({
      body: {
        ...overview,
        games: [{ ...overview.games[0], game: { ...okStatus.game, address: '100.64.1.2:25565' } }],
      },
    }));
    expect((await raw(h.url, '/s/api/friend', { headers: shareHeaders(ip()) })).status).toBe(502);
  });

  it('X-Share-Game is forwarded for game routes when well formed, else 400 before the core', async () => {
    const ok = await raw(h.url, '/s/api/status', {
      headers: shareHeaders({ ...ip(), 'x-share-game': KEY }),
    });
    expect(ok.status).toBe(200);
    expect(h.coreRequests.at(-1)?.headers['x-share-game']).toBe(KEY);
    const before = h.coreRequests.length;
    for (const bad of ['../x', 'a', 'x'.repeat(65), 'a b c d e f']) {
      const r = await raw(h.url, '/s/api/status', {
        headers: shareHeaders({ ...ip(), 'x-share-game': bad }),
      });
      expect(r.status, bad).toBe(400);
    }
    // Friend-level routes never take a game key.
    const fr = await raw(h.url, '/s/api/friend', {
      headers: shareHeaders({ ...ip(), 'x-share-game': KEY }),
    });
    expect(fr.status).toBe(400);
    expect(h.coreRequests.length).toBe(before);
  });

  it('Minecraft name: only [A-Za-z0-9_]{3,16} reaches the core', async () => {
    const before = h.coreRequests.length;
    for (const player of ['ab', 'Max Mustermann', 'x;op', 'a'.repeat(17)]) {
      const r = await raw(h.url, '/s/api/friend/minecraft', {
        method: 'POST',
        headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
        body: JSON.stringify({ player }),
      });
      expect(r.status, player).toBe(400);
    }
    expect(h.coreRequests.length).toBe(before);
    const ok = await raw(h.url, '/s/api/friend/minecraft', {
      method: 'POST',
      headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
      body: JSON.stringify({ player: 'Max_123', extra: 1 }),
    });
    expect(ok.status).toBe(400);
    const good = await raw(h.url, '/s/api/friend/minecraft', {
      method: 'POST',
      headers: shareHeaders({ ...ip(), 'content-type': 'application/json' }),
      body: JSON.stringify({ player: 'Max_123' }),
    });
    expect(good.status).toBe(200);
    expect(h.coreRequests.at(-1)?.url).toBe('/api/share-gateway/friend/minecraft');
    expect(h.coreRequests.at(-1)?.body).toBe('{"player":"Max_123"}');
  });

  it.each([
    '/s/api/friend/',
    '/s/api/friend/x',
    '/s/api/friends',
    '/api/friends',
    '/api/share-setup',
    '/api/share-gateway/friend',
  ])('GET %s -> 404, core not called', async (p) => {
    const before = h.coreRequests.length;
    const r = await raw(h.url, p, { headers: shareHeaders(ip()) });
    expect(r.status).toBe(404);
    expect(h.coreRequests.length).toBe(before);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findRoute } from '../src/proxy.js';
import { freshIp, okStatus, raw, shareHeaders, startHarness } from './helpers.js';
import type { Harness } from './helpers.js';

/*
 * M38 Freunde-Portal through the public gateway: one GET route, friend level (no game
 * key), strict answer: an extra field or an address of the tailnet is refused.
 */

const portal = {
  person: 'Max',
  account: { username: 'max', roleId: 'friend', role: 'Freund', servers: 1 },
  expiresAt: null,
  minecraftName: null,
  games: [
    { key: 'Grant_key-0001', perms: ['power'], game: okStatus.game, whitelist: 'none', own: true },
  ],
  quota: { maxServers: 1, usedServers: 1, maxRamGb: 4, usedRamGb: 4 },
  print: null,
  projects: [
    {
      name: 'blog',
      status: 'up',
      statusText: 'Läuft',
      url: 'https://blog.example.org/',
      expiresAt: null,
    },
  ],
  invitations: [],
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => {
  h.setCore(() => ({ body: portal }));
});

const ip = () => ({ 'x-forwarded-for': freshIp() });

describe('friend portal on the gateway', () => {
  it('GET only, friend level, forwarded to /api/share-gateway/friend/portal', async () => {
    expect(findRoute('GET', '/s/api/friend/portal')?.friend).toBe(true);
    expect(findRoute('POST', '/s/api/friend/portal')).toBeUndefined();
    const r = await raw(h.url, '/s/api/friend/portal', { headers: shareHeaders(ip()) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual(portal);
    expect(h.coreRequests.at(-1)?.url).toBe('/api/share-gateway/friend/portal');
    expect(h.coreRequests.at(-1)?.headers['x-share-game']).toBeUndefined();
  });

  it('a game key or a query is refused before the core', async () => {
    const before = h.coreRequests.length;
    const g = await raw(h.url, '/s/api/friend/portal', {
      headers: shareHeaders({ ...ip(), 'x-share-game': 'Grant_key-0001' }),
    });
    expect(g.status).toBe(400);
    const q = await raw(h.url, '/s/api/friend/portal?all=1', { headers: shareHeaders(ip()) });
    expect(q.status).toBe(400);
    expect(h.coreRequests.length).toBe(before);
  });

  it.each([
    ['an extra field', { ...portal, friends: ['Lena'] }],
    [
      'a tailnet address in a project link',
      { ...portal, projects: [{ ...portal.projects[0], url: 'http://100.64.1.2:21000' }] },
    ],
    [
      'a MagicDNS name',
      { ...portal, projects: [{ ...portal.projects[0], url: 'https://blog.tail1234.ts.net/' }] },
    ],
    ['a server id in a game', { ...portal, games: [{ ...portal.games[0], serverId: 'abc' }] }],
    ['a server id in the quota', { ...portal, quota: { ...portal.quota, serverIds: ['abc'] } }],
  ])('%s in the answer is refused (502)', async (_what, body) => {
    h.setCore(() => ({ body }));
    const r = await raw(h.url, '/s/api/friend/portal', { headers: shareHeaders(ip()) });
    expect(r.status).toBe(502);
    expect(r.body).not.toContain('Lena');
    expect(r.body).not.toContain('100.64');
  });
});

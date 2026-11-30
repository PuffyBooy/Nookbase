import { describe, expect, it } from 'vitest';
import { request, type Fetch } from './api.js';
import { isFriendOverview, wantsMinecraftName, type FriendOverview } from './logic.js';

/* M26: a friend's link on the share page (overview, game key header). */

const TOKEN = 'T'.repeat(43);
const game = {
  name: 'survival',
  game: 'Minecraft Java',
  version: '1.21.4',
  status: 'ok' as const,
  statusText: 'Läuft',
  address: null,
  players: null,
  whitelist: true,
  sleeping: false,
};
const entry: FriendOverview['games'][number] = {
  key: 'Grant_key-0001',
  perms: ['power'],
  game,
  whitelist: 'none',
  own: false,
};
const overview: FriendOverview = {
  person: 'Max',
  expiresAt: null,
  minecraftName: null,
  games: [entry],
};

describe('friend overview', () => {
  it('guard accepts the overview and refuses junk', () => {
    expect(isFriendOverview(overview)).toBe(true);
    expect(isFriendOverview({ ...overview, games: [{ ...overview.games[0], key: 1 }] })).toBe(
      false,
    );
    expect(
      isFriendOverview({ ...overview, games: [{ ...overview.games[0], whitelist: 'maybe' }] }),
    ).toBe(false);
    expect(
      isFriendOverview({ ...overview, games: [{ ...overview.games[0], perms: ['root'] }] }),
    ).toBe(false);
    expect(isFriendOverview(null)).toBe(false);
  });

  it('asks for the Minecraft name only with a whitelist right on a Minecraft game', () => {
    expect(wantsMinecraftName(overview)).toBe(false);
    const withReq: FriendOverview = {
      ...overview,
      games: [{ ...entry, perms: ['power', 'whitelist_request'] }],
    };
    expect(wantsMinecraftName(withReq)).toBe(true);
    const valheim: FriendOverview = {
      ...withReq,
      games: [
        { ...entry, perms: ['power', 'whitelist_request'], game: { ...game, whitelist: false } },
      ],
    };
    expect(wantsMinecraftName(valheim)).toBe(false);
  });

  it('the game key goes only into X-Share-Game, never into the URL', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f: Fetch = (url, init) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{"output":"x"}', { status: 200 }));
    };
    await request(
      { token: TOKEN, pin: null, game: 'Grant_key-0001' },
      { path: '/s/api/status', guard: (x): x is unknown => x !== undefined },
      f,
    );
    const h = calls[0]?.init.headers as Record<string, string>;
    expect(h['X-Share-Game']).toBe('Grant_key-0001');
    expect(calls[0]?.url).toBe('/s/api/status');
    await request(
      { token: TOKEN, pin: null },
      { path: '/s/api/friend', guard: (x): x is unknown => x !== undefined },
      f,
    );
    expect((calls[1]?.init.headers as Record<string, string>)['X-Share-Game']).toBeUndefined();
  });
});

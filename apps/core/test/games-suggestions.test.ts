import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  gameSuggestionsResponseSchema,
  suggestionListResponseSchema,
  type GameSuggestionsResponse,
} from '@hz/shared';
import { localTime } from '../src/calendar.js';
import { gameMods, gamePlayerHours, gameServers } from '../src/db/schema.js';
import { neededRamGb, newerVersion } from '../src/games/suggestions.js';
import type { WsClient } from './agent-helpers.js';
import {
  gameRequest,
  readyGame,
  REPO_TEMPLATES,
  tick,
  withGames,
  type GameSetup,
} from './games-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** 7 days of hour buckets: players only in the evening (18–22 local), `peak` at most. */
function simulateWeek(s: GameSetup, gameId: string, peak: number): void {
  const db = s.t.db.db;
  const now = s.t.clock.t;
  const base = Math.floor(now / HOUR) * HOUR;
  // Only the simulated week counts (not the polls of the test setup).
  db.delete(gamePlayerHours).where(eq(gamePlayerHours.gameId, gameId)).run();
  for (let k = 1; k < 7 * 24; k++) {
    const hourTs = base - k * HOUR;
    const h = localTime(hourTs).hour;
    const p = h >= 18 && h <= 22 ? peak : 0;
    db.insert(gamePlayerHours)
      .values({ gameId, hourTs, samples: 2, playersSum: p * 2, peak: p, peakAt: hourTs })
      .run();
  }
  db.update(gameServers)
    .set({ createdAt: now - 8 * DAY })
    .where(eq(gameServers.id, gameId))
    .run();
}

async function suggestions(s: GameSetup, id: string): Promise<GameSuggestionsResponse> {
  const res = await gameRequest(s, 'GET', `/api/games/${id}/suggestions`);
  expect(res.statusCode).toBe(200);
  return gameSuggestionsResponseSchema.parse(res.json());
}

const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });

describe('game suggestions, stage 1 (M24)', () => {
  it('acceptance: RAM down and sleep come from the simulated statistics', async () => {
    const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
    t = s.t;
    const g = await readyGame(s, { values: { MEMORY: '8G' } });
    simulateWeek(s, g.id, 2);
    const r = await suggestions(s, g.id);
    const ram = r.suggestions.find((x) => x.ruleId === 'game.ram.down');
    expect(ram).toMatchObject({
      area: 'game',
      severity: 'info',
      title: '4 GB reichen, 8 GB belegt',
      action: { type: 'game.setRam', params: { gameId: g.id, memory: '4G' } },
    });
    expect(ram?.evidence).toContain('Spitze in 7 Tagen: 2 Spieler');
    const sleep = r.suggestions.find((x) => x.ruleId === 'game.sleep.shorter');
    expect(sleep).toMatchObject({
      title: 'Schlaf nach 5 statt 15 Min',
      action: { type: 'game.setSleep', params: { gameId: g.id, autoStopMinutes: 5 } },
    });
    expect(sleep?.evidence[0]).toBe('Kein Spieler in 7 Tagen zwischen 23:00–18:00');
    const schedule = r.suggestions.find((x) => x.ruleId === 'game.schedule');
    expect(schedule?.title).toBe('Neustart und Backup um 04:00 planen');
    expect(schedule?.action).toBeNull();
    // The same suggestions are on /api/suggestions (area game) and apply like any other.
    const all = suggestionListResponseSchema.parse(
      (await gameRequest(s, 'GET', '/api/suggestions')).json(),
    ).suggestions;
    expect(all.find((x) => x.id === sleep?.id)).toMatchObject({ area: 'game', source: 'rule' });
    const pv = await gameRequest(s, 'GET', `/api/suggestions/${sleep?.id ?? ''}/preview`);
    expect(pv.statusCode, pv.body).toBe(200);
    expect(pv.json()).toMatchObject({
      actionType: 'game.setSleep',
      method: 'PUT',
      path: `/api/games/${g.id}`,
      stepUp: false,
      changes: [{ before: 'nach 15 Min ohne Spieler', after: 'nach 5 Min ohne Spieler' }],
    });
    const ap = await gameRequest(s, 'POST', `/api/suggestions/${sleep?.id ?? ''}/apply`, {});
    expect(ap.statusCode, ap.body).toBe(200);
    expect(s.t.app.hzCore.games.summary(g.id)?.autoStopMinutes).toBe(5);
    // Dismissed on the Vorschläge page: the game tab shows the same state.
    await gameRequest(s, 'POST', `/api/suggestions/${ram?.id ?? ''}/dismiss`, {});
    const again = await suggestions(s, g.id);
    expect(again.suggestions.find((x) => x.id === ram?.id)?.state).toBe('dismissed');
  });

  it('TPS drops with 6 players: raise RAM, within the M10 reserve', async () => {
    const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
    t = s.t;
    const g = await readyGame(s, { values: { MEMORY: '4G' } });
    s.behaviour.status = {
      online: true,
      players: { online: 6, max: 20, names: ['a', 'b', 'c', 'd', 'e', 'f'] },
      version: 'Paper 1.21.4',
      tps: 14.2,
    };
    await tick(s, 30_000);
    simulateWeek(s, g.id, 6);
    const r = await suggestions(s, g.id);
    const up = r.suggestions.find((x) => x.ruleId === 'game.ram.up');
    expect(up).toMatchObject({
      severity: 'warn',
      title: 'TPS fällt bei 6 Spielern, auf 6 GB erhöhen',
      action: { type: 'game.setRam', params: { memory: '6G' } },
    });
    expect(up?.evidence).toContain('TPS jetzt: 14,2 bei 6 Spielern');
  });

  it('too little data: rules are skipped with a reason, no suggestions invented', async () => {
    const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
    t = s.t;
    const g = await readyGame(s);
    const r = await suggestions(s, g.id);
    // Only the stage-1 backup rule (it needs no statistics) may speak.
    expect(r.suggestions.filter((x) => x.ruleId !== 'game.no-backup')).toEqual([]);
    expect(r.skipped.map((x) => x.rule)).toEqual(
      expect.arrayContaining(['ram', 'sleep', 'schedule']),
    );
    expect(r.skipped[0]?.reason).toMatch(/Zu wenig Statistik/);
  });

  it('Fabric: version only when every mod has one; performance mods', async () => {
    const calls: string[] = [];
    const s = await withGames(clients, {
      templatesDir: REPO_TEMPLATES,
      gameFetch: async (url) => {
        calls.push(url);
        const u = new URL(url);
        if (u.host !== 'api.modrinth.com') throw new Error('foreign host');
        if (u.pathname === '/v2/tag/game_version') {
          return json([
            { version: '1.21.5', version_type: 'release', date: '2026-06-01T00:00:00Z' },
            { version: '1.21.6-pre1', version_type: 'snapshot', date: '2026-07-01T00:00:00Z' },
            { version: '1.21.4', version_type: 'release', date: '2025-12-01T00:00:00Z' },
          ]);
        }
        if (u.pathname === '/v2/project/AbCd1234/version') return json([]);
        return new Response('', { status: 404 });
      },
    });
    t = s.t;
    const g = await readyGame(s, { values: { TYPE: 'FABRIC', VERSION: '1.21.4' } });
    s.t.db.db
      .insert(gameMods)
      .values({
        gameId: g.id,
        fileName: 'cool.jar',
        projectId: 'AbCd1234',
        title: 'Cool Mod',
        installedAt: s.t.clock.t,
      })
      .run();
    const r = await suggestions(s, g.id);
    const outdated = r.suggestions.find((x) => x.ruleId === 'game.mods.outdated');
    expect(outdated?.title).toBe('1 Mods noch ohne Version für 1.21.5');
    expect(outdated?.why).toContain('Cool Mod');
    expect(r.suggestions.find((x) => x.ruleId === 'game.version')).toBeUndefined();
    const perf = r.suggestions.filter((x) => x.ruleId === 'game.mods.perf');
    expect(perf.map((p) => p.action)).toEqual(
      expect.arrayContaining([
        {
          type: 'game.installMod',
          params: { gameId: g.id, projectId: 'lithium', title: 'Lithium' },
        },
        {
          type: 'game.installMod',
          params: { gameId: g.id, projectId: 'ferrite-core', title: 'FerriteCore' },
        },
      ]),
    );
    for (const c of calls) expect(new URL(c).host).toBe('api.modrinth.com');
  });

  it('a performance mod installs by slug, resolved to the Modrinth id', async () => {
    const calls: string[] = [];
    const SHA = 'b'.repeat(128);
    const s = await withGames(clients, {
      templatesDir: REPO_TEMPLATES,
      gameFetch: async (url) => {
        calls.push(url);
        const u = new URL(url);
        if (u.host !== 'api.modrinth.com') throw new Error('foreign host');
        if (u.pathname === '/v2/project/lithium') {
          return json({ id: 'LiTh1234', slug: 'lithium', title: 'Lithium' });
        }
        if (u.pathname === '/v2/project/LiTh1234/version') {
          return json([
            {
              id: 'v1',
              project_id: 'LiTh1234',
              date_published: '2026-01-01T00:00:00Z',
              files: [
                {
                  url: 'https://cdn.modrinth.com/data/LiTh1234/versions/Ver12345/lithium-1.jar',
                  filename: 'lithium-1.jar',
                  primary: true,
                  size: 1000,
                  hashes: { sha512: SHA },
                },
              ],
            },
          ]);
        }
        return new Response('', { status: 404 });
      },
    });
    t = s.t;
    const g = await readyGame(s, { values: { TYPE: 'FABRIC', VERSION: '1.21.4' } });
    const res = await gameRequest(s, 'POST', `/api/games/${g.id}/mods`, { projectId: 'lithium' });
    expect(res.statusCode).toBe(200);
    const row = s.t.db.db.select().from(gameMods).where(eq(gameMods.gameId, g.id)).get();
    expect(row).toMatchObject({ projectId: 'LiTh1234', title: 'Lithium' });
    expect(calls.some((c) => c.includes('/project/LiTh1234/version'))).toBe(true);
    // Installed: no Lithium suggestion any more.
    const r = await suggestions(s, g.id);
    expect(r.suggestions.some((x) => x.title === 'Lithium installieren')).toBe(false);
    expect(
      (await gameRequest(s, 'POST', `/api/games/${g.id}/mods`, { projectId: '../x' })).statusCode,
    ).toBe(400);
  });

  it('helpers', () => {
    expect(neededRamGb(4, 2)).toBe(4);
    expect(neededRamGb(4, 6)).toBe(6);
    expect(newerVersion('1.21.10', '1.21.9')).toBe(true);
    expect(newerVersion('1.21', '1.21.0')).toBe(false);
  });
});

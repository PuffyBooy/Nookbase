import { afterEach, describe, expect, it } from 'vitest';
import {
  catalogResponseSchema,
  gameResponseSchema,
  ramAdviceResponseSchema,
  ruleRamGb,
  worldListResponseSchema,
} from '@hz/shared';
import { stepUp, type WsClient } from './agent-helpers.js';
import {
  createGame,
  gameRequest,
  readyGame,
  REPO_TEMPLATES,
  rpcsOf,
  tick,
  withGames,
  type GameSetup,
} from './games-helpers.js';
import type { TestApp } from './helpers.js';
import { createShare, friend } from './share-helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup() {
  const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
  t = s.t;
  return s;
}

const lastCompose = (s: GameSetup): string => {
  const w = rpcsOf(s, 'compose.write').at(-1);
  return String((w?.params as { files: Record<string, string> }).files['compose.yml']);
};

describe('M27 catalog and presets', () => {
  it('catalog: every template with players, RAM, presets and where it runs', async () => {
    const s = await setup();
    const res = await gameRequest(s, 'GET', '/api/games/catalog');
    expect(res.statusCode, res.body).toBe(200);
    const c = catalogResponseSchema.parse(res.json());
    expect(c.entries).toHaveLength(13);
    expect(c.azure).toBe(false);
    const mc = c.entries.find((e) => e.id === 'minecraft-java');
    expect(mc).toMatchObject({ players: 10, ramRecommendedGb: 6, mods: true, worlds: true });
    expect(mc?.presets.map((p) => p.id)).toEqual([
      'survival-freunde',
      'kreativ',
      'modded-neoforge',
      'modded-fabric',
    ]);
    expect(mc?.presets[0]?.backupText).toBe('Backup täglich 04:00');
    expect(mc?.placements[0]).toMatchObject({ kind: 'server', serverId: s.serverId });
    expect(mc?.runsOn.length).toBe(1);
    const valheim = c.entries.find((e) => e.id === 'valheim');
    expect(valheim?.presets.map((p) => p.name)).toEqual(['Entspannt', 'Normal', 'Hardcore']);
  });

  it('acceptance: the NeoForge profile creates a server that starts', async () => {
    const s = await setup();
    const c = catalogResponseSchema.parse(
      (await gameRequest(s, 'GET', '/api/games/catalog')).json(),
    );
    const preset = c.entries
      .find((e) => e.id === 'minecraft-java')
      ?.presets.find((p) => p.id === 'modded-neoforge');
    expect(preset).toBeDefined();
    const res = await createGame(s, {
      name: 'modded',
      values: preset?.values ?? {},
      autoStopMinutes: preset?.autoStopMinutes ?? 15,
    });
    expect(res.statusCode, res.body).toBe(202);
    const { game } = gameResponseSchema.parse(res.json());
    const apply = await gameRequest(s, 'POST', `/api/games/${game.id}/preset`, {
      presetId: 'modded-neoforge',
    });
    expect(apply.statusCode, apply.body).toBe(200);
    await s.t.app.hzCore.games.idle();
    await tick(s, 5_000);
    expect(s.t.app.hzCore.games.summary(game.id)?.status).toBe('ok');
    expect(lastCompose(s)).toContain('TYPE: "NEOFORGE"');
    expect(lastCompose(s)).toContain('VERSION: "1.21.1"');
    expect(lastCompose(s)).toContain('mem_limit: "8G"');
    const sched = await gameRequest(s, 'GET', `/api/games/${game.id}/schedules`);
    expect(sched.json<{ schedules: unknown[] }>().schedules).toEqual([
      { kind: 'backup', days: [1, 2, 3, 4, 5, 6, 7], time: '04:30', enabled: true },
    ]);
  });

  it('RAM advice by fixed rules; AI only when asked and available', async () => {
    const s = await setup();
    const res = await gameRequest(s, 'POST', '/api/games/catalog/ram', {
      templateId: 'minecraft-java',
      players: 25,
      mods: 60,
      useAi: true,
    });
    expect(res.statusCode, res.body).toBe(200);
    const r = ramAdviceResponseSchema.parse(res.json());
    expect(r).toMatchObject({ usedAi: false, aiAvailable: false, ramGb: 12 });
    expect(r.text).toContain('Empfohlen 6 GB');
    expect(
      ruleRamGb({
        recommendedGb: 6,
        typicalPlayers: 10,
        players: 10,
        mods: 0,
        options: ['4G', '6G', '8G'],
      }),
    ).toEqual({ ramGb: 6, text: 'Empfohlen 6 GB: 6 GB.' });
    expect(
      ruleRamGb({
        recommendedGb: 6,
        typicalPlayers: 10,
        players: 50,
        mods: 200,
        options: ['4G', '8G'],
      }).text,
    ).toContain('Mehr bietet die Vorlage nicht');
  });

  it('module gate: with games off the M27 routes are gone', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const off = await gameRequest(s, 'PUT', '/api/settings/modules', { games: false });
    expect(off.statusCode, off.body).toBe(200);
    for (const url of ['/api/games/catalog', '/api/games/curseforge']) {
      const res = await gameRequest(s, 'GET', url);
      expect(res.statusCode, url).toBe(404);
    }
  });
});

describe('M27 worlds', () => {
  it('acceptance: create, switch (stop, backup, LEVEL, start) and download the active world over the link', async () => {
    const s = await setup();
    const g = await readyGame(s);
    let res = await gameRequest(s, 'GET', `/api/games/${g.id}/worlds`);
    let list = worldListResponseSchema.parse(res.json());
    expect(list.worlds.map((w) => [w.name, w.active])).toEqual([['world', true]]);
    res = await gameRequest(s, 'POST', `/api/games/${g.id}/worlds`, {
      name: 'insel',
      label: 'Insel',
      seed: '12345',
      type: 'large_biomes',
    });
    expect(res.statusCode, res.body).toBe(200);
    const backups = rpcsOf(s, 'game.backup').length;
    res = await gameRequest(s, 'POST', `/api/games/${g.id}/worlds/insel/activate`);
    expect(res.statusCode, res.body).toBe(202);
    await s.t.app.hzCore.gamePlus.worlds.idle();
    await s.t.app.hzCore.games.idle();
    list = worldListResponseSchema.parse(
      (await gameRequest(s, 'GET', `/api/games/${g.id}/worlds`)).json(),
    );
    expect(list.job).toEqual({ state: 'ok', step: 'Insel ist aktiv.' });
    expect(list.worlds.find((w) => w.active)?.name).toBe('insel');
    expect(rpcsOf(s, 'game.backup').length).toBe(backups + 1);
    const compose = lastCompose(s);
    expect(compose).toContain('LEVEL: "worlds/insel"');
    expect(compose).toContain('SEED: "12345"');
    expect(compose).toContain('LEVEL_TYPE: "minecraft:large_biomes"');
    expect(rpcsOf(s, 'compose.up').length).toBeGreaterThan(1);

    // Friends download the active world (world_download right).
    s.behaviour.exportData = Buffer.from('tar-bytes');
    const share = await createShare(s, g.id, { perms: ['world_download'] });
    const dl = await friend(s, 'GET', 'world', { token: share.token });
    expect(dl.statusCode, dl.body).toBe(200);
    const exp = rpcsOf(s, 'game.export').at(-1);
    expect((exp?.params as { paths: string[] }).paths).toEqual([
      'worlds/insel',
      'worlds/insel_nether',
      'worlds/insel_the_end',
    ]);
  });

  it('a stopped game switches worlds without being started', async () => {
    const s = await setup();
    const g = await readyGame(s);
    await gameRequest(s, 'POST', `/api/games/${g.id}/stop`);
    await gameRequest(s, 'POST', `/api/games/${g.id}/worlds`, { name: 'insel', label: 'Insel' });
    const ups = rpcsOf(s, 'compose.up').length;
    const backups = rpcsOf(s, 'game.backup').length;
    const res = await gameRequest(s, 'POST', `/api/games/${g.id}/worlds/insel/activate`);
    expect(res.statusCode, res.body).toBe(202);
    await s.t.app.hzCore.gamePlus.worlds.idle();
    await s.t.app.hzCore.games.idle();
    const list = worldListResponseSchema.parse(
      (await gameRequest(s, 'GET', `/api/games/${g.id}/worlds`)).json(),
    );
    expect(list.job).toEqual({
      state: 'ok',
      step: 'Insel ist aktiv und lädt beim nächsten Start.',
    });
    expect(list.worlds.find((w) => w.active)?.name).toBe('insel');
    expect(rpcsOf(s, 'game.backup').length).toBe(backups + 1);
    // update rewrites compose (compose.up only if it ran) but never starts the server.
    expect(s.t.app.hzCore.games.isRunning(g.id)).toBe(false);
    expect(rpcsOf(s, 'compose.up').length).toBe(ups);
  });

  it('delete: step-up, typed name, never the active or the main world', async () => {
    const s = await setup();
    const g = await readyGame(s);
    await gameRequest(s, 'POST', `/api/games/${g.id}/worlds`, { name: 'alt', label: 'Alt' });
    const del = (world: string, confirmName: string) =>
      gameRequest(s, 'DELETE', `/api/games/${g.id}/worlds/${world}`, { confirmName });
    expect((await del('alt', 'alt')).statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    expect((await del('alt', 'falsch')).statusCode).toBe(400);
    expect((await del('world', 'world')).statusCode).toBe(409);
    const res = await del('alt', 'alt');
    expect(res.statusCode, res.body).toBe(200);
    expect(rpcsOf(s, 'game.world.remove').map((r) => r.params)).toEqual([
      { gameId: g.name, world: 'alt' },
    ]);
    expect(worldListResponseSchema.parse(res.json()).worlds.map((w) => w.name)).toEqual(['world']);
    // Path tricks never reach the agent.
    for (const bad of ['..', '..%2f..', 'A', 'x'.repeat(40)]) {
      const r = await del(bad, bad);
      expect([400, 404], bad).toContain(r.statusCode);
    }
    expect(rpcsOf(s, 'game.world.remove')).toHaveLength(1);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import {
  gameSettingsResponseSchema,
  gameSettingsUpdateResponseSchema,
  gameTemplateSchema,
} from '@hz/shared';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { auditLog } from '../src/db/schema.js';
import { gameruleOutput, liveCommand, minecraftVersionOf } from '../src/games/settings.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import {
  gameRequest,
  readyGame,
  REPO_TEMPLATES,
  rpcsOf,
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

const MC = gameTemplateSchema.parse(
  JSON.parse(readFileSync(path.join(REPO_TEMPLATES, 'minecraft-java', 'template.json'), 'utf8')),
);
/** Every RCON command the settings path may send for Minecraft (template commands + reads). */
const ALLOWED_RCON = new RegExp(
  `^(?:${[
    ...(MC.settings ?? []).flatMap((s) =>
      s.live === 'restart' ? [] : [s.live.rcon.replace('{value}', '[A-Za-z0-9_.-]{1,20}')],
    ),
    ...(MC.settings ?? []).flatMap((s) =>
      s.target.kind === 'gamerule'
        ? [s.target.rule, s.target.modernRule].flatMap((n) =>
            n === null ? [] : [`gamerule ${n}`, `gamerule ${n} [A-Za-z0-9_.-]{1,20}`],
          )
        : [],
    ),
    // From the game itself (status poll, sleep, backups), not from this path:
    'tps',
    'list',
    'save-off',
    'save-on',
    'save-all flush',
  ].join('|')})$`,
);

async function setup(): Promise<GameSetup> {
  const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
  t = s.t;
  s.behaviour.rconAnswer = (cmd) => {
    const m = /^gamerule (\w+)$/.exec(cmd);
    if (m)
      return `Gamerule ${m[1]} is currently set to: ${m[1] === 'keepInventory' ? 'false' : 'true'}`;
    return `ran ${cmd}`;
  };
  return s;
}

const put = (s: GameSetup, id: string, values: Record<string, unknown>) =>
  gameRequest(s, 'PUT', `/api/games/${id}/settings`, { values });

describe('game settings (M24)', () => {
  it('no session: 401 on every settings and suggestions route', async () => {
    const s = await setup();
    const g = await readyGame(s);
    for (const [method, url] of [
      ['GET', `/api/games/${g.id}/settings`],
      ['PUT', `/api/games/${g.id}/settings`],
      ['GET', `/api/games/${g.id}/suggestions`],
    ] as const) {
      const res = await s.t.app.inject({
        method,
        url,
        ...(method === 'PUT' ? { payload: { values: { difficulty: 'hard' } } } : {}),
      });
      expect(res.statusCode).toBe(401);
    }
    expect(rpcsOf(s, 'game.config.set')).toHaveLength(0);
  });

  it('acceptance: difficulty changes live over RCON, view-distance waits for a restart', async () => {
    const s = await setup();
    const g = await readyGame(s);
    s.behaviour.config.set(
      g.name,
      new Map([
        ['difficulty', 'easy'],
        ['view-distance', '10'],
      ]),
    );

    const view = gameSettingsResponseSchema.parse(
      (await gameRequest(s, 'GET', `/api/games/${g.id}/settings`)).json(),
    );
    const diff = view.settings.find((v) => v.setting.key === 'difficulty');
    expect(diff).toMatchObject({ value: 'easy', source: 'file', liveNow: true, pending: false });
    expect(view.settings.find((v) => v.setting.key === 'keepInventory')).toMatchObject({
      value: false,
      source: 'rcon',
    });
    expect(view.settings.find((v) => v.setting.key === 'view-distance')?.liveNow).toBe(false);

    const r1 = await put(s, g.id, { difficulty: 'hard' });
    expect(r1.statusCode).toBe(200);
    const b1 = gameSettingsUpdateResponseSchema.parse(r1.json());
    expect(b1.results).toEqual([{ key: 'difficulty', applied: 'live', note: 'Sofort aktiv' }]);
    expect(rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command)).toContain(
      'difficulty hard',
    );
    expect(s.behaviour.config.get(g.name)?.get('difficulty')).toBe('hard');
    expect(b1.view.restartNeeded).toBe(false);

    const rconBefore = rpcsOf(s, 'game.rcon').length;
    const r2 = await put(s, g.id, { 'view-distance': 8 });
    const b2 = gameSettingsUpdateResponseSchema.parse(r2.json());
    expect(b2.results[0]).toMatchObject({ key: 'view-distance', applied: 'restart' });
    expect(b2.results[0]?.note).toMatch(/wirkt nach Neustart/);
    expect(rpcsOf(s, 'game.rcon').length).toBe(rconBefore);
    expect(b2.view.settings.find((v) => v.setting.key === 'view-distance')).toMatchObject({
      value: 8,
      pending: true,
    });
    expect(b2.view.restartNeeded).toBe(true);

    // The restart button clears "wirkt nach Neustart" (container.restart: no env change).
    expect((await gameRequest(s, 'POST', `/api/games/${g.id}/restart`)).statusCode).toBe(200);
    expect(rpcsOf(s, 'container.restart')).toHaveLength(1);
    const after = gameSettingsResponseSchema.parse(
      (await gameRequest(s, 'GET', `/api/games/${g.id}/settings`)).json(),
    );
    expect(after.restartNeeded).toBe(false);
    expect(after.settings.every((v) => !v.pending)).toBe(true);

    const audit = s.t.db.db.select().from(auditLog).all();
    expect(audit.filter((a) => a.action === 'game.settings_changed')).toHaveLength(2);
  });

  it('game rules go live only, with the fixed command', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const res = await put(s, g.id, { keepInventory: true, playersSleepingPercentage: 50 });
    expect(res.statusCode).toBe(200);
    const cmds = rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command);
    expect(cmds).toContain('gamerule keepInventory true');
    expect(cmds).toContain('gamerule playersSleepingPercentage 50');
    expect(rpcsOf(s, 'game.config.set')).toHaveLength(0);
  });

  it('Minecraft 1.21.11+ and unknown versions use the snake_case game rule names', async () => {
    const s = await setup();
    const g = await readyGame(s, { values: { VERSION: '1.21.11' } });
    const view = gameSettingsResponseSchema.parse(
      (await gameRequest(s, 'GET', `/api/games/${g.id}/settings`)).json(),
    );
    const reads = rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command);
    expect(reads).toContain('gamerule keep_inventory');
    expect(reads).toContain('gamerule advance_time');
    expect(reads).not.toContain('gamerule keepInventory');
    expect(view.settings.find((v) => v.setting.key === 'doFireTick')?.unavailable).toMatch(
      /nicht mehr/,
    );
    expect((await put(s, g.id, { keepInventory: true, doDaylightCycle: false })).statusCode).toBe(
      200,
    );
    const cmds = rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command);
    expect(cmds).toContain('gamerule keep_inventory true');
    expect(cmds).toContain('gamerule advance_time false');
    expect(cmds.some((c) => /keepInventory|doDaylightCycle/.test(c))).toBe(false);
    const before = cmds.length;
    expect((await put(s, g.id, { doFireTick: false })).statusCode).toBe(409);
    expect(rpcsOf(s, 'game.rcon').length).toBe(before);
  });

  it('game rules of a stopped game: 409, nothing sent', async () => {
    const s = await setup();
    const g = await readyGame(s);
    expect((await gameRequest(s, 'POST', `/api/games/${g.id}/stop`)).statusCode).toBe(200);
    const before = rpcsOf(s, 'game.rcon').length;
    const res = await put(s, g.id, { keepInventory: true });
    expect(res.statusCode).toBe(409);
    expect(rpcsOf(s, 'game.rcon').length).toBe(before);
    // A file setting of a stopped game is saved for the next start.
    const r2 = gameSettingsUpdateResponseSchema.parse((await put(s, g.id, { pvp: false })).json());
    expect(r2.results[0]).toMatchObject({ applied: 'restart' });
    expect(r2.results[0]?.note).toMatch(/nächsten Start/);
  });

  it.each([
    ['newline', { motd: 'Hallo\nenable-rcon=false' }],
    ['carriage return', { motd: 'Hallo\rx' }],
    ['double quote', { motd: 'say "hi"' }],
    ['single quote', { motd: "it's" }],
    ['semicolon', { motd: 'a;b' }],
    ['backslash', { motd: 'a\\u000ab' }],
    ['select injection', { difficulty: 'hard; op mallory' }],
    ['select newline', { difficulty: 'hard\nop mallory' }],
    ['number as text', { 'view-distance': '8; stop' }],
    ['out of range', { 'view-distance': 99 }],
    ['unknown key', { 'enforce-whitelist': true }],
    ['secret key', { 'rcon.password': 'x' }],
    ['free command', { command: 'op mallory' }],
  ])('refuses %s without touching the agent', async (_name, values) => {
    const s = await setup();
    const g = await readyGame(s);
    const rcon = rpcsOf(s, 'game.rcon').length;
    const res = await put(s, g.id, values);
    expect(res.statusCode).toBe(400);
    expect(rpcsOf(s, 'game.config.set')).toHaveLength(0);
    expect(rpcsOf(s, 'compose.write')).toHaveLength(1);
    expect(rpcsOf(s, 'game.rcon').length).toBe(rcon);
    expect(res.body).not.toContain('mallory');
  });

  it('RCON from this path only ever sends the template commands', async () => {
    const s = await setup();
    const g = await readyGame(s);
    await gameRequest(s, 'GET', `/api/games/${g.id}/settings`);
    for (const values of [
      { difficulty: 'peaceful' },
      { keepInventory: true },
      { doDaylightCycle: false },
      { motd: 'Grüß dich' },
      { 'max-players': 8 },
    ]) {
      expect((await put(s, g.id, values)).statusCode).toBe(200);
    }
    const cmds = rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command);
    expect(cmds.length).toBeGreaterThan(3);
    for (const c of cmds) expect(c).toMatch(ALLOWED_RCON);
    // MOTD is never sent over RCON.
    expect(cmds.some((c) => c.includes('Grüß'))).toBe(false);
  });

  it('whitelist needs step-up; fields apply with a recreate on restart', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const denied = await put(s, g.id, { 'white-list': false });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: 'step_up_required' });
    expect(rpcsOf(s, 'game.rcon').some((r) => /whitelist/.test(String(r.params)))).toBe(false);

    await stepUp(s.t, s.secret, s.cookie);
    const writes = rpcsOf(s, 'compose.write').length;
    const ok = gameSettingsUpdateResponseSchema.parse(
      (await put(s, g.id, { 'white-list': false })).json(),
    );
    expect(ok.results[0]).toMatchObject({ key: 'white-list', applied: 'live' });
    const cmds = rpcsOf(s, 'game.rcon').map((r) => (r.params as { command: string }).command);
    expect(cmds).toContain('whitelist off');
    expect(rpcsOf(s, 'compose.write').length).toBe(writes + 1);
    const compose = (rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> })
      .files['compose.yml'];
    expect(compose).toMatch(/ENABLE_WHITELIST: "?false"?/);

    // max-players: template field, no compose up now, recreate on restart.
    const ups = rpcsOf(s, 'compose.up').length;
    const mp = gameSettingsUpdateResponseSchema.parse(
      (await put(s, g.id, { 'max-players': 6 })).json(),
    );
    expect(mp.results[0]).toMatchObject({ applied: 'restart' });
    expect(rpcsOf(s, 'compose.up').length).toBe(ups);
    expect((await gameRequest(s, 'POST', `/api/games/${g.id}/restart`)).statusCode).toBe(200);
    expect(rpcsOf(s, 'compose.up').length).toBe(ups + 1);
    expect(rpcsOf(s, 'container.restart')).toHaveLength(0);
    const audit = s.t.db.db
      .select()
      .from(auditLog)
      .all()
      .filter((a) => a.action === 'game.settings_changed');
    expect(audit.at(-1)?.detailsJson).toContain('"max-players":6');
  });

  it('MOTD goes into compose (the image would overwrite server.properties on start)', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const res = await put(s, g.id, { motd: 'Hallo Welt!' });
    expect(res.statusCode, res.body).toBe(200);
    expect(rpcsOf(s, 'game.config.set')).toHaveLength(0);
    const compose = (rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> })
      .files['compose.yml'];
    expect(compose).toContain('MOTD: "Hallo Welt!"');
    expect((await put(s, g.id, { motd: 'a" \\n$(x)' })).statusCode).toBe(400);
  });

  it('PUT /games/:id: changing ENABLE_WHITELIST needs step-up like the setting', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const denied = await gameRequest(s, 'PUT', `/api/games/${g.id}`, {
      values: { ENABLE_WHITELIST: false },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: 'step_up_required' });
    // Unchanged (the form sends all values): no step-up.
    const same = await gameRequest(s, 'PUT', `/api/games/${g.id}`, {
      values: { ENABLE_WHITELIST: true, MAX_PLAYERS: 8 },
    });
    expect(same.statusCode, same.body).toBe(200);
    await stepUp(s.t, s.secret, s.cookie);
    const ok = await gameRequest(s, 'PUT', `/api/games/${g.id}`, {
      values: { ENABLE_WHITELIST: false },
    });
    expect(ok.statusCode, ok.body).toBe(200);
  });

  it('game rules already live are audited when a later step fails', async () => {
    const s = await setup();
    const g = await readyGame(s);
    s.behaviour.fail['game.config.set'] = { code: 'failed', message: 'disk full' };
    const res = await put(s, g.id, { keepInventory: true, 'view-distance': 12 });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    const partial = s.t.db.db
      .select()
      .from(auditLog)
      .all()
      .filter((a) => a.action === 'game.settings_partial');
    expect(partial).toHaveLength(1);
    expect(JSON.parse(partial[0]?.detailsJson ?? '{}')).toMatchObject({
      live: ['keepInventory'],
      failed: ['view-distance'],
    });
  });

  it('module games off: 404 for settings and suggestions', async () => {
    const s = await setup();
    const g = await readyGame(s);
    await stepUp(s.t, s.secret, s.cookie);
    s.t.app.hzCore.modules.set({ games: false });
    for (const url of [`/api/games/${g.id}/settings`, `/api/games/${g.id}/suggestions`]) {
      expect((await gameRequest(s, 'GET', url)).statusCode, url).toBe(404);
    }
    expect((await put(s, g.id, { pvp: false })).statusCode).toBe(404);
  });

  it('agent offline: 409, settings without values', async () => {
    const s = await setup();
    const g = await readyGame(s);
    s.agent.ws.terminate();
    await s.t.app.hzCore.games.idle();
    for (let i = 0; i < 50 && s.t.app.hzCore.games.serverOnline(s.serverId); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const res = await put(s, g.id, { pvp: false });
    expect(res.statusCode).toBe(409);
    const view = gameSettingsResponseSchema.parse(
      (await gameRequest(s, 'GET', `/api/games/${g.id}/settings`)).json(),
    );
    expect(view.agentOnline).toBe(false);
    expect(view.settings.find((v) => v.setting.key === 'pvp')?.unavailable).toBe('Agent offline');
  });
});

/** itzg/minecraft-server env var per server.properties key (property-definitions of the image). */
const ITZG_ENV: Record<string, string> = {
  difficulty: 'DIFFICULTY',
  pvp: 'PVP',
  'view-distance': 'VIEW_DISTANCE',
  'simulation-distance': 'SIMULATION_DISTANCE',
  motd: 'MOTD',
  'spawn-protection': 'SPAWN_PROTECTION',
  'allow-flight': 'ALLOW_FLIGHT',
  'allow-nether': 'ALLOW_NETHER',
  'spawn-monsters': 'SPAWN_MONSTERS',
  'spawn-npcs': 'SPAWN_NPCS',
  'spawn-animals': 'SPAWN_ANIMALS',
  gamemode: 'MODE',
  'force-gamemode': 'FORCE_GAMEMODE',
  hardcore: 'HARDCORE',
  'player-idle-timeout': 'PLAYER_IDLE_TIMEOUT',
  'enforce-whitelist': 'ENFORCE_WHITELIST',
};
/** Properties the image writes on every start even without an env var (computed default). */
const IMAGE_DEFAULTED = ['motd'];

describe('minecraft-java: file-written properties survive a restart', () => {
  const compose = readFileSync(path.join(REPO_TEMPLATES, 'minecraft-java', 'compose.yml'), 'utf8');
  const envKeys = new Set([...compose.matchAll(/^\s{6}([A-Z_]+):/gm)].map((m) => m[1]));

  it('no properties key has an env var in compose, none is defaulted by the image', () => {
    const props = (MC.settings ?? []).flatMap((x) =>
      x.target.kind === 'properties' ? [x.target.key] : [],
    );
    expect(props.length).toBeGreaterThan(0);
    for (const key of props) {
      expect(ITZG_ENV[key], key).toBeDefined();
      expect(envKeys.has(ITZG_ENV[key] ?? ''), key).toBe(false);
      expect(IMAGE_DEFAULTED, key).not.toContain(key);
    }
    expect(envKeys.has('OVERRIDE_SERVER_PROPERTIES')).toBe(false);
    expect(envKeys.has('MOTD')).toBe(true);
    expect(MC.settings?.find((x) => x.key === 'motd')?.target).toEqual({
      kind: 'field',
      field: 'MOTD',
    });
  });
});

describe('settings helpers', () => {
  it('liveCommand maps values and never adds anything else', () => {
    const wl = MC.settings?.find((s) => s.key === 'white-list');
    const diff = MC.settings?.find((s) => s.key === 'difficulty');
    if (!wl || !diff) throw new Error('template');
    expect(liveCommand(wl, true)).toBe('whitelist on');
    expect(liveCommand(wl, false)).toBe('whitelist off');
    expect(liveCommand(diff, 'hard')).toBe('difficulty hard');
    expect(liveCommand(diff, 'hard op x')).toBeNull();
  });

  it('picks game rule names by version (unknown = new names)', () => {
    const keep = MC.settings?.find((s) => s.key === 'keepInventory');
    if (!keep) throw new Error('template');
    expect(liveCommand(keep, true, '1.21.10')).toBe('gamerule keepInventory true');
    expect(liveCommand(keep, true, '1.20.1')).toBe('gamerule keepInventory true');
    expect(liveCommand(keep, true, '1.21.11')).toBe('gamerule keep_inventory true');
    expect(liveCommand(keep, true, '26.1')).toBe('gamerule keep_inventory true');
    expect(liveCommand(keep, true, null)).toBe('gamerule keep_inventory true');
    expect(minecraftVersionOf({ VERSION: 'LATEST' }, null)).toBeNull();
    expect(minecraftVersionOf({ VERSION: '1.21.4' }, null)).toBe('1.21.4');
    expect(
      minecraftVersionOf({ VERSION: 'LATEST' }, JSON.stringify({ version: 'Paper 1.21.11' })),
    ).toBe('1.21.11');
  });

  it('parses game rule answers', () => {
    expect(gameruleOutput('Gamerule keepInventory is currently set to: false')).toBe('false');
    expect(gameruleOutput('Gamerule playersSleepingPercentage is currently set to: 50')).toBe('50');
    expect(gameruleOutput('Unknown game rule')).toBeNull();
  });
});

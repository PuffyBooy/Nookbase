import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseRpc, rpcParamsByAction } from '@hz/shared';
import {
  escapeValue,
  gameConfigRead,
  gameConfigSet,
  unescapeValue,
} from '../src/actions/game-config.js';
import { ActionError } from '../src/actions/types.js';
import { makeCtx } from './game-helpers.js';

let base: string;
let root: string;
let games: string;
let outside: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-cfg-')));
  root = path.join(base, 'homelab');
  games = path.join(root, 'games');
  outside = path.join(base, 'outside');
  await mkdir(games, { recursive: true });
  await mkdir(outside, { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

let n = 0;
async function makeGame(props?: string): Promise<string> {
  const id = `mc-${++n}`;
  await mkdir(path.join(games, id, 'data'), { recursive: true });
  if (props !== undefined)
    await writeFile(path.join(games, id, 'data', 'server.properties'), props);
  return id;
}

const PROPS = [
  '#Minecraft server properties',
  'difficulty=easy',
  'rcon.password=' + 'x'.repeat(12),
  'enable-rcon=true',
  'motd=A Minecraft Server',
  'view-distance=10',
  'view-distance=12',
  '',
].join('\n');

const rpc = (action: string, params: unknown) =>
  parseRpc({ type: 'rpc', id: 'r1', action, params });

describe('game.config schema (allowlist)', () => {
  it('accepts allowlisted keys and plain values', () => {
    expect(
      rpc('game.config.set', {
        gameId: 'mc',
        file: 'server.properties',
        values: { difficulty: 'hard', motd: 'Hallo Welt §6 Fünf' },
      }).ok,
    ).toBe(true);
  });

  it.each([
    ['newline', 'hard\nrcon.password=x'],
    ['carriage return', 'hard\renable-rcon=false'],
    ['double quote', 'a"b'],
    ['single quote', "a'b"],
    ['semicolon', 'a;b'],
    ['backslash', 'a\\u000ab'],
    ['equals', 'a=b'],
    ['dollar', '${jndi:x}'],
    ['nul', 'a\u0000b'],
  ])('refuses a value with %s', (_name, value) => {
    const r = rpc('game.config.set', {
      gameId: 'mc',
      file: 'server.properties',
      values: { motd: value },
    });
    expect(r.ok).toBe(false);
  });

  it.each(['rcon.password', 'enable-rcon', 'rcon.port', 'server-ip', 'online-mode', 'white-list'])(
    'refuses the key %s',
    (key) => {
      expect(
        rpc('game.config.set', { gameId: 'mc', file: 'server.properties', values: { [key]: 'x' } })
          .ok,
      ).toBe(false);
      expect(
        rpc('game.config.read', { gameId: 'mc', file: 'server.properties', keys: [key] }).ok,
      ).toBe(false);
    },
  );

  it('refuses other files and paths', () => {
    for (const file of ['../compose.yml', '.env', 'ops.json', 'server.properties/../x']) {
      expect(rpc('game.config.read', { gameId: 'mc', file, keys: ['motd'] }).ok).toBe(false);
    }
    expect(
      rpc('game.config.read', { gameId: '../x', file: 'server.properties', keys: ['motd'] }).ok,
    ).toBe(false);
    expect(rpcParamsByAction['game.config.set']).toBeDefined();
  });
});

describe('game.config.read', () => {
  it('returns only the requested keys, never the RCON password', async () => {
    const id = await makeGame(PROPS);
    const { ctx } = makeCtx(root);
    const r = await gameConfigRead(
      { gameId: id, file: 'server.properties', keys: ['difficulty', 'view-distance', 'pvp'] },
      ctx,
    );
    expect(r).toEqual({ exists: true, values: { difficulty: 'easy', 'view-distance': '10' } });
    expect(JSON.stringify(r)).not.toContain('xxxx');
  });

  it('a missing file is exists false', async () => {
    const id = await makeGame();
    const { ctx } = makeCtx(root);
    expect(
      await gameConfigRead({ gameId: id, file: 'server.properties', keys: ['motd'] }, ctx),
    ).toEqual({ exists: false, values: {} });
  });

  it('refuses a symlinked file or data folder', async () => {
    const id = await makeGame();
    await writeFile(path.join(outside, 'secret.properties'), 'motd=outside\n');
    await symlink(
      path.join(outside, 'secret.properties'),
      path.join(games, id, 'data', 'server.properties'),
    );
    const { ctx } = makeCtx(root);
    await expect(
      gameConfigRead({ gameId: id, file: 'server.properties', keys: ['motd'] }, ctx),
    ).rejects.toBeInstanceOf(ActionError);

    const id2 = `mc-${++n}`;
    await mkdir(path.join(games, id2), { recursive: true });
    await symlink(outside, path.join(games, id2, 'data'));
    await expect(
      gameConfigRead({ gameId: id2, file: 'server.properties', keys: ['motd'] }, ctx),
    ).rejects.toMatchObject({ code: 'bad_path' });
  });
});

describe('game.config.set', () => {
  it('replaces the first line, drops duplicates, keeps the rest', async () => {
    const id = await makeGame(PROPS);
    const { ctx } = makeCtx(root);
    const r = await gameConfigSet(
      {
        gameId: id,
        file: 'server.properties',
        values: { 'view-distance': '8', difficulty: 'hard', pvp: 'false' },
      },
      ctx,
    );
    expect(r.written).toEqual(['difficulty', 'pvp', 'view-distance']);
    const text = await readFile(path.join(games, id, 'data', 'server.properties'), 'utf8');
    expect(text).toBe(
      [
        '#Minecraft server properties',
        'difficulty=hard',
        'rcon.password=' + 'x'.repeat(12),
        'enable-rcon=true',
        'motd=A Minecraft Server',
        'view-distance=8',
        'pvp=false',
        '',
      ].join('\n'),
    );
  });

  it('writes non-ASCII as \\u escapes and reads it back', async () => {
    const id = await makeGame('motd=x\n');
    const { ctx } = makeCtx(root);
    await gameConfigSet(
      { gameId: id, file: 'server.properties', values: { motd: 'Grüß §6 dich' } },
      ctx,
    );
    const text = await readFile(path.join(games, id, 'data', 'server.properties'), 'utf8');
    expect(text).toBe('motd=Gr\\u00fc\\u00df \\u00a76 dich\n');
    expect(text).not.toMatch(/[^\n\x20-\x7e]/);
    const r = await gameConfigRead({ gameId: id, file: 'server.properties', keys: ['motd'] }, ctx);
    expect(r.values.motd).toBe('Grüß §6 dich');
  });

  it('refuses injected values even when the schema is bypassed', async () => {
    const id = await makeGame(PROPS);
    const { ctx } = makeCtx(root);
    for (const motd of ['a\nenable-rcon=false', 'a"b', 'a;b', 'a\\nb']) {
      await expect(
        gameConfigSet({ gameId: id, file: 'server.properties', values: { motd } }, ctx),
      ).rejects.toMatchObject({ code: 'invalid_params' });
    }
    await expect(
      gameConfigSet(
        {
          gameId: id,
          file: 'server.properties',
          values: { 'rcon.password': 'x' } as never,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'not_allowed' });
    const text = await readFile(path.join(games, id, 'data', 'server.properties'), 'utf8');
    expect(text).toBe(PROPS);
  });

  it('never writes through a symlink outside', async () => {
    const id = await makeGame();
    const target = path.join(outside, `t-${id}.properties`);
    await writeFile(target, 'motd=outside\n');
    await symlink(target, path.join(games, id, 'data', 'server.properties'));
    const { ctx } = makeCtx(root);
    await expect(
      gameConfigSet({ gameId: id, file: 'server.properties', values: { motd: 'x' } }, ctx),
    ).rejects.toMatchObject({ code: 'bad_path' });
    expect(await readFile(target, 'utf8')).toBe('motd=outside\n');
  });

  it('creates the file when it is missing', async () => {
    const id = await makeGame();
    const { ctx } = makeCtx(root);
    await gameConfigSet({ gameId: id, file: 'server.properties', values: { pvp: 'true' } }, ctx);
    expect(await readFile(path.join(games, id, 'data', 'server.properties'), 'utf8')).toBe(
      'pvp=true\n',
    );
  });
});

describe('escaping', () => {
  it('round-trips and drops control characters', () => {
    expect(unescapeValue(escapeValue('Ä ü 𝄞'))).toBe('Ä ü 𝄞');
    expect(unescapeValue('a\\u000ab')).toBe('ab');
    expect(unescapeValue('a\\:b\\=c')).toBe('a:b=c');
  });
});

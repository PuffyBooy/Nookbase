import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rpcParamsByAction } from '@hz/shared';
import { gameModsInstallCfWith, type FetchLike } from '../src/actions/game-mods.js';
import { gameFilesWriteWith } from '../src/actions/game-files.js';
import { gameWorldRemove } from '../src/actions/game-world.js';
import { ActionError } from '../src/actions/types.js';
import { makeCtx } from './game-helpers.js';

/** M27: game.mods.install_cf (CurseForge CDN + sha1) and game.world.remove. */

let base: string;
let root: string;
let games: string;
let outside: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-plus-')));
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
async function makeGame(): Promise<string> {
  const id = `mc-${++n}`;
  await mkdir(path.join(games, id, 'data'), { recursive: true });
  return id;
}

function rejectsWith(p: Promise<unknown>, code: string) {
  return expect(p).rejects.toSatisfy((e: unknown) => e instanceof ActionError && e.code === code);
}

const JAR = Buffer.from('PK\u0003\u0004 fake curseforge jar');
const sha1 = (b: Buffer) => createHash('sha1').update(b).digest('hex');
const CF_URL = 'https://edge.forgecdn.net/files/4711/42/create-1.0.jar';

function fakeFetch(routes: Record<string, () => Response>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      const r = routes[url];
      if (!r) throw new Error(`unexpected fetch ${url}`);
      return r();
    },
  };
}

describe('game.mods.install_cf', () => {
  const params = (gameId: string, over: Partial<{ url: string; sha1: string }> = {}) => ({
    gameId,
    kind: 'mods' as const,
    url: over.url ?? CF_URL,
    fileName: 'create-1.0.jar',
    sha1: over.sha1 ?? sha1(JAR),
    sizeBytes: JAR.length,
  });

  it('schema: only the CurseForge CDN', () => {
    const schema = rpcParamsByAction['game.mods.install_cf'];
    expect(schema.safeParse(params('mc-x')).success).toBe(true);
    for (const url of [
      'http://edge.forgecdn.net/files/1/2/a.jar',
      'https://edge.forgecdn.net.evil/files/1/2/a.jar',
      'https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/a.jar',
      'https://edge.forgecdn.net/files/1/2/../a.jar',
      'https://edge.forgecdn.net/files/1/2/a.sh',
    ]) {
      expect(schema.safeParse({ ...params('mc-x'), url }).success, url).toBe(false);
    }
  });

  it('downloads, checks sha1 and writes into data/mods', async () => {
    const id = await makeGame();
    const f = fakeFetch({ [CF_URL]: () => new Response(new Uint8Array(JAR), { status: 200 }) });
    const ctx = makeCtx(root).ctx;
    const out = await gameModsInstallCfWith(params(id), ctx, {
      fetch: f.fetch,
      chown: async () => undefined,
    });
    expect(out.fileName).toBe('create-1.0.jar');
    expect(await readFile(path.join(games, id, 'data', 'mods', 'create-1.0.jar'))).toEqual(JAR);
  });

  it('refuses a wrong sha1 and a redirect to another host', async () => {
    const id = await makeGame();
    const ctx = makeCtx(root).ctx;
    const f = fakeFetch({ [CF_URL]: () => new Response(new Uint8Array(JAR), { status: 200 }) });
    await rejectsWith(
      gameModsInstallCfWith(params(id, { sha1: '0'.repeat(40) }), ctx, {
        fetch: f.fetch,
        chown: async () => undefined,
      }),
      'failed',
    );
    expect(await readdir(path.join(games, id, 'data', 'mods'))).toEqual([]);
    const r = fakeFetch({
      [CF_URL]: () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/a.jar' } }),
    });
    await rejectsWith(
      gameModsInstallCfWith(params(id), ctx, { fetch: r.fetch, chown: async () => undefined }),
      'not_allowed',
    );
    expect(r.calls).toEqual([CF_URL]);
  });
});

describe('game.world.remove', () => {
  it('removes data/worlds/<name> and never follows a symlink inside', async () => {
    const id = await makeGame();
    const w = path.join(games, id, 'data', 'worlds', 'insel');
    await mkdir(path.join(w, 'region'), { recursive: true });
    await writeFile(path.join(w, 'level.dat'), 'x');
    await writeFile(path.join(outside, 'keep.txt'), 'keep');
    await symlink(outside, path.join(w, 'escape'));
    const r = await gameWorldRemove({ gameId: id, world: 'insel' }, makeCtx(root).ctx);
    expect(r).toEqual({ removed: true });
    expect(await lstat(w).catch(() => null)).toBeNull();
    expect(await readFile(path.join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await gameWorldRemove({ gameId: id, world: 'insel' }, makeCtx(root).ctx)).toEqual({
      removed: false,
    });
  });

  it('refuses a world folder that is a symlink and bad names', async () => {
    const id = await makeGame();
    await mkdir(path.join(games, id, 'data', 'worlds'), { recursive: true });
    await symlink(outside, path.join(games, id, 'data', 'worlds', 'evil'));
    await rejectsWith(
      gameWorldRemove({ gameId: id, world: 'evil' }, makeCtx(root).ctx),
      'bad_path',
    );
    expect(await readdir(outside)).toContain('keep.txt');
    for (const world of ['..', '../x', 'A', '']) {
      await rejectsWith(gameWorldRemove({ gameId: id, world }, makeCtx(root).ctx), 'bad_path');
      expect(rpcParamsByAction['game.world.remove'].safeParse({ gameId: id, world }).success).toBe(
        false,
      );
    }
  });

  it('refuses a worlds folder that is a symlink', async () => {
    const id = await makeGame();
    await mkdir(path.join(outside, 'w', 'x'), { recursive: true });
    await symlink(path.join(outside, 'w'), path.join(games, id, 'data', 'worlds'));
    await rejectsWith(gameWorldRemove({ gameId: id, world: 'x' }, makeCtx(root).ctx), 'bad_path');
    expect(await readdir(path.join(outside, 'w'))).toEqual(['x']);
  });
});

describe('game.files.write (pack configs)', () => {
  const b64 = (t: string) => Buffer.from(t).toString('base64');
  const write = (gameId: string, files: { path: string; data: string }[]) =>
    gameFilesWriteWith({ gameId, files }, makeCtx(root).ctx, { chown: async () => undefined });

  it('schema: only config roots, text types, no dot parts', () => {
    const schema = rpcParamsByAction['game.files.write'];
    const ok = (p: string) =>
      schema.safeParse({ gameId: 'mc-x', files: [{ path: p, data: b64('x') }] }).success;
    expect(ok('config/create-common.toml')).toBe(true);
    expect(ok('defaultconfigs/ftb/quests.snbt')).toBe(true);
    for (const bad of [
      'server.properties',
      'ops.json',
      'config/../server.properties',
      'config/./a.toml',
      'config/.hidden.toml',
      'mods/evil.jar',
      'config/run.sh',
      'config/script.js',
      'config/a.toml/',
      '/config/a.toml',
      'config\\a.toml',
      'config/a.TOML.exe',
      'config',
      'kubejs/server.js',
    ]) {
      expect(ok(bad), bad).toBe(false);
    }
    expect(
      schema.safeParse({
        gameId: 'mc-x',
        files: [{ path: 'config/a.toml', data: 'not base64!' }],
      }).success,
    ).toBe(false);
  });

  it('writes and replaces files below data/config, creating folders', async () => {
    const id = await makeGame();
    expect(
      await write(id, [
        { path: 'config/create-common.toml', data: b64('a = 1') },
        { path: 'config/sub/x.json', data: b64('{}') },
      ]),
    ).toEqual({ written: 2 });
    await write(id, [{ path: 'config/create-common.toml', data: b64('a = 2') }]);
    expect(
      await readFile(path.join(games, id, 'data', 'config', 'create-common.toml'), 'utf8'),
    ).toBe('a = 2');
    expect(await readFile(path.join(games, id, 'data', 'config', 'sub', 'x.json'), 'utf8')).toBe(
      '{}',
    );
    const left = await readdir(path.join(games, id, 'data', 'config'));
    expect(left.filter((n) => n.startsWith('.hz-'))).toEqual([]);
  });

  it('never follows a symlinked folder or file', async () => {
    const id = await makeGame();
    await writeFile(path.join(outside, 'victim.toml'), 'keep');
    await symlink(outside, path.join(games, id, 'data', 'config'));
    await rejectsWith(write(id, [{ path: 'config/victim.toml', data: b64('x') }]), 'bad_path');
    expect(await readFile(path.join(outside, 'victim.toml'), 'utf8')).toBe('keep');

    const id2 = await makeGame();
    await mkdir(path.join(games, id2, 'data', 'config'));
    await symlink(
      path.join(outside, 'victim.toml'),
      path.join(games, id2, 'data', 'config', 'a.toml'),
    );
    await rejectsWith(write(id2, [{ path: 'config/a.toml', data: b64('x') }]), 'bad_path');
    expect(await readFile(path.join(outside, 'victim.toml'), 'utf8')).toBe('keep');
  });

  it('refuses bad paths even past the schema and files over the size limit', async () => {
    const id = await makeGame();
    await rejectsWith(write(id, [{ path: 'config/../../x.toml', data: b64('x') }]), 'bad_path');
    await rejectsWith(
      write(id, [
        { path: 'config/big.txt', data: Buffer.alloc(256 * 1024 + 1).toString('base64') },
      ]),
      'invalid_params',
    );
    await rejectsWith(write('../evil', [{ path: 'config/a.toml', data: b64('x') }]), 'bad_path');
  });
});

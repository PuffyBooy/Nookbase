import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { modpackJobSchema, modpackPreviewSchema } from '@hz/shared';
import type { FetchLike } from '../src/checks/rdap.js';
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
import { buildZip, mrpack } from './zip-builder.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const CF_KEY = '$2a$10$' + 'k'.repeat(30);

interface Hit {
  url: string;
  headers: Record<string, string>;
}

/** Fake Modrinth/CurseForge APIs and CDNs; records every request. */
function fakeSources(packBytes: Buffer) {
  const hits: Hit[] = [];
  const sha512 = createHash('sha512').update(packBytes).digest('hex');
  const sha1 = createHash('sha1').update(packBytes).digest('hex');
  const json = (v: unknown): Response =>
    new Response(JSON.stringify(v), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    hits.push({ url, headers });
    const u = new URL(url);
    if (u.hostname === 'api.modrinth.com') {
      if (u.pathname === '/v2/project/testpack') {
        return json({ id: 'PPPPPPPP', slug: 'testpack', project_type: 'modpack' });
      }
      if (u.pathname === '/v2/project/PPPPPPPP/version') {
        return json([
          {
            id: 'VVVVVVVV',
            project_id: 'PPPPPPPP',
            date_published: '2026-11-01T00:00:00Z',
            files: [
              {
                url: 'https://cdn.modrinth.com/data/PPPPPPPP/versions/VVVVVVVV/testpack.mrpack',
                filename: 'testpack.mrpack',
                primary: true,
                size: packBytes.length,
                hashes: { sha512 },
              },
            ],
          },
        ]);
      }
      if (u.pathname === '/v2/project/evilpack') {
        return json({ id: 'QQQQQQQQ', slug: 'evilpack', project_type: 'modpack' });
      }
      if (u.pathname === '/v2/project/QQQQQQQQ/version') {
        return json([
          {
            id: 'WWWWWWWW',
            project_id: 'QQQQQQQQ',
            date_published: '2026-11-01T00:00:00Z',
            files: [
              {
                url: 'https://evil.example/pack.mrpack',
                filename: 'pack.mrpack',
                primary: true,
                size: 10,
                hashes: { sha512 },
              },
            ],
          },
        ]);
      }
    }
    if (url === 'https://cdn.modrinth.com/data/PPPPPPPP/versions/VVVVVVVV/testpack.mrpack') {
      return new Response(packBytes, { status: 200 });
    }
    if (u.hostname === 'api.curseforge.com') {
      if (u.pathname === '/v1/mods/files') {
        return json({
          data: [
            {
              id: 11,
              modId: 1,
              fileName: 'create-1.0.jar',
              downloadUrl: 'https://edge.forgecdn.net/files/1/11/create-1.0.jar',
              fileLength: 500,
              hashes: [{ value: 'f'.repeat(40), algo: 1 }],
            },
            {
              id: 22,
              modId: 2,
              fileName: 'optifine.jar',
              downloadUrl: null,
              fileLength: 9,
              hashes: [],
            },
          ],
        });
      }
    }
    return new Response('nope', { status: 404 });
  };
  return { fetch: fetchImpl, hits, sha1 };
}

const cfZip = (): Buffer =>
  buildZip([
    {
      name: 'manifest.json',
      data: JSON.stringify({
        manifestType: 'minecraftModpack',
        manifestVersion: 1,
        name: 'CF Pack',
        version: '2.0',
        minecraft: { version: '1.21.1', modLoaders: [{ id: 'neoforge-21.1.77', primary: true }] },
        files: [
          { projectID: 1, fileID: 11, required: true },
          { projectID: 2, fileID: 22, required: true },
        ],
        overrides: 'overrides',
      }),
    },
  ]);

async function setup(pack = mrpack()) {
  const src = fakeSources(pack);
  const s = await withGames(clients, {
    templatesDir: REPO_TEMPLATES,
    gameFetch: src.fetch,
    captureLogs: true,
  });
  t = s.t;
  const g = await readyGame(s, { values: { TYPE: 'PAPER', VERSION: 'LATEST', MEMORY: '6G' } });
  return { s, g, src, pack };
}

function upload(s: GameSetup, id: string, body: Buffer) {
  return s.t.app.inject({
    method: 'POST',
    url: `/api/games/${id}/modpack/import`,
    headers: { ...s.headers, 'content-type': 'application/zip' },
    payload: body,
  });
}

/** Installs a plan; without a fresh step-up the core refuses first (403 step_up_required). */
async function installPlan(s: GameSetup, id: string, planId: string, fresh = true) {
  let res = await gameRequest(s, 'POST', `/api/games/${id}/modpack/import/install`, {
    planId,
    confirm: true,
  });
  if (fresh) {
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: string }>().error).toBe('step_up_required');
    await stepUp(s.t, s.secret, s.cookie);
    res = await gameRequest(s, 'POST', `/api/games/${id}/modpack/import/install`, {
      planId,
      confirm: true,
    });
  }
  expect(res.statusCode, res.body).toBe(202);
  await s.t.app.hzCore.gamePlus.packs.idle();
  await s.t.app.hzCore.games.idle();
  const st = await gameRequest(s, 'GET', `/api/games/${id}/modpack/import/status`);
  return modpackJobSchema.parse(st.json());
}

const lastCompose = (s: GameSetup): string => {
  const w = rpcsOf(s, 'compose.write').at(-1);
  return String((w?.params as { files: Record<string, string> }).files['compose.yml']);
};

describe('M27 modpacks (acceptance + security)', () => {
  it('acceptance: an uploaded .mrpack installs with backup, Fabric 1.21.1 and only CDN mods', async () => {
    const { s, g, pack } = await setup();
    const res = await upload(s, g.id, pack);
    expect(res.statusCode, res.body).toBe(200);
    const preview = modpackPreviewSchema.parse(res.json());
    expect(preview).toMatchObject({ source: 'modrinth', loader: 'fabric', gameVersion: '1.21.1' });
    expect(preview.mods.map((m) => m.fileName)).toEqual([
      'lithium-0.12.jar',
      'ferritecore-6.0.jar',
    ]);
    expect(preview.skipped).toContainEqual({ name: 'sodium-0.5.jar', reason: 'nur für Clients' });
    const backupsBefore = rpcsOf(s, 'game.backup').length;
    const job = await installPlan(s, g.id, preview.planId);
    expect(job.state, job.step ?? '').toBe('ok');
    expect(rpcsOf(s, 'game.backup').length).toBe(backupsBefore + 1);
    const installs = rpcsOf(s, 'game.mods.install').map(
      (r) => r.params as { url: string; sha512: string },
    );
    expect(installs.map((i) => new URL(i.url).hostname)).toEqual([
      'cdn.modrinth.com',
      'cdn.modrinth.com',
    ]);
    expect(lastCompose(s)).toContain('TYPE: "FABRIC"');
    expect(lastCompose(s)).toContain('VERSION: "1.21.1"');
    // The same plan cannot be installed twice.
    const again = await gameRequest(s, 'POST', `/api/games/${g.id}/modpack/import/install`, {
      planId: preview.planId,
      confirm: true,
    });
    expect(again.statusCode).toBe(404);
  });

  it('config overrides: written over game.files.write, server-overrides win, only config text files', async () => {
    const { s, g, pack } = await setup(
      mrpack({
        extra: [
          { name: 'overrides/config/create-common.toml', data: 'client = 1' },
          { name: 'server-overrides/config/create-common.toml', data: 'server = 1' },
          { name: 'overrides/defaultconfigs/ftb/quests.snbt', data: '{}' },
          { name: 'overrides/server.properties', data: 'rcon.password=x' },
          { name: 'overrides/resourcepacks/pack.png', data: 'png' },
        ],
      }),
    );
    const preview = modpackPreviewSchema.parse((await upload(s, g.id, pack)).json());
    expect(preview.overrides.configFiles).toBe(3);
    const job = await installPlan(s, g.id, preview.planId);
    expect(job.state, job.step ?? '').toBe('ok');
    const writes = rpcsOf(s, 'game.files.write').map(
      (r) => r.params as { gameId: string; files: { path: string; data: string }[] },
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.gameId).toBe(g.name);
    expect(
      writes[0]?.files.map((f) => [f.path, Buffer.from(f.data, 'base64').toString('utf8')]),
    ).toEqual([
      ['config/create-common.toml', 'server = 1'],
      ['config/lithium.properties', 'mixin.ai=true\n'],
      ['defaultconfigs/ftb/quests.snbt', '{}'],
    ]);
    // Written before the start, after the mods.
    const order = s.rpcs
      .map((r) => String(r.action))
      .filter((a) => ['game.mods.install', 'game.files.write', 'compose.up'].includes(a));
    expect(order.lastIndexOf('game.files.write')).toBeGreaterThan(
      order.lastIndexOf('game.mods.install'),
    );
    expect(order.at(-1)).toBe('compose.up');
  });

  it('acceptance: a broken pack (server does not start) falls back to the backup', async () => {
    const { s, g, pack } = await setup();
    const preview = modpackPreviewSchema.parse((await upload(s, g.id, pack)).json());
    s.behaviour.status = { error: 'connection refused' };
    const job = await installPlan(s, g.id, preview.planId);
    expect(job.state).toBe('rolled_back');
    expect(rpcsOf(s, 'game.restore')).toHaveLength(1);
    // Server type is back to Paper.
    expect(lastCompose(s)).toContain('TYPE: "PAPER"');
  });

  it('a failed mod download (checksum) also rolls back', async () => {
    const { s, g, pack } = await setup();
    const preview = modpackPreviewSchema.parse((await upload(s, g.id, pack)).json());
    s.behaviour.fail['game.mods.install'] = { code: 'failed', message: 'sha512 mismatch' };
    const job = await installPlan(s, g.id, preview.planId);
    expect(job.state).toBe('rolled_back');
    expect(rpcsOf(s, 'game.restore')).toHaveLength(1);
  });

  it('link: Modrinth pack over api.modrinth.com and cdn.modrinth.com only, sha512 checked', async () => {
    const { s, g, src } = await setup();
    const res = await gameRequest(s, 'POST', `/api/games/${g.id}/modpack/import/link`, {
      ref: 'https://modrinth.com/modpack/testpack',
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(modpackPreviewSchema.parse(res.json()).clientLink).toBe(
      'https://modrinth.com/modpack/testpack',
    );
    expect(new Set(src.hits.map((h) => new URL(h.url).hostname))).toEqual(
      new Set(['api.modrinth.com', 'cdn.modrinth.com']),
    );
    // A pack file on another host is never downloaded.
    const before = src.hits.length;
    const evil = await gameRequest(s, 'POST', `/api/games/${g.id}/modpack/import/link`, {
      ref: 'evilpack',
    });
    expect(evil.statusCode).toBe(409);
    expect(src.hits.slice(before).some((h) => h.url.includes('evil.example'))).toBe(false);
    const bad = await gameRequest(s, 'POST', `/api/games/${g.id}/modpack/import/link`, {
      ref: 'https://evil.example/modpack/x',
    });
    expect(bad.statusCode).toBe(400);
  });

  it('CurseForge: key needed, stored encrypted, never in a response or log; blocked mods reported', async () => {
    const { s, g, src } = await setup();
    let res = await upload(s, g.id, cfZip());
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('API-Key');
    res = await gameRequest(s, 'PUT', '/api/games/curseforge', { key: CF_KEY });
    expect(res.statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    res = await gameRequest(s, 'PUT', '/api/games/curseforge', { key: CF_KEY });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(CF_KEY);
    expect((await gameRequest(s, 'GET', '/api/games/curseforge')).json()).toEqual({ keySet: true });
    const stored = JSON.stringify(s.t.db.sqlite.prepare('SELECT * FROM settings').all());
    expect(stored).not.toContain(CF_KEY);
    res = await upload(s, g.id, cfZip());
    expect(res.statusCode, res.body).toBe(200);
    const preview = modpackPreviewSchema.parse(res.json());
    expect(preview).toMatchObject({ source: 'curseforge', loader: 'neoforge' });
    expect(preview.mods).toEqual([
      { fileName: 'create-1.0.jar', sizeBytes: 500, origin: 'curseforge' },
    ]);
    expect(preview.skipped).toContainEqual({
      name: 'optifine.jar',
      reason: 'Download beim Autor gesperrt (bitte selbst laden)',
    });
    expect(res.body).not.toContain(CF_KEY);
    // The key went only to api.curseforge.com.
    for (const h of src.hits) {
      if (h.headers['x-api-key'] !== undefined)
        expect(new URL(h.url).hostname).toBe('api.curseforge.com');
    }
    const job = await installPlan(s, g.id, preview.planId, false);
    expect(job.state, job.step ?? '').toBe('ok');
    const cf = rpcsOf(s, 'game.mods.install_cf').map(
      (r) => r.params as { url: string; sha1: string },
    );
    expect(cf).toEqual([
      expect.objectContaining({
        url: 'https://edge.forgecdn.net/files/1/11/create-1.0.jar',
        sha1: 'f'.repeat(40),
      }),
    ]);
    expect(lastCompose(s)).toContain('TYPE: "NEOFORGE"');
    expect(s.t.logs.join('\n')).not.toContain(CF_KEY);
    // Friends see the pack name, not the key or any file.
    expect(s.t.app.hzCore.gamePlus.packs.friendPack(g.id)).toEqual({
      name: 'CF Pack',
      version: '2.0',
      gameVersion: '1.21.1',
      loader: 'neoforge',
      link: null,
    });
  });

  it('upload limits: no body, a non-zip, an evil archive', async () => {
    const { s, g } = await setup();
    expect((await upload(s, g.id, Buffer.alloc(0))).statusCode).toBe(400);
    expect((await upload(s, g.id, Buffer.from('not a zip at all, just text'))).statusCode).toBe(
      400,
    );
    const evil = buildZip([{ name: '../../../etc/cron.d/x', data: 'x' }]);
    const res = await upload(s, g.id, evil);
    expect(res.statusCode).toBe(400);
    expect(res.json<{ message: string }>().message).toContain('Unsicherer Pfad');
    const big = await s.t.app.inject({
      method: 'POST',
      url: `/api/games/${g.id}/modpack/import`,
      headers: { ...s.headers, 'content-type': 'application/zip' },
      payload: Buffer.alloc(33 * 1024 * 1024),
    });
    expect(big.statusCode).toBe(413);
  });
});

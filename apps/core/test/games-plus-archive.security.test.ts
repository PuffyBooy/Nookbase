import { describe, expect, it } from 'vitest';
import { curseforgeCdnUrlSchema, modrinthCdnUrlSchema } from '@hz/shared';
import {
  curseforgeCdnUrl,
  curseforgeFiles,
  curseforgePackUrl,
  isAllowedUrl,
  modrinthPackUrl,
  PACK_LIMITS,
  PackError,
  parseCurseforgeZip,
  parseMrpack,
  parsePack,
  parsePackLink,
  modBaseName,
  packDiff,
} from '../src/games/packs.js';
import { readZip, safeEntryName, ZipError } from '../src/games/zip.js';
import { buildZip, mrpack } from './zip-builder.js';

const limits = { ...PACK_LIMITS };

describe('M27 zip reader: refuses evil archives', () => {
  it('reads a normal archive and checks CRC and size', () => {
    const z = readZip(
      buildZip([
        { name: 'a/b.txt', data: 'hallo' },
        { name: 'c/', data: '' },
      ]),
      limits,
    );
    expect(z.entries.map((e) => e.name)).toEqual(['a/b.txt', 'c/']);
    expect(z.read('a/b.txt', 100).toString()).toBe('hallo');
  });

  it.each([
    ['../evil.txt'],
    ['a/../../evil.txt'],
    ['/etc/passwd'],
    ['a\\..\\evil.txt'],
    ['C:/windows/x.txt'],
    ['a//b.txt'],
    ['./a.txt'],
    ['a/\u0000b.txt'],
    ['a/\u202eb.txt'],
  ])('path %j', (name) => {
    expect(() => readZip(buildZip([{ name, data: 'x' }]), limits)).toThrow(ZipError);
    expect(safeEntryName(name)).toBe(false);
  });

  it('symlinks and device files (Unix mode) are refused', () => {
    expect(() =>
      readZip(buildZip([{ name: 'link', data: '/etc/passwd', unixMode: 0o120777 }]), limits),
    ).toThrow(/Symlinks/);
    expect(() =>
      readZip(buildZip([{ name: 'dev', data: '', unixMode: 0o020644 }]), limits),
    ).toThrow(ZipError);
    // A regular Unix file is fine.
    expect(() =>
      readZip(buildZip([{ name: 'f', data: 'x', unixMode: 0o100644 }]), limits),
    ).not.toThrow();
  });

  it('a symlink mode is refused whatever host wrote it (OS X 19, MS-DOS 0, NTFS 10)', () => {
    for (const madeBy of [19, 0, 10]) {
      expect(() =>
        readZip(
          buildZip([{ name: 'link', data: '/etc/passwd', unixMode: 0o120777, madeBy }]),
          limits,
        ),
      ).toThrow(/Symlinks/);
      expect(() =>
        readZip(buildZip([{ name: 'f', data: 'x', unixMode: 0o100644, madeBy }]), limits),
      ).not.toThrow();
    }
  });

  it('zip bomb: high ratio, too many bytes, too many entries, overlapping entries', () => {
    const zeros = Buffer.alloc(8 * 1024 * 1024);
    expect(() => readZip(buildZip([{ name: 'bomb.bin', data: zeros }]), limits)).toThrow(
      /Zip-Bombe/,
    );
    expect(() =>
      readZip(buildZip([{ name: 'a', data: 'x', declaredSize: 300 * 1024 * 1024 }]), limits),
    ).toThrow(ZipError);
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, data: 'x' }));
    expect(() => readZip(buildZip(many), { ...limits, maxEntries: 20 })).toThrow(/Zu viele/);
    expect(() =>
      readZip(
        buildZip(
          [
            { name: 'a', data: 'xyz' },
            { name: 'b', data: 'xyz' },
          ],
          { sharedData: true },
        ),
        limits,
      ),
    ).toThrow(ZipError);
  });

  it('a lying size field is caught while inflating', () => {
    const z = readZip(buildZip([{ name: 'a', data: 'x'.repeat(500), declaredSize: 10 }]), limits);
    expect(() => z.read('a', 1000)).toThrow(ZipError);
  });

  it('duplicate names (also by case), encryption and oversized files are refused', () => {
    expect(() =>
      readZip(
        buildZip([
          { name: 'A.txt', data: '1' },
          { name: 'a.txt', data: '2' },
        ]),
        limits,
      ),
    ).toThrow(/Doppelte/);
    expect(() => readZip(buildZip([{ name: 'a', data: 'x', encrypted: true }]), limits)).toThrow(
      /Verschlüsselt/,
    );
    expect(() => readZip(Buffer.alloc(100), limits)).toThrow(ZipError);
    expect(() => readZip(Buffer.alloc(10), { ...limits, maxBytes: 5 })).toThrow(/zu groß/);
  });
});

describe('M27 packs: only allowed hosts, checksums and file types', () => {
  it('mrpack: mods from cdn.modrinth.com with sha512; client-only mods are skipped', () => {
    const p = parseMrpack(mrpack());
    expect(p).toMatchObject({ source: 'modrinth', loader: 'fabric', gameVersion: '1.21.1' });
    expect(p.files.map((f) => f.fileName)).toEqual(['lithium-0.12.jar', 'ferritecore-6.0.jar']);
    expect(p.files.every((f) => f.hash.algo === 'sha512')).toBe(true);
    expect(p.skipped).toContainEqual({ name: 'sodium-0.5.jar', reason: 'nur für Clients' });
    expect(p.overrides).toEqual({ files: 1, bytes: 14 });
  });

  it('mrpack: other hosts, missing sha512 and paths outside mods/ are never loaded', () => {
    const p = parseMrpack(
      mrpack({
        files: [
          {
            path: 'mods/evil.jar',
            hashes: { sha512: 'a'.repeat(128) },
            downloads: ['https://evil.example/mods/evil.jar'],
            fileSize: 10,
          },
          {
            path: 'mods/github.jar',
            hashes: { sha512: 'a'.repeat(128) },
            downloads: ['https://github.com/x/y/releases/download/1/github.jar'],
            fileSize: 10,
          },
          {
            path: 'mods/nohash.jar',
            hashes: { sha1: 'b'.repeat(40) },
            downloads: ['https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/nohash.jar'],
            fileSize: 10,
          },
          {
            path: '../../etc/cron.d/evil.jar',
            hashes: { sha512: 'a'.repeat(128) },
            downloads: ['https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/evil.jar'],
            fileSize: 10,
          },
          {
            path: 'mods/sub/evil.jar',
            hashes: { sha512: 'a'.repeat(128) },
            downloads: ['https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/evil.jar'],
            fileSize: 10,
          },
        ],
      }),
    );
    expect(p.files).toEqual([]);
    expect(p.skipped.map((s) => s.reason)).toEqual([
      'Download-Host nicht erlaubt (nur cdn.modrinth.com)',
      'Download-Host nicht erlaubt (nur cdn.modrinth.com)',
      'ohne sha512-Prüfsumme',
      'nur Mods (mods/*.jar) werden geladen',
      'nur Mods (mods/*.jar) werden geladen',
    ]);
  });

  it('a pack with an executable anywhere is refused as a whole', () => {
    for (const name of [
      'overrides/start.sh',
      'overrides/config/run.bat',
      'tools/x.exe',
      'overrides/a.py',
    ]) {
      expect(() => parsePack(mrpack({ extra: [{ name, data: '#!/bin/sh' }] }))).toThrow(
        /ausführbare/,
      );
    }
  });

  it('overrides: only allowed folders and file types are counted', () => {
    const p = parseMrpack(
      mrpack({
        extra: [
          { name: 'overrides/.hidden/x.json', data: '{}' },
          { name: 'overrides/plugins/x.jar', data: 'x' },
          { name: 'overrides/config/deep/x.toml', data: 'a=1' },
          { name: 'overrides/server.properties', data: 'rcon.password=x' },
          { name: 'overrides/config/x.class', data: 'x' },
        ],
      }),
    );
    expect(p.overrides.files).toBe(2);
    expect(p.skipped.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        '.hidden/x.json',
        'plugins/x.jar',
        'server.properties',
        'config/x.class',
      ]),
    );
  });

  it('broken index, missing loader or version are refused', () => {
    expect(() => parsePack(buildZip([{ name: 'readme.txt', data: 'x' }]))).toThrow(PackError);
    expect(() => parseMrpack(buildZip([{ name: 'modrinth.index.json', data: '{' }]))).toThrow(
      /kein gültiges JSON/,
    );
    expect(() => parseMrpack(mrpack({ dependencies: { minecraft: '1.21.1' } }))).toThrow(/Loader/);
    expect(() => parseMrpack(mrpack({ dependencies: { 'fabric-loader': '1' } }))).toThrow(
      /Minecraft-Version/,
    );
  });

  it('CurseForge manifest: loader and files; downloads only from the CurseForge CDN with sha1', () => {
    const manifest = {
      manifestType: 'minecraftModpack',
      manifestVersion: 1,
      name: 'CF Pack',
      version: '2.0',
      minecraft: { version: '1.21.1', modLoaders: [{ id: 'neoforge-21.1.77', primary: true }] },
      files: [
        { projectID: 1, fileID: 11, required: true },
        { projectID: 2, fileID: 22, required: false },
      ],
      overrides: 'overrides',
    };
    const p = parseCurseforgeZip(
      buildZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }]),
    );
    expect(p).toMatchObject({
      loader: 'neoforge',
      loaderVersion: '21.1.77',
      gameVersion: '1.21.1',
    });
    expect(p.curseforgeFiles).toEqual([{ projectId: 1, fileId: 11 }]);
    const sha1 = [{ value: 'b'.repeat(40), algo: 1 }];
    const r = curseforgeFiles([
      {
        id: 1,
        modId: 1,
        fileName: 'ok-1.0.jar',
        downloadUrl: 'https://edge.forgecdn.net/files/1/11/ok-1.0.jar',
        fileLength: 10,
        hashes: sha1,
      },
      { id: 2, modId: 2, fileName: 'blocked.jar', downloadUrl: null, fileLength: 10, hashes: sha1 },
      {
        id: 3,
        modId: 3,
        fileName: 'evil.jar',
        downloadUrl: 'https://evil.example/files/1/11/evil.jar',
        fileLength: 10,
        hashes: sha1,
      },
      {
        id: 4,
        modId: 4,
        fileName: 'nosum.jar',
        downloadUrl: 'https://edge.forgecdn.net/files/1/12/nosum.jar',
        fileLength: 10,
        hashes: [],
      },
    ]);
    expect(r.files.map((f) => f.fileName)).toEqual(['ok-1.0.jar']);
    expect(r.skipped.map((s) => s.reason)).toEqual([
      'Download beim Autor gesperrt (bitte selbst laden)',
      'Download-Host nicht erlaubt',
      'ohne Prüfsumme',
    ]);
  });

  it('host allowlist: exact host, https, no port, no credentials', () => {
    const ok = 'https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/pack.mrpack';
    expect(modrinthPackUrl(ok)).toBe(true);
    for (const bad of [
      'http://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/pack.mrpack',
      'https://cdn.modrinth.com.evil.org/data/AAAAAAAA/versions/BBBBBBBB/pack.mrpack',
      'https://user:pw@cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/pack.mrpack',
      'https://cdn.modrinth.com:8443/data/AAAAAAAA/versions/BBBBBBBB/pack.mrpack',
      'https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/..%2fpack.mrpack',
      'https://evil.org/?https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/pack.mrpack',
    ]) {
      expect(modrinthPackUrl(bad), bad).toBe(false);
    }
    expect(curseforgeCdnUrl('https://edge.forgecdn.net/files/1/2/mod.jar')).toBe(true);
    expect(curseforgeCdnUrl('https://mediafilez.forgecdn.net/files/1/2/mod.jar')).toBe(true);
    expect(curseforgeCdnUrl('https://forgecdn.net.evil/files/1/2/mod.jar')).toBe(false);
    expect(curseforgeCdnUrl('https://edge.forgecdn.net/files/1/2/mod.sh')).toBe(false);
    expect(curseforgePackUrl('https://edge.forgecdn.net/files/1/2/pack.zip')).toBe(true);
    expect(isAllowedUrl('https://api.curseforge.com.evil/v1', ['api.curseforge.com'])).toBe(false);
    // The agent protocol checks the same again.
    expect(
      curseforgeCdnUrlSchema.safeParse('https://edge.forgecdn.net/files/1/2/mod.jar').success,
    ).toBe(true);
    expect(curseforgeCdnUrlSchema.safeParse('https://evil.net/files/1/2/mod.jar').success).toBe(
      false,
    );
    expect(
      modrinthCdnUrlSchema.safeParse('https://edge.forgecdn.net/files/1/2/mod.jar').success,
    ).toBe(false);
  });

  it('links: only modrinth.com and curseforge.com modpacks', () => {
    expect(parsePackLink('https://modrinth.com/modpack/fabulously-optimized')).toEqual({
      source: 'modrinth',
      project: 'fabulously-optimized',
      version: null,
    });
    expect(parsePackLink('https://modrinth.com/modpack/abc/version/XyZ12345')).toMatchObject({
      version: 'XyZ12345',
    });
    expect(parsePackLink('https://www.curseforge.com/minecraft/modpacks/all-the-mods-9')).toEqual({
      source: 'curseforge',
      slug: 'all-the-mods-9',
      projectId: null,
    });
    expect(parsePackLink('715572')).toMatchObject({ source: 'curseforge', projectId: 715572 });
    for (const bad of [
      'http://modrinth.com/modpack/x',
      'https://modrinth.com.evil.org/modpack/x',
      'https://modrinth.com/mod/sodium',
      'https://evil.org/modpack/x',
      'https://user@modrinth.com/modpack/x',
      'javascript:alert(1)',
      '../../etc',
    ]) {
      expect(() => parsePackLink(bad), bad).toThrow(PackError);
    }
  });

  it('diff of two packs', () => {
    expect(
      packDiff(
        ['lithium-0.11.jar', 'old-1.0.jar', 'same-2.0.jar'],
        ['lithium-0.12.jar', 'same-2.0.jar', 'new-1.0.jar'],
      ),
    ).toEqual({ added: ['new-1.0.jar'], removed: ['old-1.0.jar'], updated: ['lithium-0.12.jar'] });
  });

  it('mod base names: linear scan, also on hostile names', () => {
    expect(modBaseName('Create-mc1.21.1-0.5.1.jar')).toBe('create');
    expect(modBaseName('sodium_0.6.0+mc1.21.1.jar')).toBe('sodium');
    expect(modBaseName('jei+1.21.jar')).toBe('jei');
    expect(modBaseName('mod2fast-3.jar')).toBe('mod2fast-3');
    expect(modBaseName('1.2-start.jar')).toBe('');
    const t0 = performance.now();
    modBaseName('1'.repeat(50_000) + 'x');
    modBaseName('1.'.repeat(25_000) + 'jar');
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

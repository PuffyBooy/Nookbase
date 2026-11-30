import {
  link,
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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  appBackupDataSchema,
  appBackupsDataSchema,
  appRestoreDataSchema,
  rpcParamsByAction,
} from '@hz/shared';
import { ensureDataDirs } from '../src/actions/app-data.js';
import {
  appBackup,
  appBackups,
  appExtractArgs,
  appRestore,
  cleanupStaleAppRestores,
} from '../src/actions/app-backup.js';
import { isDirLocked } from '../src/actions/dir-lock.js';
import { BEFORE_RESTORE_DIR } from '../src/actions/game-restore.js';
import { ActionError } from '../src/actions/types.js';
import { runFile, spawnFile } from '../src/exec.js';
import type { HostContext } from '../src/host.js';
import { makeCtx } from './game-helpers.js';
import { COMPRESSION, compress, makeTar, type TarEntry } from './migrate-helpers.js';

let base: string;
let root: string;
let apps: string;
let backups: string;
let outside: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-appbackup-')));
  root = path.join(base, 'homelab');
  apps = path.join(root, 'apps');
  backups = path.join(root, 'app-backups');
  outside = path.join(base, 'outside');
  await mkdir(root, { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const d of [apps, backups, outside]) {
    await rm(d, { recursive: true, force: true });
    await mkdir(d, { recursive: true });
  }
});

async function makeApp(id: string): Promise<string> {
  const dir = path.join(apps, id);
  await mkdir(path.join(dir, 'data', 'config'), { recursive: true });
  await writeFile(path.join(dir, 'compose.yml'), 'services: {}\n');
  await writeFile(path.join(dir, 'data', 'config', 'db.sqlite'), 'current');
  return dir;
}

function rejectsWith(p: Promise<unknown>, code: string) {
  return expect(p).rejects.toSatisfy((e: unknown) => e instanceof ActionError && e.code === code);
}

const running = (n: number): HostContext['docker'] =>
  ({
    listContainers: async () => Array.from({ length: n }, () => ({ Id: 'c' })),
  }) as unknown as HostContext['docker'];

describe('compose.write dataDirs (ensureDataDirs)', () => {
  it('schema: names only, no paths or ..', () => {
    const s = rpcParamsByAction['compose.write'];
    const ok = { dir: '/opt/homelab/apps/x', files: { 'compose.yml': 'a' } };
    expect(s.safeParse({ ...ok, dataDirs: ['config', 'media.1'] }).success).toBe(true);
    for (const bad of ['..', '../x', 'a/b', '/etc', '.hidden', 'A', '']) {
      expect(s.safeParse({ ...ok, dataDirs: [bad] }).success).toBe(false);
    }
  });

  it('creates data/ and the folders and hands new ones to 1000:1000', async () => {
    const dir = path.join(apps, 'one');
    await mkdir(dir);
    const chowned: [string, number, number][] = [];
    const made = await ensureDataDirs(dir, ['config', 'media'], async (p, u, g) => {
      chowned.push([p, u, g]);
    });
    expect(made).toEqual([
      path.join(dir, 'data'),
      path.join(dir, 'data', 'config'),
      path.join(dir, 'data', 'media'),
    ]);
    expect(chowned.map((c) => c.slice(1))).toEqual([
      [1000, 1000],
      [1000, 1000],
      [1000, 1000],
    ]);
    // existing folders keep their owner
    chowned.length = 0;
    expect(
      await ensureDataDirs(dir, ['config'], async (p, u, g) => void chowned.push([p, u, g])),
    ).toEqual([]);
    expect(chowned).toEqual([]);
  });

  it('never goes through a symlink (data or a sub folder)', async () => {
    const dir = path.join(apps, 'two');
    await mkdir(dir);
    await symlink(outside, path.join(dir, 'data'));
    await rejectsWith(
      ensureDataDirs(dir, ['config'], async () => undefined),
      'bad_path',
    );
    expect(await readdir(outside)).toEqual([]);
    await rm(path.join(dir, 'data'));
    await mkdir(path.join(dir, 'data'));
    await symlink(outside, path.join(dir, 'data', 'config'));
    await rejectsWith(
      ensureDataDirs(dir, ['config'], async () => undefined),
      'bad_path',
    );
    expect(await readdir(outside)).toEqual([]);
  });

  it('refuses bad names even without the schema', async () => {
    const dir = path.join(apps, 'three');
    await mkdir(dir);
    await rejectsWith(ensureDataDirs(dir, ['../x']), 'invalid_params');
  });
});

describe('app.backup', () => {
  it('tars data/ of the app into app-backups/<appId>/ with fixed args', async () => {
    const dir = await makeApp('vault');
    const { ctx, rec } = makeCtx(root);
    const r = appBackupDataSchema.parse(
      await appBackup(
        { appId: 'vault', keep: 2 },
        ctx,
        () => new Date(Date.UTC(2026, 10, 30, 3, 0, 0)),
      ),
    );
    expect(r.fileName).toBe('vault-20261130-030000.tar.zst');
    expect(rec.runs[0]?.file).toBe('tar');
    expect(rec.runs[0]?.args).toContain('--one-file-system');
    expect(rec.runs[0]?.args.slice(-3)).toEqual([dir, '--', 'data']);
    expect(await readdir(path.join(backups, 'vault'))).toEqual(['vault-20261130-030000.tar.zst']);
    expect(isDirLocked(dir)).toBe(false);
    expect(r.restorable).toBe(true);
  });

  it('marks a backup with a symlink or hardlink in data/ as not restorable', async () => {
    const { ctx } = makeCtx(root);
    const sl = await makeApp('slink');
    await symlink('/etc/passwd', path.join(sl, 'data', 'config', 'pw'));
    expect((await appBackup({ appId: 'slink', keep: 2 }, ctx)).restorable).toBe(false);

    const hl = await makeApp('hlink');
    await link(
      path.join(hl, 'data', 'config', 'db.sqlite'),
      path.join(hl, 'data', 'config', 'db-copy'),
    );
    expect((await appBackup({ appId: 'hlink', keep: 2 }, ctx)).restorable).toBe(false);
  });

  it('keeps only `keep` archives', async () => {
    await makeApp('keep');
    const { ctx } = makeCtx(root);
    for (let h = 1; h <= 4; h += 1) {
      await appBackup({ appId: 'keep', keep: 2 }, ctx, () => new Date(Date.UTC(2026, 10, 30, h)));
    }
    expect(await readdir(path.join(backups, 'keep'))).toEqual([
      'keep-20261130-030000.tar.zst',
      'keep-20261130-040000.tar.zst',
    ]);
  });

  it('refuses a symlinked app, data or backup folder', async () => {
    await mkdir(path.join(outside, 'data'));
    await symlink(outside, path.join(apps, 'evil'));
    const { ctx } = makeCtx(root);
    await rejectsWith(appBackup({ appId: 'evil', keep: 1 }, ctx), 'bad_path');

    const dir = path.join(apps, 'dl');
    await mkdir(dir);
    await symlink(outside, path.join(dir, 'data'));
    await rejectsWith(appBackup({ appId: 'dl', keep: 1 }, ctx), 'bad_path');

    await makeApp('bl');
    await symlink(outside, path.join(backups, 'bl'));
    await rejectsWith(appBackup({ appId: 'bl', keep: 1 }, ctx), 'bad_path');
    expect((await readdir(outside)).sort()).toEqual(['data']);
  });

  it('not_found without app or data folder; the schema refuses paths as appId', async () => {
    const { ctx } = makeCtx(root);
    await rejectsWith(appBackup({ appId: 'none', keep: 1 }, ctx), 'not_found');
    for (const bad of ['../x', 'a/b', '.hidden', 'A']) {
      expect(rpcParamsByAction['app.backup'].safeParse({ appId: bad }).success).toBe(false);
    }
  });
});

describe('app.backups', () => {
  it('lists only regular files with the agent own names, newest first', async () => {
    const dir = path.join(backups, 'list');
    await mkdir(dir);
    await writeFile(path.join(dir, 'list-20261129-030000.tar.zst'), 'a');
    await writeFile(path.join(dir, 'list-20261130-030000.tar.zst'), 'bb');
    await writeFile(path.join(dir, 'other-20261130-030000.tar.zst'), 'x');
    await writeFile(path.join(dir, 'notes.txt'), 'x');
    await symlink(path.join(outside, 'x'), path.join(dir, 'list-20261128-030000.tar.zst'));
    const { ctx } = makeCtx(root);
    const r = appBackupsDataSchema.parse(await appBackups({ appId: 'list' }, ctx));
    expect(r.files.map((f) => [f.fileName, f.sizeBytes])).toEqual([
      ['list-20261130-030000.tar.zst', 2],
      ['list-20261129-030000.tar.zst', 1],
    ]);
    expect(await appBackups({ appId: 'nothing' }, ctx)).toEqual({ files: [] });
  });
});

describe('app.restore', () => {
  const okEntries = (v = 'restored'): TarEntry[] => [
    { name: 'data/', type: '5' },
    { name: 'data/config/', type: '5' },
    { name: 'data/config/db.sqlite', type: '0', data: v },
  ];

  async function withBackup(id: string, entries: TarEntry[]) {
    const dir = await makeApp(id);
    await mkdir(path.join(backups, id), { recursive: true });
    const fileName = `${id}-20261130-030000.tar.zst`;
    await writeFile(path.join(backups, id, fileName), compress(makeTar(entries)));
    return { dir, fileName };
  }

  // Docker answers "nothing runs" unless a test says otherwise (null means busy).
  const ctxOf = (docker: HostContext['docker'] = running(0)) => {
    const { ctx } = makeCtx(root, { spawn: spawnFile, run: runFile });
    ctx.host = { ...ctx.host, docker };
    return ctx;
  };

  it('swaps data/ for the archive and keeps the old one once', async () => {
    const { dir, fileName } = await withBackup('rest', okEntries());
    const r = appRestoreDataSchema.parse(
      await appRestore({ appId: 'rest', fileName }, ctxOf(running(0)), COMPRESSION),
    );
    expect(r.entries).toBe(3);
    expect(await readFile(path.join(dir, 'data', 'config', 'db.sqlite'), 'utf8')).toBe('restored');
    expect(await readFile(path.join(dir, BEFORE_RESTORE_DIR, 'config', 'db.sqlite'), 'utf8')).toBe(
      'current',
    );
    expect((await readdir(apps)).filter((f) => f.startsWith('.restore-'))).toEqual([]);
    expect(isDirLocked(dir)).toBe(false);
  });

  it('busy while a container of the app runs; nothing changes', async () => {
    const { dir, fileName } = await withBackup('live', okEntries());
    await rejectsWith(
      appRestore({ appId: 'live', fileName }, ctxOf(running(1)), COMPRESSION),
      'busy',
    );
    expect(await readFile(path.join(dir, 'data', 'config', 'db.sqlite'), 'utf8')).toBe('current');
  });

  it('busy without Docker: it cannot tell whether the app runs (fail closed)', async () => {
    const { dir, fileName } = await withBackup('nodock', okEntries());
    await rejectsWith(appRestore({ appId: 'nodock', fileName }, ctxOf(null), COMPRESSION), 'busy');
    const failing = {
      listContainers: async () => {
        throw new Error('docker down');
      },
    } as unknown as HostContext['docker'];
    await rejectsWith(
      appRestore({ appId: 'nodock', fileName }, ctxOf(failing), COMPRESSION),
      'busy',
    );
    expect(await readFile(path.join(dir, 'data', 'config', 'db.sqlite'), 'utf8')).toBe('current');
  });

  it.each<[string, TarEntry[]]>([
    ['absolute path', [{ name: '/etc/passwd', type: '0', data: 'x' }]],
    [
      '.. path',
      [
        { name: 'data/', type: '5' },
        { name: 'data/../../escape', type: '0', data: 'x' },
      ],
    ],
    [
      'symlink',
      [
        { name: 'data/', type: '5' },
        { name: 'data/l', type: '2', linkname: '/etc' },
      ],
    ],
    [
      'hardlink',
      [
        { name: 'data/', type: '5' },
        { name: 'data/h', type: '1', linkname: '/etc/passwd' },
      ],
    ],
    [
      'device',
      [
        { name: 'data/', type: '5' },
        { name: 'data/d', type: '3' },
      ],
    ],
    [
      'outside data/',
      [
        { name: 'other/', type: '5' },
        { name: 'other/x', type: '0', data: 'x' },
      ],
    ],
  ])('refuses an archive with %s and keeps the data', async (_label, entries) => {
    const id = `bad-${Math.random().toString(36).slice(2, 8)}`;
    const { dir, fileName } = await withBackup(id, entries);
    await expect(appRestore({ appId: id, fileName }, ctxOf(), COMPRESSION)).rejects.toBeInstanceOf(
      ActionError,
    );
    expect(await readFile(path.join(dir, 'data', 'config', 'db.sqlite'), 'utf8')).toBe('current');
    expect(await readdir(outside)).toEqual([]);
    expect((await readdir(apps)).filter((f) => f.startsWith('.restore-'))).toEqual([]);
  });

  it('refuses a backup of another app, a symlinked archive and an unknown file', async () => {
    const { fileName } = await withBackup('mine', okEntries());
    const ctx = ctxOf();
    await rejectsWith(
      appRestore({ appId: 'mine', fileName: 'other-20261130-030000.tar.zst' }, ctx, COMPRESSION),
      'invalid_params',
    );
    await writeFile(path.join(outside, 'x.tar.zst'), compress(makeTar(okEntries('evil'))));
    const link = 'mine-20261130-040000.tar.zst';
    await symlink(path.join(outside, 'x.tar.zst'), path.join(backups, 'mine', link));
    await rejectsWith(appRestore({ appId: 'mine', fileName: link }, ctx, COMPRESSION), 'bad_path');
    await rejectsWith(
      appRestore({ appId: 'mine', fileName: 'mine-20200101-000000.tar.zst' }, ctx, COMPRESSION),
      'not_found',
    );
    expect(fileName).toBeTruthy();
    expect((await lstat(path.join(apps, 'mine', 'data'))).isDirectory()).toBe(true);
  });

  it('keeps owners only as root', () => {
    expect(appExtractArgs('/a.tar.zst', '/s', 'zstd', true)).toContain('--same-owner');
    expect(appExtractArgs('/a.tar.zst', '/s', 'zstd', false)).toContain('--no-same-owner');
    expect(() => appExtractArgs('a.tar.zst', '/s')).toThrow(ActionError);
  });
});

describe('cleanupStaleAppRestores', () => {
  it('removes staging folders and partial archives of a dead agent, nothing else', async () => {
    const stale = path.join(apps, '.restore-vault-0123456789ab');
    await mkdir(path.join(stale, 'out', 'data'), { recursive: true });
    await writeFile(path.join(stale, 'archive'), 'x');
    await mkdir(path.join(apps, '.restore-other'));
    await symlink(outside, path.join(apps, '.restore-evil-0123456789ab'));
    await writeFile(path.join(outside, 'keep'), 'x');
    await makeApp('vault');
    await mkdir(path.join(backups, 'vault'), { recursive: true });
    await writeFile(
      path.join(backups, 'vault', '.vault-20261130-030000.tar.zst.0123abcd.partial'),
      'p',
    );
    await writeFile(path.join(backups, 'vault', 'vault-20261130-030000.tar.zst'), 'ok');

    const removed = await cleanupStaleAppRestores(root);
    expect(removed).toHaveLength(2);
    expect((await readdir(apps)).sort()).toEqual([
      '.restore-evil-0123456789ab',
      '.restore-other',
      'vault',
    ]);
    expect(await readdir(path.join(backups, 'vault'))).toEqual(['vault-20261130-030000.tar.zst']);
    expect(await readdir(outside)).toEqual(['keep']);
    expect(await cleanupStaleAppRestores(path.join(base, 'missing'))).toEqual([]);
  });
});

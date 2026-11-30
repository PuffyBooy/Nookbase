import { randomBytes } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import {
  APP_BACKUPS_DIR,
  APP_BACKUP_MAX_FILES,
  GAME_ARCHIVE_ROOT,
  appIdSchema,
  type AppBackupData,
  type AppBackupsData,
  type AppRestoreData,
  type RpcParams,
} from '@hz/shared';
import { resolveAppDir } from './app-remove.js';
import { LABEL_DIR } from './compose-guard.js';
import { acquireDirLock } from './dir-lock.js';
import {
  applyRetention,
  backupFilePattern,
  backupStamp,
  ensureBackupDir,
  tarArgs,
} from './game-backup.js';
import { removeTree } from './game-remove.js';
import {
  RESTORE_STAGING_PREFIX,
  TAR_TIMEOUT_MS,
  TransferFailure,
  listAndCheckArchive,
  type Compression,
  verifyExtractedTree,
} from './game-transfer.js';
import { BEFORE_RESTORE_DIR } from './game-restore.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * M29 backups per app (packages/shared/src/agent-apps.ts).
 *
 * Every path is built from the validated appId: /opt/homelab/apps/<appId>/data
 * is archived to /opt/homelab/app-backups/<appId>/<appId>-YYYYMMDD-HHMMSS.tar.zst.
 * Folders are checked one level at a time without following symlinks.
 *
 * Unlike game.restore the archive keeps owners and permissions (databases such
 * as PostgreSQL need their uid and 0700). The archive was written by this agent
 * into a root-only folder; members are still listed and checked first (no
 * links, devices, absolute or `..` paths) and setuid/setgid bits are cleared.
 */

export const APP_BACKUP_TIMEOUT_MS = 2 * 60 * 60_000;

interface RunningDocker {
  listContainers(opts: { all: boolean; filters: string }): Promise<unknown[]>;
}

async function appDataDir(
  appId: string,
  ctx: ActionContext,
): Promise<{ dir: string; root: string }> {
  if (!appIdSchema.safeParse(appId).success) throw new ActionError('bad_path', 'invalid appId');
  const dir = await resolveAppDir(appId, ctx.homelabRoot);
  if (dir === null) throw new ActionError('not_found', 'app folder not found', false);
  return { dir, root: path.dirname(path.dirname(dir)) };
}

/** Real directory /opt/homelab/app-backups/<appId>, or null when missing. */
async function existingBackupDir(root: string, appId: string): Promise<string | null> {
  const base = path.join(root, APP_BACKUPS_DIR);
  const dir = path.join(base, appId);
  for (const p of [base, dir]) {
    const st = await lstat(p).catch(() => null);
    if (!st) return null;
    if (!st.isDirectory() || (await realpath(p).catch(() => null)) !== p) {
      throw new ActionError('bad_path', 'backup folder must be a real directory');
    }
  }
  return dir;
}

/** A container of the app runs (compose working_dir label). True when docker cannot tell. */
export async function appRunning(ctx: ActionContext, dir: string): Promise<boolean> {
  const docker = ctx.host.docker as unknown as RunningDocker | null;
  if (!docker) return false;
  try {
    const list = await docker.listContainers({
      all: false,
      filters: JSON.stringify({ label: [`${LABEL_DIR}=${dir}`] }),
    });
    return list.length > 0;
  } catch {
    return true;
  }
}

export async function appBackup(
  params: RpcParams<'app.backup'>,
  ctx: ActionContext,
  now: () => Date = () => new Date(),
): Promise<AppBackupData> {
  const { dir, root } = await appDataDir(params.appId, ctx);
  const data = path.join(dir, GAME_ARCHIVE_ROOT);
  const st = await lstat(data).catch(() => null);
  if (!st) throw new ActionError('not_found', 'the app has no data folder', false);
  if (!st.isDirectory()) throw new ActionError('bad_path', 'data is not a directory');
  const backupDir = await ensureBackupDir(root, params.appId, APP_BACKUPS_DIR);

  const release = acquireDirLock(dir);
  const file = `${params.appId}-${backupStamp(now())}.tar.zst`;
  const target = path.join(backupDir, file);
  const tmp = path.join(backupDir, `.${file}.${randomBytes(4).toString('hex')}.partial`);
  let tmpCreated = false;
  try {
    if (await lstat(target).catch(() => null)) {
      throw new ActionError('busy', 'a backup with this time stamp exists', false);
    }
    // O_EXCL: fails on anything existing, symlinks included. tar then truncates this file.
    const fh = await open(tmp, 'wx', 0o600);
    tmpCreated = true;
    await fh.close();
    const r = await ctx.run('tar', tarArgs(tmp, dir), {
      timeoutMs: APP_BACKUP_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    if (r.error === 'not_found') throw new ActionError('failed', 'tar not available');
    if (r.error === 'timeout') throw new ActionError('timeout', 'backup timed out');
    if (r.error) throw new ActionError('failed', `tar failed (${r.error})`);
    // GNU tar: 1 = some files changed while being read (the app keeps running).
    if (r.code !== 0 && r.code !== 1)
      throw new ActionError('failed', `tar failed (exit ${r.code})`);
    await chmod(tmp, 0o600);
    await rename(tmp, target);
    tmpCreated = false;
    const size = (await stat(target)).size;
    await applyRetention(backupDir, params.appId, params.keep);
    ctx.log.info('app backup written', { appId: params.appId, sizeBytes: size });
    return { fileName: file, sizeBytes: size, changed: r.code === 1 };
  } finally {
    if (tmpCreated) await unlink(tmp).catch(() => undefined);
    release();
  }
}

export async function appBackups(
  params: RpcParams<'app.backups'>,
  ctx: ActionContext,
): Promise<AppBackupsData> {
  if (!appIdSchema.safeParse(params.appId).success) {
    throw new ActionError('bad_path', 'invalid appId');
  }
  const root = await realpath(ctx.homelabRoot).catch(() => null);
  if (root === null) throw new ActionError('bad_path', 'homelab root missing');
  const dir = await existingBackupDir(root, params.appId);
  if (dir === null) return { files: [] };
  const re = backupFilePattern(params.appId);
  const names = (await readdir(dir))
    .filter((f) => re.test(f))
    .sort()
    .reverse();
  const files: AppBackupsData['files'] = [];
  for (const f of names.slice(0, APP_BACKUP_MAX_FILES)) {
    const st = await lstat(path.join(dir, f)).catch(() => null);
    if (!st?.isFile()) continue;
    files.push({ fileName: f, sizeBytes: st.size, mtimeMs: Math.max(0, Math.round(st.mtimeMs)) });
  }
  return { files };
}

/** Archive extract that keeps owners and permissions (see the file comment). */
export function appExtractArgs(
  archive: string,
  staging: string,
  c: Compression = 'zstd',
  /** Only root can keep owners (the agent runs as 0:0; tests may not). */
  sameOwner: boolean = process.getuid?.() === 0,
): string[] {
  if (!path.isAbsolute(archive) || !path.isAbsolute(staging)) {
    throw new ActionError('bad_path', 'paths must be absolute');
  }
  return [
    '--extract',
    c === 'zstd' ? '--zstd' : '--gzip',
    '--force-local',
    sameOwner ? '--same-owner' : '--no-same-owner',
    '--numeric-owner',
    '--same-permissions',
    '--keep-old-files',
    '--no-acls',
    '--no-xattrs',
    '--no-selinux',
    '--file',
    archive,
    '--directory',
    staging,
    '--',
    GAME_ARCHIVE_ROOT,
  ];
}

export async function appRestore(
  params: RpcParams<'app.restore'>,
  ctx: ActionContext,
  /** Tests without a zstd binary use gzip archives. */
  compression: Compression = 'zstd',
): Promise<AppRestoreData> {
  if (!backupFilePattern(params.appId).test(params.fileName)) {
    throw new ActionError('invalid_params', 'backup of another app');
  }
  const { dir, root } = await appDataDir(params.appId, ctx);
  const backupDir = await existingBackupDir(root, params.appId);
  if (backupDir === null) throw new ActionError('not_found', 'backup not found', false);
  const archive = path.join(backupDir, params.fileName);
  const ast = await lstat(archive).catch(() => null);
  if (!ast) throw new ActionError('not_found', 'backup not found', false);
  if (!ast.isFile()) throw new ActionError('bad_path', 'backup is not a regular file');
  if (await appRunning(ctx, dir)) throw new ActionError('busy', 'the app is running', false);

  const release = acquireDirLock(dir);
  const staging = path.join(
    path.dirname(dir),
    `${RESTORE_STAGING_PREFIX}${params.appId}-${randomBytes(6).toString('hex')}`,
  );
  try {
    try {
      await mkdir(staging, { mode: 0o700 });
    } catch {
      throw new ActionError('failed', 'staging failed');
    }
    const listing = await listAndCheckArchive(ctx.spawn, archive, compression, () => undefined);
    const x = await ctx.run('tar', appExtractArgs(archive, staging, compression), {
      timeoutMs: TAR_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    if (x.error === 'not_found') throw new ActionError('failed', 'tar not available');
    if (x.error || x.code !== 0) throw new ActionError('failed', 'extracting failed');
    const staged = path.join(staging, GAME_ARCHIVE_ROOT);
    // No owner: keep the archive's owners; special bits are cleared, links refused.
    const entries = await verifyExtractedTree(staged);
    if (await appRunning(ctx, dir)) throw new ActionError('busy', 'the app is running', false);

    const again = await resolveAppDir(params.appId, ctx.homelabRoot);
    if (again !== dir) throw new ActionError('bad_path', 'app folder changed meanwhile');
    const data = path.join(dir, GAME_ARCHIVE_ROOT);
    const dst = await lstat(data).catch(() => null);
    if (dst && !dst.isDirectory()) throw new ActionError('bad_path', 'data is not a directory');
    const before = path.join(dir, BEFORE_RESTORE_DIR);
    const bst = await lstat(before).catch(() => null);
    if (bst) {
      try {
        if (bst.isDirectory()) await removeTree(before, bst.dev);
        else await rm(before, { force: true });
      } catch {
        throw new ActionError('failed', 'removing the previous pre-restore copy failed');
      }
    }
    if (dst) {
      try {
        await rename(data, before);
      } catch {
        throw new ActionError('failed', 'moving the old data folder failed');
      }
    }
    try {
      await rename(staged, data);
    } catch {
      if (dst) await rename(before, data).catch(() => undefined);
      throw new ActionError('failed', 'moving the restored data folder failed');
    }
    ctx.log.info('app restored', { appId: params.appId, entries, listed: listing.entries });
    return { entries };
  } catch (err) {
    if (err instanceof ActionError) throw err;
    if (err instanceof TransferFailure) throw new ActionError('failed', err.message);
    throw new ActionError('failed', 'restore failed');
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    release();
  }
}

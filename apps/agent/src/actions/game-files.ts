import { constants, type FileHandle } from 'node:fs/promises';
import { lchown, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { PACK_CONFIG_FILE_MAX, packConfigPathSchema, type RpcParams } from '@hz/shared';
import { GAME_NAME, resolveGameDir } from './game-common.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * M27 game.files.write: config files of a modpack below
 * /opt/homelab/games/<gameId>/data/{config,defaultconfigs}/.
 *
 * - The path is checked again here (schema): fixed roots, no dot parts, text
 *   config types only.
 * - data must be a real directory; every existing part below it must be a real
 *   directory too (lstat, never followed); missing ones are created 0755 with
 *   the owner of data.
 * - An existing target must be a regular file (a symlink or folder is refused).
 * - The content goes to a temp file opened with O_EXCL|O_NOFOLLOW in the same
 *   folder, then rename() replaces the target atomically.
 */

export type ChownFn = (p: string, uid: number, gid: number) => Promise<void>;

async function realDirOf(p: string): Promise<{ uid: number; gid: number } | null> {
  const st = await lstat(p).catch(() => null);
  if (!st) return null;
  if (!st.isDirectory() || (await realpath(p).catch(() => null)) !== p) {
    throw new ActionError('bad_path', `${path.basename(p)} must be a real directory`);
  }
  return { uid: st.uid, gid: st.gid };
}

async function writeAll(fh: FileHandle, buf: Buffer): Promise<void> {
  let off = 0;
  while (off < buf.length) {
    const { bytesWritten } = await fh.write(buf, off, buf.length - off);
    off += bytesWritten;
  }
}

export async function gameFilesWriteWith(
  params: RpcParams<'game.files.write'>,
  ctx: ActionContext,
  opts: { chown?: ChownFn } = {},
): Promise<{ written: number }> {
  const chown = opts.chown ?? lchown;
  if (!GAME_NAME.test(params.gameId)) throw new ActionError('bad_path', 'invalid game name');
  const game = await resolveGameDir(
    path.join(ctx.homelabRoot, 'games', params.gameId),
    ctx.homelabRoot,
  );
  if (path.basename(game.dir) !== params.gameId) {
    throw new ActionError('bad_path', 'game folder mismatch');
  }
  const data = path.join(game.dir, 'data');
  const owner = await realDirOf(data);
  if (!owner) throw new ActionError('not_found', 'the game has no data folder', false);

  let written = 0;
  for (const f of params.files) {
    if (!packConfigPathSchema.safeParse(f.path).success) {
      throw new ActionError('bad_path', 'path not allowed');
    }
    const body = Buffer.from(f.data, 'base64');
    if (body.length > PACK_CONFIG_FILE_MAX) {
      throw new ActionError('invalid_params', 'file too large', false);
    }
    const parts = f.path.split('/');
    const fileName = parts.pop() ?? '';
    let dir = data;
    for (const part of parts) {
      dir = path.join(dir, part);
      if (!(await realDirOf(dir))) {
        try {
          await mkdir(dir, { mode: 0o755 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw new ActionError('failed', 'creating the folder failed', false);
          }
        }
        // Checked again: something may have raced a symlink in.
        if (!(await realDirOf(dir))) throw new ActionError('bad_path', 'folder vanished');
        await chown(dir, owner.uid, owner.gid).catch(() => undefined);
      }
    }
    const target = path.join(dir, fileName);
    if (path.relative(data, target).split(path.sep)[0] === '..') {
      throw new ActionError('bad_path', 'outside of data');
    }
    const st = await lstat(target).catch(() => null);
    if (st && !st.isFile()) throw new ActionError('bad_path', `${fileName} is not a regular file`);
    const tmp = path.join(dir, `.hz-${randomBytes(6).toString('hex')}.part`);
    const fh = await open(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o644,
    );
    try {
      await writeAll(fh, body);
      await fh.sync();
      await fh.chown(owner.uid, owner.gid).catch(() => undefined);
      await fh.close();
      await rename(tmp, target);
    } catch (err) {
      await fh.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
      if (err instanceof ActionError) throw err;
      throw new ActionError('failed', 'writing the file failed', false);
    }
    written += 1;
  }
  ctx.log.info('pack config written', { game: params.gameId, files: written });
  return { written };
}

export function gameFilesWrite(
  params: RpcParams<'game.files.write'>,
  ctx: ActionContext,
): Promise<{ written: number }> {
  return gameFilesWriteWith(params, ctx);
}

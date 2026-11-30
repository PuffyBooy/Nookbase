import { lstat, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { RpcParams } from '@hz/shared';
import { GAME_NAME, resolveGameDir } from './game-common.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * M27 game.world.remove: deletes /opt/homelab/games/<gameId>/data/worlds/<world>.
 *
 * The game folder, data and worlds must be real directories (realpath equals
 * the expected path), and so must the world folder itself. It is first renamed
 * to a hidden name in the same folder (so a half deleted world is never picked
 * up again), then removed; rm never follows symlinks inside, it unlinks them.
 */

const WORLD_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

async function realDir(p: string): Promise<boolean> {
  const st = await lstat(p).catch(() => null);
  if (!st) return false;
  if (!st.isDirectory() || (await realpath(p).catch(() => null)) !== p) {
    throw new ActionError('bad_path', `${path.basename(p)} must be a real directory`);
  }
  return true;
}

export async function gameWorldRemove(
  params: RpcParams<'game.world.remove'>,
  ctx: ActionContext,
): Promise<{ removed: boolean }> {
  if (!GAME_NAME.test(params.gameId)) throw new ActionError('bad_path', 'invalid game name');
  if (!WORLD_RE.test(params.world)) throw new ActionError('bad_path', 'invalid world name');
  const game = await resolveGameDir(
    path.join(ctx.homelabRoot, 'games', params.gameId),
    ctx.homelabRoot,
  );
  if (path.basename(game.dir) !== params.gameId) {
    throw new ActionError('bad_path', 'game folder mismatch');
  }
  const data = path.join(game.dir, 'data');
  if (!(await realDir(data))) return { removed: false };
  const worlds = path.join(data, 'worlds');
  if (!(await realDir(worlds))) return { removed: false };
  const dir = path.join(worlds, params.world);
  if (!(await realDir(dir))) return { removed: false };
  const trash = path.join(worlds, `.removing-${randomBytes(6).toString('hex')}`);
  await rename(dir, trash);
  await rm(trash, { recursive: true, force: true });
  ctx.log.info('world removed', { game: params.gameId, world: params.world });
  return { removed: true };
}

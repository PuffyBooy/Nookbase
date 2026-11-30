import { lchown, lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ActionError } from './types.js';

/**
 * M29 compose.write `dataDirs`: creates <dir>/data and <dir>/data/<name> one
 * level at a time, never through a symlink (lstat; mkdir without `recursive`),
 * and hands folders it created to PUID:PGID (1000:1000, the value every app
 * template passes as user) so images that do not run as root can write.
 * Existing folders keep their owner. Without the rights to chown (agent not
 * root) the folders stay as they are.
 */

export const APP_UID = 1000;
export const APP_GID = 1000;
const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export type Chown = (p: string, uid: number, gid: number) => Promise<void>;

export async function ensureDataDirs(
  dir: string,
  names: readonly string[],
  chown: Chown = lchown,
): Promise<string[]> {
  for (const n of names) {
    if (!NAME.test(n) || n === '.' || n === '..') {
      throw new ActionError('invalid_params', 'invalid data folder name');
    }
  }
  const data = path.join(dir, 'data');
  const created: string[] = [];
  for (const p of [data, ...names.map((n) => path.join(data, n))]) {
    let st = await lstat(p).catch(() => null);
    let made = false;
    if (!st) {
      try {
        await mkdir(p, { mode: 0o755 });
        made = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new ActionError('failed', 'creating a data folder failed');
        }
      }
      st = await lstat(p).catch(() => null);
    }
    if (!st?.isDirectory()) {
      throw new ActionError('bad_path', 'data folder must be a real directory');
    }
    if (made) {
      created.push(p);
      try {
        // lchown never follows a symlink; p was just created as a directory.
        await chown(p, APP_UID, APP_GID);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EPERM' && code !== 'EINVAL') {
          throw new ActionError('failed', 'setting the owner of a data folder failed');
        }
      }
    }
  }
  return created;
}

import { mkdir, open, readdir, rename, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { DOOR_IMAGE_MAX_BYTES, detectGoalImageType, doorImageIdSchema } from '@hz/shared';
import { randomToken } from '../crypto.js';

export type DoorImageType = 'image/png' | 'image/jpeg' | 'image/webp';

/**
 * Ring snapshots under `<HZ_DATA_DIR>/door/<id>` (mode 0600, folder 0700), only
 * local, never sent to anyone else. The id is `<ms>-<16 random>`: the time of the
 * ring names the file, so pruning needs no second store. Ids are checked with
 * doorImageIdSchema before any path is built and the path must stay in the folder.
 * The type is not stored: it is the magic bytes, checked again on every read.
 */
export class DoorImages {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = resolve(dataDir, 'door');
  }

  private path(id: string): string {
    const safe = doorImageIdSchema.parse(id);
    const p = join(this.dir, safe);
    if (!p.startsWith(`${this.dir}${sep}`)) throw new Error('path outside image dir');
    return p;
  }

  /** Stores a snapshot taken at `at` and returns its id. Atomic (temp file + rename). */
  async write(at: number, data: Buffer): Promise<string> {
    const id = `${String(Math.trunc(at)).padStart(13, '0')}-${randomToken(12).slice(0, 16)}`;
    const final = this.path(id);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, `.${id}.${randomToken(8)}.tmp`);
    const fh = await open(tmp, 'wx', 0o600);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } catch (err) {
      await fh.close();
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    await fh.close();
    try {
      await rename(tmp, final);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    return id;
  }

  /** The image and its type, or null (missing, expired, too big, not an image). */
  async read(id: string): Promise<{ data: Buffer; type: DoorImageType } | null> {
    if (!doorImageIdSchema.safeParse(id).success) return null;
    let fh;
    try {
      fh = await open(this.path(id), 'r');
    } catch {
      return null;
    }
    try {
      // Checks and read on the same handle (no second open by path).
      const st = await fh.stat();
      if (!st.isFile() || st.size === 0 || st.size > DOOR_IMAGE_MAX_BYTES) return null;
      const data = await fh.readFile();
      if (data.length > DOOR_IMAGE_MAX_BYTES) return null;
      const type = detectGoalImageType(data);
      return type === null ? null : { data, type };
    } finally {
      await fh.close();
    }
  }

  /** Deletes snapshots taken before `before` (and stale temp files). Returns the count. */
  async prune(before: number): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      const ms = Number(name.replace(/^\./, '').slice(0, 13));
      if (!/^\.?\d{13}-/.test(name) || !Number.isFinite(ms) || ms >= before) continue;
      const p = join(this.dir, name);
      if (!p.startsWith(`${this.dir}${sep}`)) continue;
      try {
        await unlink(p);
        removed += 1;
      } catch {
        // Already gone.
      }
    }
    return removed;
  }
}

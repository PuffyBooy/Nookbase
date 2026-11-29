import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  detectGoalImageType,
  FINANCE_IMAGE_MAX_BYTES,
  goalIdSchema,
  type FINANCE_IMAGE_TYPES,
} from '@hz/shared';
import { randomToken } from '../crypto.js';

export type GoalImageType = (typeof FINANCE_IMAGE_TYPES)[number];

/**
 * Pictures of savings goals under `<HZ_DATA_DIR>/finance/<goalId>` (mode 0600).
 * The goal id is checked with goalIdSchema before any path is built, and the
 * resolved path must stay inside the folder. The type is not stored: it is the
 * magic bytes of the file, checked again on every read.
 */
export class GoalImages {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = resolve(dataDir, 'finance');
  }

  private path(goalId: string): string {
    const id = goalIdSchema.parse(goalId);
    const p = join(this.dir, id);
    if (!p.startsWith(`${this.dir}${sep}`)) throw new Error('path outside image dir');
    return p;
  }

  /** Writes atomically (temp file with O_EXCL, then rename). */
  async write(goalId: string, data: Buffer): Promise<void> {
    const final = this.path(goalId);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, `.${goalIdSchema.parse(goalId)}.${randomToken(8)}.tmp`);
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
  }

  /** The image and its detected type, or null (missing, too big, not an allowed image). */
  async read(goalId: string): Promise<{ data: Buffer; type: GoalImageType } | null> {
    const p = this.path(goalId);
    let fh;
    try {
      fh = await open(p, 'r');
    } catch {
      return null;
    }
    try {
      // Checks and read on the same handle (no second open by path).
      const st = await fh.stat();
      if (!st.isFile() || st.size === 0 || st.size > FINANCE_IMAGE_MAX_BYTES) return null;
      const data = await fh.readFile();
      if (data.length > FINANCE_IMAGE_MAX_BYTES) return null;
      const type = detectGoalImageType(data);
      return type === null ? null : { data, type };
    } finally {
      await fh.close();
    }
  }

  async remove(goalId: string): Promise<void> {
    await unlink(this.path(goalId)).catch((err: unknown) => {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') return;
      throw err;
    });
  }
}

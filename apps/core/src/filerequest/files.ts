import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileRequestFolderSchema, fileRequestIdSchema, sanitizeUploadName } from '@hz/shared';

const { O_WRONLY, O_RDONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = constants;
/** Quarantine below the root; a folder name can never start with a dot. */
export const QUARANTINE_DIR = '.quarantine';
const PART = '.part';
/** Errors of `link` on filesystems without hard links (SMB/CIFS) or across mounts. */
const NO_LINK = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK']);
/** "teil (2).stl" … "teil (100).stl", then give up. */
const MAX_NAME_TRIES = 100;

export class PathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathError';
  }
}

function code(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined;
}

function id(v: string): string {
  if (!fileRequestIdSchema.safeParse(v).success) throw new PathError('bad id');
  return v;
}

/**
 * Files of the Datei-Sammel-Links below one root (HZ_FILE_REQUEST_DIR):
 *   <root>/.quarantine/<linkId>/<uploadId>(.part)   every upload, 0600
 *   <root>/<folder>/<name>                          after release
 * Paths are only ever built from generated ids, a checked folder name and a sanitized
 * file name (never a client path). Every directory on the way must be a real directory
 * (no symlink); files are created with O_CREAT|O_EXCL|O_NOFOLLOW and never overwritten.
 */
export class FileStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private inside(p: string): string {
    const abs = resolve(p);
    if (abs !== this.root && !abs.startsWith(this.root + sep)) throw new PathError('outside root');
    return abs;
  }

  /** Creates the directory if missing; it must then be a real directory, not a symlink. */
  private async realDir(dir: string): Promise<string> {
    const abs = this.inside(dir);
    try {
      await mkdir(abs, { mode: 0o750 });
    } catch (err) {
      if (code(err) !== 'EEXIST') throw err;
    }
    const st = await lstat(abs);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new PathError('not a directory');
    return abs;
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o750 });
    const st = await lstat(this.root);
    if (!st.isDirectory()) throw new PathError('root is not a directory');
    await this.realDir(join(this.root, QUARANTINE_DIR));
  }

  private async quarantineDir(linkId: string): Promise<string> {
    await this.realDir(join(this.root, QUARANTINE_DIR));
    return this.realDir(join(this.root, QUARANTINE_DIR, id(linkId)));
  }

  /** Path of a finished upload in quarantine. */
  quarantined(linkId: string, uploadId: string): string {
    return this.inside(join(this.root, QUARANTINE_DIR, id(linkId), id(uploadId)));
  }

  /** New part file for an upload: O_EXCL|O_NOFOLLOW, 0600. */
  async createPart(linkId: string, uploadId: string): Promise<{ fh: FileHandle; path: string }> {
    const dir = await this.quarantineDir(linkId);
    const path = join(dir, `${id(uploadId)}${PART}`);
    const fh = await open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    return { fh, path };
  }

  /** The part file is complete and checked: rename it (same directory) to its final name. */
  async finishPart(linkId: string, uploadId: string): Promise<void> {
    const final = this.quarantined(linkId, uploadId);
    await rename(`${final}${PART}`, final);
  }

  async discard(path: string): Promise<void> {
    await unlink(this.inside(path)).catch(() => undefined);
  }

  /** Deletes a file in quarantine (missing is fine). */
  async removeQuarantined(linkId: string, uploadId: string): Promise<void> {
    await unlink(this.quarantined(linkId, uploadId)).catch((err: unknown) => {
      if (code(err) !== 'ENOENT') throw err;
    });
  }

  /** Removes part files left by a crash (start-up). Returns the count. */
  async cleanupParts(): Promise<number> {
    let n = 0;
    let links: string[];
    try {
      links = await readdir(join(this.root, QUARANTINE_DIR));
    } catch {
      return 0;
    }
    for (const l of links) {
      if (!fileRequestIdSchema.safeParse(l).success) continue;
      const dir = join(this.root, QUARANTINE_DIR, l);
      const st = await lstat(dir).catch(() => null);
      if (!st?.isDirectory() || st.isSymbolicLink()) continue;
      for (const f of await readdir(dir).catch(() => [] as string[])) {
        if (!f.endsWith(PART)) continue;
        await unlink(join(dir, f)).catch(() => undefined);
        n += 1;
      }
    }
    return n;
  }

  /**
   * Moves a quarantined upload to <root>/<folder>/<name> without ever overwriting: a hard
   * link (fails on an existing name or symlink), or where that is not possible an
   * O_CREAT|O_EXCL|O_NOFOLLOW copy. On a taken name "name (2).ext" and so on. Returns the
   * path relative to the root.
   */
  async release(linkId: string, uploadId: string, folder: string, name: string): Promise<string> {
    if (!fileRequestFolderSchema.safeParse(folder).success) throw new PathError('bad folder');
    if (sanitizeUploadName(name) !== name) throw new PathError('bad name');
    const dir = await this.realDir(join(this.root, folder));
    const src = this.quarantined(linkId, uploadId);
    const dot = name.lastIndexOf('.');
    const stem = name.slice(0, dot);
    const ext = name.slice(dot);
    for (let i = 1; i <= MAX_NAME_TRIES; i += 1) {
      const candidate = i === 1 ? name : `${stem} (${i})${ext}`;
      const dest = this.inside(join(dir, candidate));
      try {
        await link(src, dest);
      } catch (err) {
        const c = code(err);
        if (c === 'EEXIST') continue;
        if (c === undefined || !NO_LINK.has(c)) throw err;
        if (!(await this.copyExclusive(src, dest))) continue;
      }
      await this.readable(dest);
      await unlink(src);
      return `${folder}/${candidate}`;
    }
    throw new PathError('no free name');
  }

  /** Released files are readable for the group (NAS users), set on the handle. */
  private async readable(dest: string): Promise<void> {
    const fh = await open(dest, O_RDONLY | O_NOFOLLOW);
    try {
      await fh.chmod(0o640);
    } finally {
      await fh.close();
    }
  }

  /** False when the name is taken. */
  private async copyExclusive(src: string, dest: string): Promise<boolean> {
    let out: FileHandle;
    try {
      out = await open(dest, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o640);
    } catch (err) {
      if (code(err) === 'EEXIST') return false;
      throw err;
    }
    let input: FileHandle | null = null;
    try {
      input = await open(src, O_RDONLY | O_NOFOLLOW);
      await pipeline(input.createReadStream(), out.createWriteStream());
      return true;
    } catch (err) {
      await unlink(dest).catch(() => undefined);
      throw err;
    } finally {
      await input?.close().catch(() => undefined);
      await out.close().catch(() => undefined);
    }
  }
}

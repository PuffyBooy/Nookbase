import { constants } from 'node:fs';
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  statfs,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  FILE_REQUEST_MIN_FREE_BYTES,
  FILE_REQUEST_MIN_FREE_RATIO,
  fileRequestFolderSchema,
  fileRequestIdSchema,
  sanitizeUploadName,
} from '@hz/shared';

const { O_WRONLY, O_RDONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY } = constants;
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

export interface DiskSpace {
  /** Bytes an unprivileged process may still write. */
  free: number;
  total: number;
}
export type DiskProbe = (path: string) => Promise<DiskSpace>;

export const statfsProbe: DiskProbe = async (path) => {
  const s = await statfs(path);
  return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
};

/** After writing `need` more bytes, at least 5 % and 2 GB stay free. */
export function enoughSpace(d: DiskSpace, need: number): boolean {
  const keep = Math.max(d.total * FILE_REQUEST_MIN_FREE_RATIO, FILE_REQUEST_MIN_FREE_BYTES);
  return d.free - need >= keep;
}

function code(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined;
}

function id(v: string): string {
  if (!fileRequestIdSchema.safeParse(v).success) throw new PathError('bad id');
  return v;
}

/** Inode identity of a file we opened ourselves. */
interface Ident {
  ino: number;
  dev: number;
}

async function ident(fh: FileHandle): Promise<Ident> {
  const st = await fh.stat();
  return { ino: st.ino, dev: st.dev };
}

function under(base: string, p: string): boolean {
  return p === base || p.startsWith(base + sep);
}

/**
 * Files of the Datei-Sammel-Links:
 *   <quarantine>/<linkId>/<uploadId>(.part)   every upload, 0600 (below HZ_DATA_DIR)
 *   <root>/<folder>/<name>                    after release (HZ_FILE_REQUEST_DIR, NAS)
 * Paths are only ever built from generated ids, a checked folder name and a sanitized
 * file name (never a client path). Every directory on the way is opened with
 * O_DIRECTORY|O_NOFOLLOW (a symlink fails); files are created with O_CREAT|O_EXCL|
 * O_NOFOLLOW and never overwritten. Node has no openat, so after each write the real
 * path and the inode of the new file are compared with what was meant; on a mismatch
 * (a directory swapped for a symlink in between) the file is removed again.
 */
export class FileStore {
  readonly root: string;
  readonly quarantineRoot: string;
  /** statfs, replaceable in tests. */
  probe: DiskProbe;
  private realRoot: string | null = null;
  private realQuarantine: string | null = null;

  constructor(root: string, quarantineRoot: string, probe: DiskProbe = statfsProbe) {
    this.root = resolve(root);
    this.quarantineRoot = resolve(quarantineRoot);
    if (under(this.quarantineRoot, this.root)) {
      throw new PathError('target root inside the quarantine');
    }
    this.probe = probe;
  }

  /** Room for `need` more bytes on the quarantine and/or the target filesystem. */
  async hasSpace(need: number, where: 'quarantine' | 'target' | 'both'): Promise<boolean> {
    const paths =
      where === 'both'
        ? [this.quarantineRoot, this.root]
        : [where === 'quarantine' ? this.quarantineRoot : this.root];
    for (const p of paths) {
      try {
        if (!enoughSpace(await this.probe(p), need)) return false;
      } catch {
        return false;
      }
    }
    return true;
  }

  /** Creates the directory if missing; it must be a real directory, not a symlink. */
  private async realDir(dir: string, base: string): Promise<string> {
    const abs = resolve(dir);
    if (!under(base, abs)) throw new PathError('outside root');
    try {
      await mkdir(abs, { mode: 0o750 });
    } catch (err) {
      if (code(err) !== 'EEXIST') throw err;
    }
    let fh: FileHandle;
    try {
      fh = await open(abs, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    } catch (err) {
      const c = code(err);
      if (c === 'ELOOP' || c === 'ENOTDIR') throw new PathError('not a directory');
      throw err;
    }
    try {
      if (!(await fh.stat()).isDirectory()) throw new PathError('not a directory');
    } finally {
      await fh.close();
    }
    return abs;
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o750 });
    await mkdir(this.quarantineRoot, { recursive: true, mode: 0o700 });
    for (const p of [this.root, this.quarantineRoot]) {
      const st = await lstat(p);
      if (!st.isDirectory()) throw new PathError('not a directory');
    }
    this.realRoot = await realpath(this.root);
    this.realQuarantine = await realpath(this.quarantineRoot);
    if (under(this.realQuarantine, this.realRoot)) {
      throw new PathError('target root inside the quarantine');
    }
  }

  private async reals(): Promise<{ root: string; quarantine: string }> {
    if (this.realRoot === null || this.realQuarantine === null) await this.init();
    return { root: this.realRoot ?? this.root, quarantine: this.realQuarantine ?? '' };
  }

  /**
   * The file at `path` is `file` (same inode) and really lies at `expected`; otherwise it
   * is removed and a PathError thrown.
   */
  private async verify(file: Ident, path: string, expected: string): Promise<void> {
    let ok: boolean;
    try {
      const [real, b] = await Promise.all([realpath(path), lstat(path)]);
      ok = real === expected && b.isFile() && file.ino === b.ino && file.dev === b.dev;
    } catch {
      ok = false;
    }
    if (!ok) {
      await unlink(path).catch(() => undefined);
      throw new PathError('path changed while writing');
    }
  }

  private async linkDir(linkId: string): Promise<string> {
    await this.realDir(this.quarantineRoot, this.quarantineRoot);
    return this.realDir(join(this.quarantineRoot, id(linkId)), this.quarantineRoot);
  }

  /** Path of a finished upload in quarantine. */
  quarantined(linkId: string, uploadId: string): string {
    return join(this.quarantineRoot, id(linkId), id(uploadId));
  }

  /** New part file for an upload: O_EXCL|O_NOFOLLOW, 0600, checked where it landed. */
  async createPart(linkId: string, uploadId: string): Promise<{ fh: FileHandle; path: string }> {
    const dir = await this.linkDir(linkId);
    const name = `${id(uploadId)}${PART}`;
    const path = join(dir, name);
    const fh = await open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
    try {
      const { quarantine } = await this.reals();
      await this.verify(await ident(fh), path, join(quarantine, linkId, name));
    } catch (err) {
      await fh.close().catch(() => undefined);
      throw err;
    }
    return { fh, path };
  }

  /** The part file is complete and checked: rename it (same directory) to its final name. */
  async finishPart(linkId: string, uploadId: string): Promise<void> {
    const final = this.quarantined(linkId, uploadId);
    await rename(`${final}${PART}`, final);
  }

  async discard(path: string): Promise<void> {
    const abs = resolve(path);
    if (!under(this.quarantineRoot, abs)) throw new PathError('outside quarantine');
    await unlink(abs).catch(() => undefined);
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
      links = await readdir(this.quarantineRoot);
    } catch {
      return 0;
    }
    for (const l of links) {
      if (!fileRequestIdSchema.safeParse(l).success) continue;
      const dir = join(this.quarantineRoot, l);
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
   * link where quarantine and target share a filesystem (fails on an existing name or a
   * symlink), otherwise an O_CREAT|O_EXCL|O_NOFOLLOW copy. On a taken name "name (2).ext"
   * and so on. The result is checked by real path and inode. Returns the path relative
   * to the root.
   */
  async release(linkId: string, uploadId: string, folder: string, name: string): Promise<string> {
    if (!fileRequestFolderSchema.safeParse(folder).success) throw new PathError('bad folder');
    if (sanitizeUploadName(name) !== name) throw new PathError('bad name');
    const reals = await this.reals();
    const dir = await this.realDir(join(this.root, folder), this.root);
    if (under(dir, this.quarantineRoot) || under(join(reals.root, folder), reals.quarantine)) {
      throw new PathError('folder is the quarantine');
    }
    const src = this.quarantined(linkId, uploadId);
    const input = await open(src, O_RDONLY | O_NOFOLLOW);
    try {
      // Readable for the group (NAS users); a hard link shares this inode.
      await input.chmod(0o640);
      const file = await ident(input);
      const dot = name.lastIndexOf('.');
      const stem = name.slice(0, dot);
      const ext = name.slice(dot);
      for (let i = 1; i <= MAX_NAME_TRIES; i += 1) {
        const candidate = i === 1 ? name : `${stem} (${i})${ext}`;
        const dest = join(dir, candidate);
        const expected = join(reals.root, folder, candidate);
        try {
          await link(src, dest);
          await this.verify(file, dest, expected);
        } catch (err) {
          const c = code(err);
          if (c === 'EEXIST') continue;
          if (c === undefined || !NO_LINK.has(c)) throw err;
          if (!(await this.copyExclusive(src, dest, expected))) continue;
        }
        await unlink(src);
        return `${folder}/${candidate}`;
      }
      throw new PathError('no free name');
    } finally {
      await input.close().catch(() => undefined);
    }
  }

  /** False when the name is taken. */
  private async copyExclusive(src: string, dest: string, expected: string): Promise<boolean> {
    let out: FileHandle;
    try {
      out = await open(dest, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o640);
    } catch (err) {
      if (code(err) === 'EEXIST') return false;
      throw err;
    }
    let input: FileHandle | null = null;
    try {
      const file = await ident(out);
      input = await open(src, O_RDONLY | O_NOFOLLOW);
      // Both streams close their handle at the end (autoClose); close() after is harmless.
      await pipeline(input.createReadStream(), out.createWriteStream());
      await this.verify(file, dest, expected);
      return true;
    } catch (err) {
      if (!(err instanceof PathError)) await unlink(dest).catch(() => undefined);
      throw err;
    } finally {
      await input?.close().catch(() => undefined);
      await out.close().catch(() => undefined);
    }
  }
}

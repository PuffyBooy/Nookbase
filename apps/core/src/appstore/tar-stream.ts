import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';

/**
 * Minimal streaming reader for a gzip'd tar (M29 catalog import, codeload
 * tarballs). Keeps only regular files the caller wants (small text files),
 * skips everything else without buffering it, and stops with TarError at the
 * first limit: compressed bytes, unpacked bytes, kept files, size of a kept
 * file. Never writes anything to disk; symlinks, devices and hard links are
 * ignored. The commit of a GitHub archive comes from the pax global header
 * (`comment=<sha>`).
 */

export class TarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarError';
  }
}

export interface TarLimits {
  maxCompressedBytes: number;
  maxUnpackedBytes: number;
  maxFiles: number;
  maxFileBytes: number;
}

export interface TarResult {
  /** path (pax/GNU long names resolved) -> UTF-8 content. */
  files: Map<string, string>;
  /** `comment` of the pax global header (git archive: the commit). */
  globalComment: string | null;
}

const BLOCK = 512;

function cString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function octal(buf: Buffer, start: number, len: number): number {
  const s = cString(buf, start, len).trim();
  if (!/^[0-7]{1,12}$/.test(s)) throw new TarError('invalid size field');
  return Number.parseInt(s, 8);
}

/** pax records "<len> key=value\n" -> Map (only the keys we use). */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp === -1 || sp - i > 10) break;
    const len = Number.parseInt(data.subarray(i, sp).toString('ascii'), 10);
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length) break;
    const rec = data.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) {
      const key = rec.slice(0, eq);
      if (key === 'path' || key === 'comment') out.set(key, rec.slice(eq + 1));
    }
    i += len;
  }
  return out;
}

const isZero = (b: Buffer): boolean => b.every((x) => x === 0);

/**
 * Reads the archive from `input` (gzip bytes). `want(path, size)` decides which
 * regular files are kept (their size must be <= maxFileBytes).
 */
export async function readTarGz(
  input: Readable,
  want: (path: string, size: number) => boolean,
  limits: TarLimits,
): Promise<TarResult> {
  const files = new Map<string, string>();
  let globalComment: string | null = null;
  let compressed = 0;
  let unpacked = 0;
  const gunzip = createGunzip();
  // pipe() does not forward errors: a failed or cut download must end the gunzip too.
  input.on('error', (err) => {
    gunzip.destroy(err instanceof TarError ? err : new TarError('download failed'));
  });
  const counted = input.on('data', (c: Buffer) => {
    compressed += c.length;
    if (compressed > limits.maxCompressedBytes) {
      input.destroy(new TarError('download too large'));
    }
  });

  // Parser state.
  let pending: Buffer = Buffer.alloc(0);
  let header: { path: string; type: string; size: number } | null = null;
  let remaining = 0;
  let padding = 0;
  let keep: Buffer[] | null = null;
  let special: Buffer[] | null = null;
  let nextPath: string | null = null;
  let ended = false;

  const finishEntry = (): void => {
    if (!header) return;
    const data = keep ? Buffer.concat(keep) : null;
    const spec = special ? Buffer.concat(special) : null;
    if (header.type === 'x' && spec) {
      nextPath = paxRecords(spec).get('path') ?? null;
    } else if (header.type === 'g' && spec) {
      globalComment = paxRecords(spec).get('comment') ?? globalComment;
    } else if (header.type === 'L' && spec) {
      nextPath = cString(spec, 0, spec.length);
    } else if (data) {
      files.set(header.path, data.toString('utf8'));
    }
    header = null;
    keep = null;
    special = null;
  };

  /** Body bytes of the current entry (closure: no narrowing of keep/special). */
  const collect = (part: Buffer): void => {
    if (keep) keep.push(Buffer.from(part));
    if (special) special.push(Buffer.from(part));
  };

  const onHeader = (h: Buffer): void => {
    if (isZero(h)) {
      ended = true;
      return;
    }
    const name = cString(h, 0, 100);
    const type = String.fromCharCode(h[156] ?? 0x30);
    const size = octal(h, 124, 12);
    const magic = cString(h, 257, 6);
    const prefix = magic.startsWith('ustar') ? cString(h, 345, 155) : '';
    const typeCh = type === '\0' ? '0' : type;
    let path = prefix ? `${prefix}/${name}` : name;
    if (typeCh !== 'x' && typeCh !== 'g' && typeCh !== 'L' && nextPath !== null) {
      path = nextPath;
      nextPath = null;
    }
    header = { path, type: typeCh, size };
    remaining = size;
    padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (typeCh === 'x' || typeCh === 'g' || typeCh === 'L') {
      if (size > 64 * 1024) throw new TarError('header too large');
      special = [];
    } else if (typeCh === '0' && size <= limits.maxFileBytes && want(path, size)) {
      if (files.size >= limits.maxFiles) throw new TarError('too many files');
      keep = [];
    }
    if (remaining === 0 && padding === 0) finishEntry();
  };

  for await (const chunk of counted.pipe(gunzip) as AsyncIterable<Buffer>) {
    unpacked += chunk.length;
    if (unpacked > limits.maxUnpackedBytes) {
      input.destroy();
      throw new TarError('archive too large');
    }
    if (ended) continue;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let off = 0;
    while (!ended) {
      if (header && remaining > 0) {
        const n = Math.min(remaining, pending.length - off);
        if (n === 0) break;
        const part = pending.subarray(off, off + n);
        collect(part);
        remaining -= n;
        off += n;
        if (remaining > 0) break;
        if (padding === 0) finishEntry();
        continue;
      }
      if (header && padding > 0) {
        const n = Math.min(padding, pending.length - off);
        if (n === 0) break;
        padding -= n;
        off += n;
        if (padding > 0) break;
        finishEntry();
        continue;
      }
      if (pending.length - off < BLOCK) break;
      onHeader(pending.subarray(off, off + BLOCK));
      off += BLOCK;
    }
    pending = off >= pending.length ? Buffer.alloc(0) : Buffer.from(pending.subarray(off));
  }
  if (!ended && header) throw new TarError('archive truncated');
  return { files, globalComment };
}

/** Builds a .tar.gz in memory (tests and fixtures): pax global comment plus files. */
export function buildTarGz(
  entries: readonly { path: string; content: string }[],
  comment: string | null,
  gzip: (b: Buffer) => Buffer,
): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string): Buffer => {
    const h = Buffer.alloc(BLOCK, 0);
    h.write(name.slice(0, 100), 0, 'utf8');
    h.write('0000644\0', 100, 'ascii');
    h.write('0000000\0', 108, 'ascii');
    h.write('0000000\0', 116, 'ascii');
    h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    h.write('00000000000\0', 136, 'ascii');
    h.write('        ', 148, 'ascii');
    h.write(type, 156, 'ascii');
    h.write('ustar\0', 257, 'ascii');
    h.write('00', 263, 'ascii');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    return h;
  };
  const pad = (n: number): Buffer => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK, 0);
  const pax = (key: string, value: string): Buffer => {
    const body = ` ${key}=${value}\n`;
    let len = body.length + 1;
    while (`${len}${body}`.length !== len) len += 1;
    return Buffer.from(`${len}${body}`, 'utf8');
  };
  if (comment !== null) {
    const rec = pax('comment', comment);
    blocks.push(header('pax_global_header', rec.length, 'g'), rec, pad(rec.length));
  }
  for (const e of entries) {
    const data = Buffer.from(e.content, 'utf8');
    if (Buffer.byteLength(e.path) > 100) {
      const rec = pax('path', e.path);
      blocks.push(header('PaxHeader', rec.length, 'x'), rec, pad(rec.length));
    }
    blocks.push(header(e.path, data.length, '0'), data, pad(data.length));
  }
  blocks.push(Buffer.alloc(BLOCK * 2, 0));
  return gzip(Buffer.concat(blocks));
}

export function readableOf(buf: Buffer): Readable {
  return Readable.from([buf]);
}

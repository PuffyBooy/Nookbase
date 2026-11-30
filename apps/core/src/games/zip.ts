import { crc32, inflateRawSync } from 'node:zlib';

/**
 * M27: a small, strict ZIP reader for modpack files (.mrpack, CurseForge zip).
 * Nothing is written to disk; entries are read into memory on request.
 *
 * Refused (ZipError): ZIP64, multi disk, encryption, methods other than stored
 * and deflate, symlinks and other non-regular entries, names with `..`, absolute
 * or drive paths, backslashes, control characters or empty segments, duplicate
 * names (also case-folded), overlapping entries, more entries or more bytes than
 * the limits, a compression ratio above the limit (zip bomb) and entries whose
 * size or CRC does not match after inflating.
 */

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipLimits {
  maxBytes: number;
  maxEntries: number;
  maxUncompressed: number;
  maxRatio: number;
}

export interface ZipEntry {
  name: string;
  dir: boolean;
  size: number;
  compressedSize: number;
}

export interface ZipArchive {
  entries: readonly ZipEntry[];
  has(name: string): boolean;
  /** The entry's bytes; refuses entries larger than maxBytes. */
  read(name: string, maxBytes: number): Buffer;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
/** The ratio check only applies above this size (tiny files compress well). */
const RATIO_MIN_BYTES = 1024 * 1024;

/** A safe relative path: no `..`, no absolute or drive path, no backslash, no control chars. */
export function safeEntryName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (/[\p{Cc}\p{Cf}\\:*?"<>|]/u.test(name)) return false;
  if (name.startsWith('/')) return false;
  const parts = name.replace(/\/$/, '').split('/');
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

function findEocd(buf: Buffer): number {
  const start = Math.max(0, buf.length - EOCD_MIN - MAX_COMMENT);
  for (let i = buf.length - EOCD_MIN; i >= start; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

interface Raw extends ZipEntry {
  method: number;
  crc: number;
  offset: number;
  dataStart: number;
}

export function readZip(buf: Buffer, limits: ZipLimits): ZipArchive {
  if (buf.length > limits.maxBytes) throw new ZipError('Datei zu groß');
  if (buf.length < EOCD_MIN) throw new ZipError('Keine ZIP-Datei');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new ZipError('Keine ZIP-Datei');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const countDisk = buf.readUInt16LE(eocd + 8);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || countDisk !== count) {
    throw new ZipError('Mehrteilige ZIP-Dateien werden nicht unterstützt');
  }
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError('ZIP64 wird nicht unterstützt');
  }
  if (count > limits.maxEntries) throw new ZipError('Zu viele Dateien im Archiv');
  if (cdOffset + cdSize > eocd) throw new ZipError('Archiv beschädigt');

  const entries: Raw[] = [];
  const seen = new Set<string>();
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== CEN_SIG) throw new ZipError('Archiv beschädigt');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38);
    const offset = buf.readUInt32LE(p + 42);
    const end = p + 46 + nameLen + extraLen + commentLen;
    if (end > eocd) throw new ZipError('Archiv beschädigt');
    if (flags & 0x1) throw new ZipError('Verschlüsselte Archive werden nicht unterstützt');
    if (method !== 0 && method !== 8) throw new ZipError('Unbekannte Kompression');
    if (compressedSize === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) {
      throw new ZipError('ZIP64 wird nicht unterstützt');
    }
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    if (!safeEntryName(name)) throw new ZipError('Unsicherer Pfad im Archiv');
    const dir = name.endsWith('/');
    // A Unix mode in the upper attribute bits (Unix 3, OS X 19 and any other host
    // that writes one, e.g. 7-Zip on Windows): only regular files and folders.
    // The extracting side may honour it whatever "made by" says.
    const mode = (external >>> 16) & S_IFMT;
    if (mode !== 0 && mode !== (dir ? S_IFDIR : S_IFREG)) {
      throw new ZipError('Symlinks und Sonderdateien sind nicht erlaubt');
    }
    if (dir && size !== 0) throw new ZipError('Archiv beschädigt');
    const key = name.replace(/\/$/, '').toLowerCase();
    if (seen.has(key)) throw new ZipError('Doppelte Datei im Archiv');
    seen.add(key);
    total += size;
    if (total > limits.maxUncompressed) throw new ZipError('Archiv entpackt zu groß');
    if (size > RATIO_MIN_BYTES && size > compressedSize * limits.maxRatio) {
      throw new ZipError('Verdächtig stark gepackt (Zip-Bombe)');
    }
    if (method === 0 && size !== compressedSize) throw new ZipError('Archiv beschädigt');
    entries.push({ name, dir, size, compressedSize, method, crc, offset, dataStart: 0 });
    p = end;
  }

  // Local headers: the same name, data inside the file, no two entries overlap.
  for (const e of entries) {
    const o = e.offset;
    if (o + 30 > cdOffset || buf.readUInt32LE(o) !== LOC_SIG) {
      throw new ZipError('Archiv beschädigt');
    }
    if (buf.readUInt16LE(o + 6) & 0x1) throw new ZipError('Verschlüsselte Archive');
    const nameLen = buf.readUInt16LE(o + 26);
    const extraLen = buf.readUInt16LE(o + 28);
    const local = buf.subarray(o + 30, o + 30 + nameLen);
    const want = Buffer.from(e.name, 'utf8');
    const wantLatin = Buffer.from(e.name, 'latin1');
    if (!local.equals(want) && !local.equals(wantLatin)) throw new ZipError('Archiv beschädigt');
    e.dataStart = o + 30 + nameLen + extraLen;
    if (e.dataStart + e.compressedSize > cdOffset) throw new ZipError('Archiv beschädigt');
  }
  const sorted = [...entries].sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (prev && cur && prev.dataStart + prev.compressedSize > cur.offset) {
      throw new ZipError('Überlappende Einträge (Zip-Bombe)');
    }
  }

  const byName = new Map(entries.map((e) => [e.name, e]));
  return {
    entries: entries.map(({ name, dir, size, compressedSize }) => ({
      name,
      dir,
      size,
      compressedSize,
    })),
    has: (name) => byName.has(name),
    read(name, maxBytes) {
      const e = byName.get(name);
      if (!e || e.dir) throw new ZipError('Datei fehlt im Archiv');
      if (e.size > maxBytes) throw new ZipError('Datei im Archiv zu groß');
      const raw = buf.subarray(e.dataStart, e.dataStart + e.compressedSize);
      let out: Buffer;
      if (e.method === 0) out = Buffer.from(raw);
      else {
        try {
          // maxOutputLength stops a lying size field early.
          out = inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) });
        } catch {
          throw new ZipError('Archiv beschädigt');
        }
      }
      if (out.length !== e.size || crc32(out) !== e.crc) throw new ZipError('Prüfsumme falsch');
      return out;
    },
  };
}

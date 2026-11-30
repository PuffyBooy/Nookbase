import { crc32, deflateRawSync } from 'node:zlib';

/** One entry of a hand-built ZIP (tests only; lets us build broken and evil archives). */
export interface ZipItem {
  name: string;
  data?: Buffer | string;
  /** 0 stored, 8 deflate (default). */
  method?: 0 | 8;
  /** Unix mode (e.g. 0o120777 for a symlink); sets "made by Unix". */
  unixMode?: number;
  /** Host byte of "version made by" (default 3 with unixMode, else 0). */
  madeBy?: number;
  /** Lie about the uncompressed size in the central directory. */
  declaredSize?: number;
  encrypted?: boolean;
}

/** Builds a ZIP. `sharedData` points every entry at the first entry's data (overlap). */
export function buildZip(items: ZipItem[], opts: { sharedData?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let firstOffset = 0;
  items.forEach((it, i) => {
    const raw = Buffer.isBuffer(it.data) ? it.data : Buffer.from(it.data ?? '', 'utf8');
    const method = it.method ?? 8;
    const comp = method === 8 ? deflateRawSync(raw) : raw;
    const name = Buffer.from(it.name, 'utf8');
    const crc = crc32(raw);
    const size = it.declaredSize ?? raw.length;
    const flags = 0x800 | (it.encrypted ? 0x1 : 0);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(flags, 6);
    loc.writeUInt16LE(method, 8);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(comp.length, 18);
    loc.writeUInt32LE(size, 22);
    loc.writeUInt16LE(name.length, 26);
    const thisOffset = opts.sharedData && i > 0 ? firstOffset : offset;
    if (!(opts.sharedData && i > 0)) {
      if (i === 0) firstOffset = offset;
      locals.push(loc, name, comp);
      offset += loc.length + name.length + comp.length;
    }
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(
      it.madeBy !== undefined ? (it.madeBy << 8) | 0x1e : it.unixMode !== undefined ? 0x031e : 20,
      4,
    );
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(flags, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(comp.length, 20);
    cen.writeUInt32LE(size, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(it.unixMode !== undefined ? (it.unixMode << 16) >>> 0 : 0, 38);
    cen.writeUInt32LE(thisOffset, 42);
    centrals.push(cen, name);
  });
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export const SHA512_A = 'a'.repeat(128);

/** A small valid .mrpack with the given index files (defaults: two server mods). */
export function mrpack(
  over: {
    files?: unknown[];
    dependencies?: Record<string, string>;
    extra?: ZipItem[];
    name?: string;
    versionId?: string;
  } = {},
): Buffer {
  const files = over.files ?? [
    {
      path: 'mods/lithium-0.12.jar',
      hashes: { sha512: SHA512_A, sha1: 'b'.repeat(40) },
      env: { client: 'required', server: 'required' },
      downloads: ['https://cdn.modrinth.com/data/AAAAAAAA/versions/BBBBBBBB/lithium-0.12.jar'],
      fileSize: 1000,
    },
    {
      path: 'mods/ferritecore-6.0.jar',
      hashes: { sha512: 'd'.repeat(128) },
      downloads: ['https://cdn.modrinth.com/data/CCCCCCCC/versions/DDDDDDDD/ferritecore-6.0.jar'],
      fileSize: 2000,
    },
    {
      path: 'mods/sodium-0.5.jar',
      hashes: { sha512: 'e'.repeat(128) },
      env: { client: 'required', server: 'unsupported' },
      downloads: ['https://cdn.modrinth.com/data/EEEEEEEE/versions/FFFFFFFF/sodium-0.5.jar'],
      fileSize: 3000,
    },
  ];
  const index = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: over.versionId ?? '1.0.0',
    name: over.name ?? 'Testpack',
    files,
    dependencies: over.dependencies ?? { minecraft: '1.21.1', 'fabric-loader': '0.16.5' },
  };
  return buildZip([
    { name: 'modrinth.index.json', data: JSON.stringify(index) },
    { name: 'overrides/config/lithium.properties', data: 'mixin.ai=true\n' },
    ...(over.extra ?? []),
  ]);
}

import { z } from 'zod';
import {
  MOD_MAX_BYTES,
  PACK_CONFIG_FILE_MAX,
  PACK_CONFIG_MAX_FILES,
  PACK_CONFIG_TOTAL_MAX,
  packConfigPathSchema,
  MODPACK_HOSTS,
  modFileNameSchema,
  modrinthCdnUrlSchema,
  PACK_INDEX_MAX_BYTES,
  PACK_MAX_BYTES,
  PACK_MAX_ENTRIES,
  PACK_MAX_MODS,
  PACK_MAX_RATIO,
  PACK_MAX_UNCOMPRESSED,
  PACK_OVERRIDE_EXTENSIONS,
  PACK_OVERRIDE_ROOTS,
  type PackLoader,
} from '@hz/shared';
import { readZip, ZipError, type ZipArchive } from './zip.js';

/**
 * M27 modpacks: parsing of Modrinth .mrpack and CurseForge zip files and of
 * links. Pure functions; downloads happen in pack-import.ts (core: index and
 * pack file) and on the agent (mod jars, host and checksum checked again).
 */

export class PackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackError';
  }
}

export const PACK_LIMITS = {
  maxBytes: PACK_MAX_BYTES,
  maxEntries: PACK_MAX_ENTRIES,
  maxUncompressed: PACK_MAX_UNCOMPRESSED,
  maxRatio: PACK_MAX_RATIO,
} as const;

/** Never allowed anywhere in a pack: the whole pack is refused. */
const EXECUTABLE =
  /\.(exe|bat|cmd|com|ps1|psm1|sh|bash|zsh|run|bin|msi|dll|so|dylib|scr|vbs|app|command|elf|py|pl|rb|jsp|php)$/i;
const ALLOWED_EXT = new Set<string>(PACK_OVERRIDE_EXTENSIONS);
const ALLOWED_ROOTS = new Set<string>(PACK_OVERRIDE_ROOTS);

/** One mod jar the agent downloads. */
export interface PackFile {
  fileName: string;
  url: string;
  sizeBytes: number;
  /** Modrinth: sha512; CurseForge: sha1. */
  hash: { algo: 'sha512' | 'sha1'; value: string };
  origin: 'modrinth' | 'curseforge';
}

export interface ParsedPack {
  source: 'modrinth' | 'curseforge';
  name: string;
  version: string;
  gameVersion: string;
  loader: PackLoader;
  loaderVersion: string | null;
  files: PackFile[];
  skipped: { name: string; reason: string }[];
  overrides: { files: number; bytes: number };
  /** Config overrides the agent writes (config/, defaultconfigs/, text types; game.files.write). */
  configs: PackConfigFile[];
  /** CurseForge: file ids still to resolve over the API. */
  curseforgeFiles: { projectId: number; fileId: number }[];
}

const clean = (s: string, n: number): string =>
  s
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .slice(0, n);

/** https, no port, no credentials, host exactly one of `hosts`. */
export function isAllowedUrl(url: string, hosts: readonly string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (
    u.protocol === 'https:' &&
    u.port === '' &&
    u.username === '' &&
    u.password === '' &&
    hosts.includes(u.hostname)
  );
}

/** A CurseForge download: https on edge/mediafilez.forgecdn.net, a .jar file. */
export function curseforgeCdnUrl(url: string): boolean {
  if (!isAllowedUrl(url, MODPACK_HOSTS.curseforgeCdn)) return false;
  const path = new URL(url).pathname;
  return (
    /^\/files\/\d{1,5}\/\d{1,5}\/[A-Za-z0-9._+%()[\] -]{1,200}\.jar$/.test(path) &&
    !/%2f|%5c|%00|\.\./i.test(path)
  );
}

/** A Modrinth pack file: https://cdn.modrinth.com/data/<id>/versions/<id>/<name>.mrpack */
export function modrinthPackUrl(url: string): boolean {
  if (!isAllowedUrl(url, [MODPACK_HOSTS.modrinthCdn])) return false;
  return (
    /^https:\/\/cdn\.modrinth\.com\/data\/[A-Za-z0-9]{8}\/versions\/[A-Za-z0-9]{8}\/[A-Za-z0-9._+%-]{1,200}\.mrpack$/.test(
      url,
    ) && !/%2f|%5c|%00|\.\./i.test(url)
  );
}

/** A CurseForge pack zip: https on the CurseForge CDN, a .zip file. */
export function curseforgePackUrl(url: string): boolean {
  if (!isAllowedUrl(url, MODPACK_HOSTS.curseforgeCdn)) return false;
  const path = new URL(url).pathname;
  return (
    /^\/files\/\d{1,5}\/\d{1,5}\/[A-Za-z0-9._+%()[\] -]{1,200}\.zip$/.test(path) &&
    !/%2f|%5c|%00|\.\./i.test(path)
  );
}

export type PackLink =
  | { source: 'modrinth'; project: string; version: string | null }
  | { source: 'curseforge'; slug: string | null; projectId: number | null };

const MODRINTH_REF = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const CF_SLUG = /^[a-z0-9][a-z0-9-]{1,80}$/;

/**
 * modrinth.com/modpack/<slug>[/version/<id>], curseforge.com/minecraft/modpacks/<slug>,
 * `cf:<id>` or a plain number (CurseForge id), else a Modrinth slug or id.
 */
export function parsePackLink(ref: string): PackLink {
  const r = ref.trim();
  if (/^\d{1,9}$/.test(r)) return { source: 'curseforge', slug: null, projectId: Number(r) };
  const cf = /^cf:(\d{1,9})$/i.exec(r);
  if (cf?.[1]) return { source: 'curseforge', slug: null, projectId: Number(cf[1]) };
  if (/^https?:\/\//i.test(r)) {
    let u: URL;
    try {
      u = new URL(r);
    } catch {
      throw new PackError('Link nicht erkannt.');
    }
    if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') {
      throw new PackError('Nur https-Links von modrinth.com oder curseforge.com.');
    }
    const parts = u.pathname.split('/').filter((p) => p !== '');
    if (u.hostname === 'modrinth.com' || u.hostname === 'www.modrinth.com') {
      const [kind, project, v, version] = parts;
      if (kind !== 'modpack' || !project || !MODRINTH_REF.test(project)) {
        throw new PackError('Kein Modrinth-Modpack-Link.');
      }
      if (v === 'version' && version && MODRINTH_REF.test(version)) {
        return { source: 'modrinth', project, version };
      }
      return { source: 'modrinth', project, version: null };
    }
    if (u.hostname === 'www.curseforge.com' || u.hostname === 'curseforge.com') {
      const [game, kind, slug] = parts;
      if (game !== 'minecraft' || kind !== 'modpacks' || !slug || !CF_SLUG.test(slug)) {
        throw new PackError('Kein CurseForge-Modpack-Link.');
      }
      return { source: 'curseforge', slug, projectId: null };
    }
    throw new PackError('Nur Links von modrinth.com oder curseforge.com.');
  }
  if (MODRINTH_REF.test(r)) return { source: 'modrinth', project: r, version: null };
  throw new PackError('Link oder Code nicht erkannt.');
}

export interface PackConfigFile {
  /** "config/create-common.toml" (packConfigPathSchema). */
  path: string;
  data: Buffer;
}

/**
 * Checks every entry of a pack; refuses executables anywhere. Returns the
 * override stats and the config files to write (later prefixes win, e.g.
 * server-overrides over overrides), within the size and count limits.
 */
function scanOverrides(
  zip: ZipArchive,
  prefixes: readonly string[],
  skipped: ParsedPack['skipped'],
): { files: number; bytes: number; configs: PackConfigFile[] } {
  let files = 0;
  let bytes = 0;
  const configs = new Map<string, { rank: number; size: number; name: string }>();
  for (const e of zip.entries) {
    if (EXECUTABLE.test(e.name)) {
      throw new PackError('Das Pack enthält ausführbare Dateien und wird nicht installiert.');
    }
    if (e.dir) continue;
    const prefix = prefixes.find((p) => e.name.startsWith(`${p}/`));
    if (prefix === undefined) continue;
    const rel = e.name.slice(prefix.length + 1);
    const parts = rel.split('/');
    const ext = /\.([A-Za-z0-9]{1,10})$/.exec(rel)?.[1]?.toLowerCase();
    const ok =
      parts.length >= 2 &&
      ALLOWED_ROOTS.has(parts[0] ?? '') &&
      parts.every((s) => !s.startsWith('.')) &&
      ext !== undefined &&
      ALLOWED_EXT.has(ext) &&
      // Jars only as mods.
      (ext !== 'jar' || (parts[0] === 'mods' && parts.length === 2));
    if (!ok) {
      if (skipped.length < PACK_MAX_MODS) {
        skipped.push({ name: clean(rel, 200), reason: 'Dateityp oder Ordner nicht erlaubt' });
      }
      continue;
    }
    files += 1;
    bytes += e.size;
    if (packConfigPathSchema.safeParse(rel).success && e.size <= PACK_CONFIG_FILE_MAX) {
      const rank = prefixes.indexOf(prefix);
      const had = configs.get(rel);
      if (!had || had.rank < rank) configs.set(rel, { rank, size: e.size, name: e.name });
    }
  }
  const out: PackConfigFile[] = [];
  let total = 0;
  for (const [rel, c] of [...configs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (out.length >= PACK_CONFIG_MAX_FILES || total + c.size > PACK_CONFIG_TOTAL_MAX) {
      if (skipped.length < PACK_MAX_MODS) {
        skipped.push({ name: clean(rel, 200), reason: 'Zu viele Konfigurationsdateien' });
      }
      continue;
    }
    total += c.size;
    out.push({ path: rel, data: zip.read(c.name, PACK_CONFIG_FILE_MAX) });
  }
  return { files, bytes, configs: out };
}

function readJson(zip: ZipArchive, name: string): unknown {
  if (!zip.has(name)) throw new PackError(`${name} fehlt im Pack.`);
  try {
    return JSON.parse(zip.read(name, PACK_INDEX_MAX_BYTES).toString('utf8')) as unknown;
  } catch (err) {
    if (err instanceof ZipError) throw new PackError(err.message);
    throw new PackError(`${name} ist kein gültiges JSON.`);
  }
}

const mrIndexSchema = z.object({
  formatVersion: z.literal(1),
  game: z.literal('minecraft'),
  versionId: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  files: z
    .array(
      z.object({
        path: z.string().max(300),
        hashes: z.object({ sha512: z.string().optional(), sha1: z.string().optional() }),
        env: z.object({ client: z.string().optional(), server: z.string().optional() }).optional(),
        downloads: z.array(z.string().max(500)).max(10),
        fileSize: z.number().int().nonnegative(),
      }),
    )
    .max(PACK_MAX_MODS * 2),
  dependencies: z.record(z.string(), z.string().max(60)),
});

const GAME_VERSION = /^\d+\.\d+(?:\.\d+)?$/;
const LOADER_VERSION = /^[A-Za-z0-9.+_-]{1,40}$/;

function loaderOf(deps: Record<string, string>): { loader: PackLoader; version: string | null } {
  const pick: [string, PackLoader][] = [
    ['neoforge', 'neoforge'],
    ['forge', 'forge'],
    ['fabric-loader', 'fabric'],
    ['quilt-loader', 'quilt'],
  ];
  for (const [key, loader] of pick) {
    const v = deps[key];
    if (v !== undefined) return { loader, version: LOADER_VERSION.test(v) ? v : null };
  }
  throw new PackError('Das Pack nennt keinen Loader (Fabric, Forge, NeoForge, Quilt).');
}

function openZip(buf: Buffer): ZipArchive {
  try {
    return readZip(buf, PACK_LIMITS);
  } catch (err) {
    if (err instanceof ZipError) throw new PackError(err.message);
    throw err;
  }
}

/** Modrinth .mrpack: modrinth.index.json, mods from cdn.modrinth.com with sha512 only. */
export function parseMrpack(buf: Buffer): ParsedPack {
  const zip = openZip(buf);
  const parsed = mrIndexSchema.safeParse(readJson(zip, 'modrinth.index.json'));
  if (!parsed.success) throw new PackError('modrinth.index.json ist ungültig.');
  const idx = parsed.data;
  const gameVersion = idx.dependencies.minecraft ?? '';
  if (!GAME_VERSION.test(gameVersion)) throw new PackError('Minecraft-Version fehlt im Pack.');
  const { loader, version: loaderVersion } = loaderOf(idx.dependencies);
  const skipped: ParsedPack['skipped'] = [];
  const files: PackFile[] = [];
  const names = new Set<string>();
  for (const f of idx.files) {
    const label = clean(f.path.split('/').pop() ?? f.path, 200);
    if (f.env?.server === 'unsupported') {
      skipped.push({ name: label, reason: 'nur für Clients' });
      continue;
    }
    const m = /^mods\/([^/]+)$/.exec(f.path);
    if (!m?.[1] || !modFileNameSchema.safeParse(m[1]).success) {
      skipped.push({ name: label, reason: 'nur Mods (mods/*.jar) werden geladen' });
      continue;
    }
    const fileName = m[1];
    const url = f.downloads.find((d) => modrinthCdnUrlSchema.safeParse(d).success);
    if (url === undefined) {
      skipped.push({ name: label, reason: 'Download-Host nicht erlaubt (nur cdn.modrinth.com)' });
      continue;
    }
    const sha512 = f.hashes.sha512?.toLowerCase() ?? '';
    if (!/^[0-9a-f]{128}$/.test(sha512)) {
      skipped.push({ name: label, reason: 'ohne sha512-Prüfsumme' });
      continue;
    }
    if (f.fileSize < 1 || f.fileSize > MOD_MAX_BYTES) {
      skipped.push({ name: label, reason: 'Dateigröße ungültig' });
      continue;
    }
    if (names.has(fileName)) throw new PackError('Eine Datei kommt im Pack doppelt vor.');
    names.add(fileName);
    files.push({
      fileName,
      url,
      sizeBytes: f.fileSize,
      hash: { algo: 'sha512', value: sha512 },
      origin: 'modrinth',
    });
  }
  if (files.length > PACK_MAX_MODS) throw new PackError('Zu viele Mods im Pack.');
  const { configs, ...overrides } = scanOverrides(zip, ['overrides', 'server-overrides'], skipped);
  return {
    source: 'modrinth',
    name: clean(idx.name, 120),
    version: clean(idx.versionId, 60),
    gameVersion,
    loader,
    loaderVersion,
    files,
    skipped: skipped.slice(0, PACK_MAX_MODS),
    overrides,
    configs,
    curseforgeFiles: [],
  };
}

const cfManifestSchema = z.object({
  manifestType: z.literal('minecraftModpack'),
  manifestVersion: z.literal(1),
  name: z.string().min(1).max(200),
  version: z.string().max(100).default(''),
  minecraft: z.object({
    version: z.string().max(20),
    modLoaders: z
      .array(z.object({ id: z.string().max(80), primary: z.boolean().optional() }))
      .min(1)
      .max(5),
  }),
  files: z
    .array(
      z.object({
        projectID: z.number().int().positive(),
        fileID: z.number().int().positive(),
        required: z.boolean().optional(),
      }),
    )
    .max(PACK_MAX_MODS),
  overrides: z.string().max(60).default('overrides'),
});

/** CurseForge zip: manifest.json; the jars are resolved later over the API. */
export function parseCurseforgeZip(buf: Buffer): ParsedPack {
  const zip = openZip(buf);
  const parsed = cfManifestSchema.safeParse(readJson(zip, 'manifest.json'));
  if (!parsed.success) throw new PackError('manifest.json ist ungültig.');
  const m = parsed.data;
  if (!GAME_VERSION.test(m.minecraft.version)) {
    throw new PackError('Minecraft-Version fehlt im Pack.');
  }
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(m.overrides))
    throw new PackError('manifest.json ist ungültig.');
  const primary = m.minecraft.modLoaders.find((l) => l.primary) ?? m.minecraft.modLoaders[0];
  const lm = /^(neoforge|forge|fabric|quilt)-([A-Za-z0-9.+_-]{1,40})$/.exec(primary?.id ?? '');
  if (!lm?.[1]) throw new PackError('Unbekannter Loader im Pack.');
  const skipped: ParsedPack['skipped'] = [];
  const { configs, ...overrides } = scanOverrides(zip, [m.overrides], skipped);
  return {
    source: 'curseforge',
    name: clean(m.name, 120),
    version: clean(m.version, 60) || '1',
    gameVersion: m.minecraft.version,
    loader: lm[1] as PackLoader,
    loaderVersion: lm[2] ?? null,
    files: [],
    skipped,
    overrides,
    configs,
    curseforgeFiles: m.files
      .filter((f) => f.required !== false)
      .map((f) => ({ projectId: f.projectID, fileId: f.fileID })),
  };
}

/** .mrpack has modrinth.index.json, a CurseForge pack manifest.json. */
export function parsePack(buf: Buffer): ParsedPack {
  const zip = openZip(buf);
  if (zip.has('modrinth.index.json')) return parseMrpack(buf);
  if (zip.has('manifest.json')) return parseCurseforgeZip(buf);
  throw new PackError('Weder Modrinth- (.mrpack) noch CurseForge-Pack.');
}

const cfFileSchema = z.object({
  id: z.number().int(),
  modId: z.number().int(),
  fileName: z.string().max(260),
  downloadUrl: z.string().max(600).nullable().optional(),
  fileLength: z.number().int().nonnegative(),
  hashes: z.array(z.object({ value: z.string(), algo: z.number().int() })).max(10),
});
export const cfFilesResponseSchema = z.object({ data: z.array(cfFileSchema).max(PACK_MAX_MODS) });

/** CurseForge files of the API answer -> jars the agent may fetch, or a skip reason. */
export function curseforgeFiles(data: z.infer<typeof cfFileSchema>[]): {
  files: PackFile[];
  skipped: ParsedPack['skipped'];
} {
  const files: PackFile[] = [];
  const skipped: ParsedPack['skipped'] = [];
  const names = new Set<string>();
  for (const f of data) {
    const label = clean(f.fileName, 200);
    if (!f.downloadUrl) {
      skipped.push({ name: label, reason: 'Download beim Autor gesperrt (bitte selbst laden)' });
      continue;
    }
    if (!curseforgeCdnUrl(f.downloadUrl)) {
      skipped.push({ name: label, reason: 'Download-Host nicht erlaubt' });
      continue;
    }
    if (!modFileNameSchema.safeParse(f.fileName).success) {
      skipped.push({ name: label, reason: 'kein Mod (.jar)' });
      continue;
    }
    const sha1 = f.hashes.find((h) => h.algo === 1)?.value.toLowerCase() ?? '';
    if (!/^[0-9a-f]{40}$/.test(sha1)) {
      skipped.push({ name: label, reason: 'ohne Prüfsumme' });
      continue;
    }
    if (f.fileLength < 1 || f.fileLength > MOD_MAX_BYTES || names.has(f.fileName)) {
      skipped.push({ name: label, reason: 'Dateigröße ungültig oder doppelt' });
      continue;
    }
    names.add(f.fileName);
    files.push({
      fileName: f.fileName,
      url: f.downloadUrl,
      sizeBytes: f.fileLength,
      hash: { algo: 'sha1', value: sha1 },
      origin: 'curseforge',
    });
  }
  return { files, skipped };
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';

/**
 * "Create-mc1.21.1-0.5.jar" -> "create": the name before the first version
 * (digits, a dot, a digit), without an "mc" prefix and one separator. A single
 * linear scan, no regex backtracking.
 */
export function modBaseName(file: string): string {
  const f = file.toLowerCase().endsWith('.jar') ? file.slice(0, -4) : file;
  for (let i = 0; i < f.length; i++) {
    if (!isDigit(f[i]) || isDigit(f[i - 1])) continue;
    let j = i;
    while (isDigit(f[j])) j++;
    if (f[j] !== '.' || !isDigit(f[j + 1])) {
      i = j;
      continue;
    }
    let cut = i;
    if (cut >= 2 && f.slice(cut - 2, cut).toLowerCase() === 'mc') cut -= 2;
    if ('-_+'.includes(f[cut - 1] ?? 'x')) cut -= 1;
    return f.slice(0, cut).toLowerCase();
  }
  return f.toLowerCase();
}

/** Added / removed / updated mods between two packs (by name without version). */
export function packDiff(
  before: readonly string[],
  after: readonly string[],
): { added: string[]; removed: string[]; updated: string[] } {
  const base = modBaseName;
  const b = new Map(before.map((f) => [base(f), f]));
  const a = new Map(after.map((f) => [base(f), f]));
  const added: string[] = [];
  const updated: string[] = [];
  for (const [k, f] of a) {
    const old = b.get(k);
    if (old === undefined) added.push(f);
    else if (old !== f) updated.push(f);
  }
  const removed = [...b].filter(([k]) => !a.has(k)).map(([, f]) => f);
  return { added, removed, updated };
}

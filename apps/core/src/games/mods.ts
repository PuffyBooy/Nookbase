import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  gameModFileSchema,
  gameModsListDataSchema,
  MOD_MAX_BYTES,
  modFileNameSchema,
  modrinthCdnUrlSchema,
  type GameStatusData,
  type ModKind,
} from '@hz/shared';
import type { FetchLike } from '../checks/rdap.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { gameMods, type GameServerRow } from '../db/schema.js';
import { HttpError } from '../http/errors.js';
import { modsKindOf, type GameService } from './service.js';

/** The only API host the core asks (paths are built here, never from input). */
export const MODRINTH_API = 'https://api.modrinth.com/v2';
const USER_AGENT = 'homelab-zentrale';
const MODRINTH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MODS_RPC_TIMEOUT_MS = 30_000;
/** The agent downloads up to 100 MiB from the CDN. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const MODRINTH_DOWN = 'Modrinth nicht erreichbar';

const idSchema = z.string().regex(/^[A-Za-z0-9]{8}$/);
const VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/;

const searchSchema = z.object({
  hits: z
    .array(
      z.object({
        project_id: z.string(),
        slug: z.string(),
        title: z.string(),
        description: z.string(),
        downloads: z.number(),
      }),
    )
    .max(100),
});

const projectSchema = z.object({
  id: idSchema,
  slug: z.string().optional(),
  title: z.string().min(1),
});
/** M24: id or slug (slugs are resolved to the id through the project lookup). */
const refSchema = z.union([idSchema, z.string().regex(/^[a-z0-9][a-z0-9_-]{2,63}$/)]);

const dependencySchema = z.object({
  project_id: z.string().nullable().optional(),
  dependency_type: z.string(),
});

const versionsSchema = z
  .array(
    z.object({
      id: z.string(),
      project_id: z.string(),
      date_published: z.string(),
      version_number: z.string().optional(),
      dependencies: z.array(dependencySchema).max(200).optional(),
      files: z
        .array(
          z.object({
            url: z.string(),
            filename: z.string(),
            primary: z.boolean(),
            size: z.number(),
            hashes: z.object({ sha512: z.string().optional() }),
          }),
        )
        .max(20),
    }),
  )
  .max(500);

const gameVersionsSchema = z
  .array(z.object({ version: z.string(), version_type: z.string(), date: z.string() }))
  .max(5000);
/** M24 suggestions: Modrinth answers are kept this long. */
const SUGGEST_CACHE_MS = 6 * 60 * 60_000;

type Version = z.infer<typeof versionsSchema>[number];
export type ModFile = Version['files'][number];

const LOADER: Record<ModKind, string> = { plugins: 'paper', mods: 'fabric' };
const PROJECT_TYPE: Record<ModKind, string> = { plugins: 'plugin', mods: 'mod' };

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The file of a Modrinth version the agent may install: the primary file (or
 * the only one), a .jar, from cdn.modrinth.com, with a sha512 and a size within
 * the limit. Null otherwise (nothing from Modrinth is trusted as is).
 */
export function pickModFile(v: Version): {
  url: string;
  fileName: string;
  sha512: string;
  sizeBytes: number;
} | null {
  const file = v.files.find((f) => f.primary) ?? (v.files.length === 1 ? v.files[0] : undefined);
  if (!file) return null;
  const sha512 = file.hashes.sha512?.toLowerCase();
  if (!sha512 || !/^[0-9a-f]{128}$/.test(sha512)) return null;
  if (!modrinthCdnUrlSchema.safeParse(file.url).success) return null;
  if (!modFileNameSchema.safeParse(file.filename).success) return null;
  if (!Number.isInteger(file.size) || file.size < 1 || file.size > MOD_MAX_BYTES) return null;
  return { url: file.url, fileName: file.filename, sha512, sizeBytes: file.size };
}

export interface GameModsView {
  kind: ModKind;
  loader: string;
  gameVersion: string | null;
  files: { fileName: string; sizeBytes: number; title: string | null; projectId: string | null }[];
  restartNeeded: boolean;
}

/**
 * Modrinth mods/plugins (SPEC 6.5) for Minecraft Java with Paper (plugins) or
 * Fabric (mods). The core searches and picks the version; the agent downloads
 * only the cdn.modrinth.com URL it was given and checks the sha512.
 */
export class GameModsService {
  constructor(
    private readonly deps: {
      db: Db;
      now: Clock;
      games: GameService;
      log: FastifyBaseLogger;
      fetch?: FetchLike;
    },
  ) {}

  private target(row: GameServerRow): { kind: ModKind; loader: string; version: string | null } {
    const t = this.deps.games.templates.get(row.templateId)?.template;
    let values: Record<string, unknown>;
    try {
      values = JSON.parse(row.settingsJson) as Record<string, unknown>;
    } catch {
      values = {};
    }
    const kind = modsKindOf(t, values);
    if (!t?.mods || kind === null) throw new HttpError(409, 'conflict');
    const v = values[t.mods.versionField];
    let version = typeof v === 'string' && VERSION_RE.test(v) ? v : null;
    if (version === null) {
      // LATEST: the version the server reported ("Paper 1.21.4").
      let st: GameStatusData | null;
      try {
        st = row.statusJson === null ? null : (JSON.parse(row.statusJson) as GameStatusData);
      } catch {
        st = null;
      }
      const m = /(\d+\.\d+(?:\.\d+)?)/.exec(st?.version ?? '');
      version = m?.[1] ?? null;
    }
    return { kind, loader: LOADER[kind], version };
  }

  private async getJson(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await (this.deps.fetch ?? fetch)(`${MODRINTH_API}${path}`, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        redirect: 'error',
        signal: AbortSignal.timeout(MODRINTH_TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(404, 'not_found');
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    }
    const text = await readCapped(res, MAX_RESPONSE_BYTES);
    if (text === null) throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    }
  }

  private meta(gameId: string): Map<string, { title: string; projectId: string }> {
    return new Map(
      this.deps.db
        .select()
        .from(gameMods)
        .where(eq(gameMods.gameId, gameId))
        .all()
        .map((m) => [m.fileName, { title: m.title, projectId: m.projectId }]),
    );
  }

  async list(gameId: string): Promise<GameModsView> {
    const row = this.requireRow(gameId);
    const tgt = this.target(row);
    const data = await this.deps.games.callAgent(
      row,
      'game.mods.list',
      {
        gameId: row.name,
        kind: tgt.kind,
      },
      MODS_RPC_TIMEOUT_MS,
    );
    const parsed = gameModsListDataSchema.safeParse(data);
    if (!parsed.success) throw new HttpError(502, 'agent_error');
    const meta = this.meta(gameId);
    // Metadata of files that are gone (removed by hand) is dropped.
    const present = new Set(parsed.data.files.map((f) => f.fileName));
    for (const name of meta.keys()) {
      if (!present.has(name)) {
        this.deps.db
          .delete(gameMods)
          .where(and(eq(gameMods.gameId, gameId), eq(gameMods.fileName, name)))
          .run();
      }
    }
    return {
      kind: tgt.kind,
      loader: tgt.loader,
      gameVersion: tgt.version,
      files: parsed.data.files.map((f) => ({
        fileName: f.fileName,
        sizeBytes: f.sizeBytes,
        title: meta.get(f.fileName)?.title ?? null,
        projectId: meta.get(f.fileName)?.projectId ?? null,
      })),
      restartNeeded: this.deps.games.row(gameId)?.modsRestartNeeded ?? false,
    };
  }

  async search(gameId: string, q: string) {
    const row = this.requireRow(gameId);
    const tgt = this.target(row);
    const facets: string[][] = [
      [`project_type:${PROJECT_TYPE[tgt.kind]}`],
      [`categories:${tgt.loader}`],
    ];
    if (tgt.version) facets.push([`versions:${tgt.version}`]);
    const params = new URLSearchParams({
      query: q,
      limit: '20',
      index: 'relevance',
      facets: JSON.stringify(facets),
    });
    const parsed = searchSchema.safeParse(await this.getJson(`/search?${params.toString()}`));
    if (!parsed.success) throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    const installed = new Set([...this.meta(gameId).values()].map((m) => m.projectId));
    return {
      hits: parsed.data.hits
        .filter((h) => idSchema.safeParse(h.project_id).success)
        .slice(0, 20)
        .map((h) => ({
          projectId: h.project_id,
          slug: cut(h.slug, 100),
          title: cut(h.title, 200),
          description: cut(h.description, 400),
          downloads: Math.max(0, Math.floor(h.downloads)),
          installed: installed.has(h.project_id),
        })),
    };
  }

  /** Newest version for loader + game version, then game.mods.install on the agent. */
  async install(gameId: string, ref: string): Promise<GameModsView> {
    const row = this.requireRow(gameId);
    const tgt = this.target(row);
    if (!refSchema.safeParse(ref).success) throw new HttpError(400, 'invalid_input');
    const project = projectSchema.safeParse(
      await this.getJson(`/project/${encodeURIComponent(ref)}`),
    );
    if (!project.success || (project.data.id !== ref && project.data.slug !== ref)) {
      throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    }
    // From here on only the id Modrinth returned is used.
    const projectId = project.data.id;
    const params = new URLSearchParams({ loaders: JSON.stringify([tgt.loader]) });
    if (tgt.version) params.set('game_versions', JSON.stringify([tgt.version]));
    const versions = versionsSchema.safeParse(
      await this.getJson(`/project/${encodeURIComponent(projectId)}/version?${params.toString()}`),
    );
    if (!versions.success) throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
    const newest = versions.data
      .filter((v) => v.project_id === projectId)
      .sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published))[0];
    if (!newest) throw new HttpError(404, 'not_found', undefined, 'Keine passende Version');
    const file = pickModFile(newest);
    if (!file) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Datei nicht von Modrinth oder ohne Prüfsumme',
      );
    }
    const data = await this.deps.games.callAgent(
      row,
      'game.mods.install',
      { gameId: row.name, kind: tgt.kind, ...file },
      INSTALL_TIMEOUT_MS,
    );
    const done = gameModFileSchema.safeParse(data);
    const fileName = done.success ? done.data.fileName : file.fileName;
    const title = cut(project.data.title.replace(/[\p{Cc}\p{Cf}]/gu, ''), 200);
    const now = this.deps.now();
    this.deps.db
      .insert(gameMods)
      .values({ gameId, fileName, projectId, title, installedAt: now })
      .onConflictDoUpdate({
        target: [gameMods.gameId, gameMods.fileName],
        set: { projectId, title, installedAt: now },
      })
      .run();
    this.deps.games.setModsRestartNeeded(gameId, true);
    writeAudit(this.deps.db, now, {
      actor: 'admin',
      action: 'game.mod_installed',
      target: gameId,
      details: { name: row.name, projectId, fileName, sha512: file.sha512.slice(0, 16) },
    });
    return this.list(gameId);
  }

  async remove(gameId: string, fileName: string): Promise<GameModsView> {
    const row = this.requireRow(gameId);
    const tgt = this.target(row);
    if (!modFileNameSchema.safeParse(fileName).success) throw new HttpError(400, 'invalid_input');
    await this.deps.games.callAgent(
      row,
      'game.mods.remove',
      { gameId: row.name, kind: tgt.kind, fileName },
      MODS_RPC_TIMEOUT_MS,
    );
    this.deps.db
      .delete(gameMods)
      .where(and(eq(gameMods.gameId, gameId), eq(gameMods.fileName, fileName)))
      .run();
    this.deps.games.setModsRestartNeeded(gameId, true);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'game.mod_removed',
      target: gameId,
      details: { name: row.name, fileName },
    });
    return this.list(gameId);
  }

  // ---- M24 suggestions ------------------------------------------------------------------

  private readonly cache = new Map<string, { at: number; value: unknown }>();

  private async cached<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.deps.now() - hit.at < SUGGEST_CACHE_MS) return hit.value as T;
    const value = await fn();
    if (this.cache.size > 2000) this.cache.clear();
    this.cache.set(key, { at: this.deps.now(), value });
    return value;
  }

  /** Loader, kind and Minecraft version of a game, null when it has no mods. */
  targetOf(row: GameServerRow): { kind: ModKind; loader: string; version: string | null } | null {
    try {
      return this.target(row);
    } catch {
      return null;
    }
  }

  /** Mods/plugins the core installed (metadata only, no agent call). */
  installedProjects(gameId: string): { projectId: string; title: string }[] {
    return [...this.meta(gameId).values()];
  }

  /** Newest Minecraft release (not snapshot) known to Modrinth. Cached 6 h. */
  async latestRelease(): Promise<string | null> {
    return this.cached('release', async () => {
      const parsed = gameVersionsSchema.safeParse(await this.getJson('/tag/game_version'));
      if (!parsed.success) throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
      const newest = parsed.data
        .filter((v) => v.version_type === 'release' && VERSION_RE.test(v.version))
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))[0];
      return newest?.version ?? null;
    });
  }

  /** Whether a project has a version for loader + game version. Cached 6 h. */
  async hasVersionFor(projectId: string, loader: string, version: string): Promise<boolean> {
    if (!idSchema.safeParse(projectId).success || !VERSION_RE.test(version)) return false;
    return this.cached(`v:${projectId}:${loader}:${version}`, async () => {
      const params = new URLSearchParams({
        loaders: JSON.stringify([loader]),
        game_versions: JSON.stringify([version]),
      });
      let data: unknown;
      try {
        data = await this.getJson(
          `/project/${encodeURIComponent(projectId)}/version?${params.toString()}`,
        );
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return false;
        throw err;
      }
      const parsed = versionsSchema.safeParse(data);
      if (!parsed.success) throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
      return parsed.data.some((v) => v.project_id === projectId);
    });
  }

  // ---- M24 Wunschliste and Modpack-Assistent ----------------------------------------------

  /** Modrinth project by id or slug (id, slug, title from Modrinth). Cached 6 h. */
  async projectInfo(ref: string): Promise<{ id: string; slug: string; title: string } | null> {
    if (!refSchema.safeParse(ref).success) return null;
    return this.cached(`p:${ref}`, async () => {
      let data: unknown;
      try {
        data = await this.getJson(`/project/${encodeURIComponent(ref)}`);
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return null;
        throw err;
      }
      const p = projectSchema.safeParse(data);
      if (!p.success || (p.data.id !== ref && p.data.slug !== ref)) return null;
      return {
        id: p.data.id,
        slug: cut(p.data.slug ?? p.data.id, 100),
        title: cut(p.data.title.replace(/[\p{Cc}\p{Cf}]/gu, ''), 200),
      };
    });
  }

  /**
   * The newest version of a project for loader + game version with its required
   * and incompatible project ids; null when there is none. Cached 6 h.
   */
  async resolveFor(
    ref: string,
    loader: string,
    version: string,
  ): Promise<{
    projectId: string;
    slug: string;
    title: string;
    versionNumber: string;
    sizeBytes: number;
    required: string[];
    incompatible: string[];
  } | null> {
    if (!VERSION_RE.test(version)) return null;
    const info = await this.projectInfo(ref);
    if (!info) return null;
    return this.cached(`r:${info.id}:${loader}:${version}`, async () => {
      const params = new URLSearchParams({
        loaders: JSON.stringify([loader]),
        game_versions: JSON.stringify([version]),
      });
      let data: unknown;
      try {
        data = await this.getJson(
          `/project/${encodeURIComponent(info.id)}/version?${params.toString()}`,
        );
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) return null;
        throw err;
      }
      const parsed = versionsSchema.safeParse(data);
      if (!parsed.success) throw new HttpError(502, 'internal', undefined, MODRINTH_DOWN);
      const newest = parsed.data
        .filter((v) => v.project_id === info.id)
        .sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published))[0];
      if (!newest) return null;
      const file = pickModFile(newest);
      if (!file) return null;
      const deps = (newest.dependencies ?? []).filter(
        (d): d is { project_id: string; dependency_type: string } =>
          typeof d.project_id === 'string' && idSchema.safeParse(d.project_id).success,
      );
      return {
        projectId: info.id,
        slug: info.slug,
        title: info.title,
        versionNumber: cut((newest.version_number ?? '').replace(/[^\w.+-]/g, ''), 60),
        sizeBytes: file.sizeBytes,
        required: deps.filter((d) => d.dependency_type === 'required').map((d) => d.project_id),
        incompatible: deps
          .filter((d) => d.dependency_type === 'incompatible')
          .map((d) => d.project_id),
      };
    });
  }

  private requireRow(gameId: string): GameServerRow {
    const row = this.deps.games.row(gameId);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }
}

/** Response text up to `max` bytes, null when larger. */
export async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

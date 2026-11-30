import { createHash, randomBytes } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  gameModsListDataSchema,
  MODPACK_HOSTS,
  modpackPreviewSchema,
  PACK_CONFIG_BATCH_BYTES,
  PACK_CONFIG_BATCH_FILES,
  PACK_LOADER_TYPE,
  PACK_MAX_BYTES,
  ruleRamGb,
  type ModpackJob,
  type ModpackPreview,
  type PackLoader,
  type ShareModpackResponse,
} from '@hz/shared';
import type { FetchLike } from '../checks/rdap.js';
import type { Clock } from '../clock.js';
import type { SecretBox } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { readCapped } from './mods.js';
import {
  cfFilesResponseSchema,
  curseforgeFiles,
  curseforgePackUrl,
  isAllowedUrl,
  modrinthPackUrl,
  packDiff,
  PackError,
  parseCurseforgeZip,
  parseMrpack,
  parsePack,
  parsePackLink,
  type PackConfigFile,
  type PackFile,
  type ParsedPack,
} from './packs.js';
import type { GameServerRow } from '../db/schema.js';
import type { GameService } from './service.js';

/**
 * M27 modpacks from Modrinth (.mrpack) and CurseForge (zip): upload or link,
 * preview, install with backup, start check and rollback.
 *
 * The core only talks to api.modrinth.com, cdn.modrinth.com (pack file),
 * api.curseforge.com and the CurseForge CDN (pack file). Mod jars are fetched by
 * the agent (game.mods.install / game.mods.install_cf), which checks host, size
 * and checksum again. The CurseForge key is stored encrypted and never leaves
 * the core (not in a response, a log line or an error text).
 */

export const CF_KEY_SETTING = 'games.curseforge';
const CF_KEY_AAD = 'settings:games.curseforge';
const packMetaKey = (gameId: string): string => `game.modpack.${gameId}`;
const API_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60_000;
const API_MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const PLAN_TTL_MS = 30 * 60_000;
const PLANS_MAX = 50;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const RPC_TIMEOUT_MS = 30_000;
/** Start check: this many status polls, `START_POLL_MS` apart (10 min for Forge packs). */
export const START_CHECK_TRIES = 60;
export const START_POLL_MS = 10_000;
const CF_MINECRAFT = 432;
const CF_MODPACKS = 4471;
const USER_AGENT = 'homelab-zentrale';
const NOT_REACHABLE = 'Modpack-Quelle nicht erreichbar';

const storedKeySchema = z.object({ keyEnc: z.string() });
const packMetaSchema = z.object({
  source: z.enum(['modrinth', 'curseforge']),
  name: z.string(),
  version: z.string(),
  gameVersion: z.string(),
  loader: z.enum(['fabric', 'forge', 'neoforge', 'quilt']),
  link: z.string().nullable(),
  files: z.array(z.string()),
});
type PackMeta = z.infer<typeof packMetaSchema>;

const mrProjectSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9]{8}$/),
  slug: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  project_type: z.string(),
});
const mrVersionSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  date_published: z.string(),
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
});
const cfModSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  classId: z.number().int().optional(),
  mainFileId: z.number().int(),
});
const cfFileOneSchema = z.object({
  data: z.object({
    id: z.number().int(),
    downloadUrl: z.string().nullable().optional(),
    fileLength: z.number().int(),
    hashes: z.array(z.object({ value: z.string(), algo: z.number().int() })).max(10),
  }),
});

interface Plan {
  id: string;
  gameId: string;
  at: number;
  pack: ParsedPack;
  link: string | null;
}

export interface PackImportDeps {
  db: Db;
  now: Clock;
  box: SecretBox;
  games: GameService;
  log: FastifyBaseLogger;
  fetch?: FetchLike;
  /** Pause between start checks (tests: none). */
  sleep?: (ms: number) => Promise<void>;
  startCheckTries?: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

export class PackImportService {
  private readonly plans = new Map<string, Plan>();
  private readonly jobs = new Map<string, ModpackJob>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: PackImportDeps) {}

  // ---- CurseForge key ------------------------------------------------------------

  keySet(): boolean {
    return storedKeySchema.safeParse(readSetting(this.deps.db, CF_KEY_SETTING)).success;
  }

  setKey(key: string): void {
    writeSetting(
      this.deps.db,
      CF_KEY_SETTING,
      { keyEnc: this.deps.box.encrypt(key, CF_KEY_AAD) },
      this.deps.now(),
    );
  }

  clearKey(): void {
    writeSetting(this.deps.db, CF_KEY_SETTING, {}, this.deps.now());
  }

  private key(): string | null {
    const s = storedKeySchema.safeParse(readSetting(this.deps.db, CF_KEY_SETTING));
    if (!s.success) return null;
    try {
      return this.deps.box.decrypt(s.data.keyEnc, CF_KEY_AAD);
    } catch {
      return null;
    }
  }

  // ---- HTTP (fixed hosts only) ---------------------------------------------------

  private async getJson(
    url: string,
    init: { method?: string; body?: string } = {},
  ): Promise<unknown> {
    const api = new URL(url).hostname;
    if (!isAllowedUrl(url, [MODPACK_HOSTS.modrinthApi, MODPACK_HOSTS.curseforgeApi])) {
      throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': USER_AGENT,
    };
    if (api === MODPACK_HOSTS.curseforgeApi) {
      const key = this.key();
      if (key === null) {
        throw new HttpError(409, 'conflict', undefined, 'CurseForge braucht einen API-Key.');
      }
      headers['x-api-key'] = key;
    }
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await (this.deps.fetch ?? fetch)(url, {
        method: init.method ?? 'GET',
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 404)
        throw new HttpError(404, 'not_found', undefined, 'Modpack nicht gefunden.');
      if (res.status === 401 || res.status === 403) {
        throw new HttpError(409, 'conflict', undefined, 'CurseForge lehnt den API-Key ab.');
      }
      throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    }
    const text = await readCapped(res, API_MAX_BYTES);
    if (text === null) throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    }
  }

  /** Downloads a pack file; every hop must pass `allowed`; size and checksum are checked. */
  private async download(
    url: string,
    allowed: (u: string) => boolean,
    expect: { bytes: number; algo: 'sha512' | 'sha1'; hash: string },
  ): Promise<Buffer> {
    if (expect.bytes < 1 || expect.bytes > PACK_MAX_BYTES) {
      throw new HttpError(400, 'invalid_input', undefined, 'Pack zu groß.');
    }
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!allowed(current)) {
        throw new HttpError(400, 'invalid_input', undefined, 'Download-Host nicht erlaubt.');
      }
      let res: Response;
      try {
        res = await (this.deps.fetch ?? fetch)(current, {
          method: 'GET',
          headers: { 'user-agent': USER_AGENT },
          redirect: 'manual',
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
      } catch {
        throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined);
        const loc = res.headers.get('location');
        if (!loc) throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
        try {
          current = new URL(loc, current).toString();
        } catch {
          throw new HttpError(400, 'invalid_input', undefined, 'Download-Host nicht erlaubt.');
        }
        continue;
      }
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > expect.bytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpError(400, 'invalid_input', undefined, 'Pack größer als angekündigt.');
        }
        chunks.push(Buffer.from(value));
      }
      const buf = Buffer.concat(chunks);
      if (buf.length !== expect.bytes) {
        throw new HttpError(400, 'invalid_input', undefined, 'Pack unvollständig.');
      }
      if (createHash(expect.algo).update(buf).digest('hex') !== expect.hash.toLowerCase()) {
        throw new HttpError(400, 'invalid_input', undefined, 'Prüfsumme des Packs falsch.');
      }
      return buf;
    }
    throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
  }

  // ---- preview -------------------------------------------------------------------

  private requireMods(gameId: string) {
    const row = this.deps.games.row(gameId);
    if (!row) throw new HttpError(404, 'not_found');
    const t = this.deps.games.templates.get(row.templateId)?.template;
    const typeField = t?.mods ? t.fields.find((f) => f.key === t.mods?.typeField) : undefined;
    if (!t?.mods || typeField?.type !== 'select') {
      throw new HttpError(409, 'conflict', undefined, 'Dieser Gameserver kann keine Modpacks.');
    }
    return { row, t, typeOptions: typeField.options };
  }

  private async resolveCurseforge(pack: ParsedPack): Promise<ParsedPack> {
    if (pack.curseforgeFiles.length === 0) return pack;
    if (this.key() === null) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'CurseForge-Packs brauchen einen kostenlosen API-Key (console.curseforge.com).',
      );
    }
    const raw = await this.getJson(`https://${MODPACK_HOSTS.curseforgeApi}/v1/mods/files`, {
      method: 'POST',
      body: JSON.stringify({ fileIds: pack.curseforgeFiles.map((f) => f.fileId) }),
    });
    const parsed = cfFilesResponseSchema.safeParse(raw);
    if (!parsed.success) throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    const r = curseforgeFiles(parsed.data.data);
    return { ...pack, files: r.files, skipped: [...pack.skipped, ...r.skipped] };
  }

  private toPreview(gameId: string, pack: ParsedPack, link: string | null): ModpackPreview {
    const { row, t, typeOptions } = this.requireMods(gameId);
    if (!typeOptions.includes(PACK_LOADER_TYPE[pack.loader])) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        `Loader ${pack.loader} wird nicht unterstützt.`,
      );
    }
    // Old plans go first; at most PLANS_MAX are kept.
    const now = this.deps.now();
    for (const [id, p] of this.plans) if (now - p.at > PLAN_TTL_MS) this.plans.delete(id);
    while (this.plans.size >= PLANS_MAX) {
      const first = this.plans.keys().next();
      if (first.done) break;
      this.plans.delete(first.value);
    }
    const id = randomBytes(12).toString('base64url');
    this.plans.set(id, { id, gameId, at: now, pack, link });
    const before = this.meta(gameId)?.files ?? [];
    const memField = t.fields.find((f) => f.key === 'MEMORY');
    const values = this.deps.games.fieldValuesOf(row);
    const players = typeof values.MAX_PLAYERS === 'number' ? values.MAX_PLAYERS : 10;
    const ram =
      memField?.type === 'select'
        ? ruleRamGb({
            recommendedGb: Number(t.ram.recommended.slice(0, -1)),
            typicalPlayers: t.catalog?.players ?? 10,
            players,
            mods: pack.files.length,
            options: memField.options,
          })
        : null;
    return modpackPreviewSchema.parse({
      planId: id,
      source: pack.source,
      name: pack.name,
      version: pack.version,
      gameVersion: pack.gameVersion,
      loader: pack.loader,
      loaderVersion: pack.loaderVersion,
      mods: pack.files.map((f) => ({
        fileName: f.fileName,
        sizeBytes: f.sizeBytes,
        origin: f.origin,
      })),
      skipped: pack.skipped,
      overrides: { ...pack.overrides, configFiles: pack.configs.length },
      diff:
        before.length === 0
          ? { added: [], removed: [], updated: [] }
          : packDiff(
              before,
              pack.files.map((f) => f.fileName),
            ),
      totalBytes: pack.files.reduce((a, f) => a + f.sizeBytes, 0),
      ramGb: ram?.ramGb ?? null,
      ramText: ram?.text ?? 'Keine RAM-Auswahl in dieser Vorlage.',
      clientLink: link,
    });
  }

  async previewUpload(gameId: string, buf: Buffer): Promise<ModpackPreview> {
    this.requireMods(gameId);
    let pack: ParsedPack;
    try {
      pack = parsePack(buf);
    } catch (err) {
      if (err instanceof PackError)
        throw new HttpError(400, 'invalid_input', undefined, err.message);
      throw err;
    }
    pack = await this.resolveCurseforge(pack);
    return this.toPreview(gameId, pack, null);
  }

  async previewLink(gameId: string, ref: string): Promise<ModpackPreview> {
    this.requireMods(gameId);
    let link;
    try {
      link = parsePackLink(ref);
    } catch (err) {
      if (err instanceof PackError)
        throw new HttpError(400, 'invalid_input', undefined, err.message);
      throw err;
    }
    if (link.source === 'modrinth') {
      const api = `https://${MODPACK_HOSTS.modrinthApi}/v2`;
      const project = mrProjectSchema.safeParse(
        await this.getJson(`${api}/project/${encodeURIComponent(link.project)}`),
      );
      if (!project.success) throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
      if (project.data.project_type !== 'modpack') {
        throw new HttpError(400, 'invalid_input', undefined, 'Das ist kein Modpack.');
      }
      const pid = project.data.id;
      let version: z.infer<typeof mrVersionSchema> | undefined;
      if (link.version !== null) {
        const v = mrVersionSchema.safeParse(
          await this.getJson(`${api}/version/${encodeURIComponent(link.version)}`),
        );
        if (!v.success || v.data.project_id !== pid) {
          throw new HttpError(404, 'not_found', undefined, 'Version nicht gefunden.');
        }
        version = v.data;
      } else {
        const list = z
          .array(mrVersionSchema)
          .max(500)
          .safeParse(await this.getJson(`${api}/project/${encodeURIComponent(pid)}/version`));
        if (!list.success) throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
        version = list.data
          .filter((v) => v.project_id === pid)
          .sort((a, b) => Date.parse(b.date_published) - Date.parse(a.date_published))[0];
      }
      const file = version?.files.find((f) => f.primary) ?? version?.files[0];
      const sha512 = file?.hashes.sha512?.toLowerCase() ?? '';
      if (!file || !modrinthPackUrl(file.url) || !/^[0-9a-f]{128}$/.test(sha512)) {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Keine .mrpack-Datei von cdn.modrinth.com.',
        );
      }
      const buf = await this.download(file.url, modrinthPackUrl, {
        bytes: file.size,
        algo: 'sha512',
        hash: sha512,
      });
      let pack: ParsedPack;
      try {
        pack = parseMrpack(buf);
      } catch (err) {
        if (err instanceof PackError)
          throw new HttpError(400, 'invalid_input', undefined, err.message);
        throw err;
      }
      return this.toPreview(gameId, pack, `https://modrinth.com/modpack/${project.data.slug}`);
    }
    // CurseForge
    const api = `https://${MODPACK_HOSTS.curseforgeApi}/v1`;
    let mod: z.infer<typeof cfModSchema> | undefined;
    if (link.projectId !== null) {
      const r = z
        .object({ data: cfModSchema })
        .safeParse(await this.getJson(`${api}/mods/${link.projectId}`));
      mod = r.success ? r.data.data : undefined;
    } else if (link.slug !== null) {
      const q = new URLSearchParams({
        gameId: String(CF_MINECRAFT),
        classId: String(CF_MODPACKS),
        slug: link.slug,
      });
      const r = z
        .object({ data: z.array(cfModSchema).max(50) })
        .safeParse(await this.getJson(`${api}/mods/search?${q.toString()}`));
      mod = r.success ? r.data.data.find((m) => m.slug === link.slug) : undefined;
    }
    if (!mod) throw new HttpError(404, 'not_found', undefined, 'Modpack nicht gefunden.');
    if (mod.classId !== undefined && mod.classId !== CF_MODPACKS) {
      throw new HttpError(400, 'invalid_input', undefined, 'Das ist kein Modpack.');
    }
    const f = cfFileOneSchema.safeParse(
      await this.getJson(`${api}/mods/${mod.id}/files/${mod.mainFileId}`),
    );
    if (!f.success) throw new HttpError(502, 'internal', undefined, NOT_REACHABLE);
    const sha1 = f.data.data.hashes.find((h) => h.algo === 1)?.value.toLowerCase() ?? '';
    const url = f.data.data.downloadUrl ?? '';
    if (!curseforgePackUrl(url) || !/^[0-9a-f]{40}$/.test(sha1)) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Pack-Download bei CurseForge nicht erlaubt.',
      );
    }
    const buf = await this.download(url, curseforgePackUrl, {
      bytes: f.data.data.fileLength,
      algo: 'sha1',
      hash: sha1,
    });
    let pack: ParsedPack;
    try {
      pack = parseCurseforgeZip(buf);
    } catch (err) {
      if (err instanceof PackError)
        throw new HttpError(400, 'invalid_input', undefined, err.message);
      throw err;
    }
    pack = await this.resolveCurseforge(pack);
    return this.toPreview(gameId, pack, null);
  }

  // ---- install -------------------------------------------------------------------

  private meta(gameId: string): PackMeta | null {
    const m = packMetaSchema.safeParse(readSetting(this.deps.db, packMetaKey(gameId)));
    return m.success ? m.data : null;
  }

  status(gameId: string): ModpackJob {
    return this.jobs.get(gameId) ?? { state: 'idle', step: null, pack: null, finishedAt: null };
  }

  private step(gameId: string, step: string): void {
    const j = this.jobs.get(gameId);
    if (j) this.jobs.set(gameId, { ...j, step });
    this.deps.games.pushEvent(gameId, 'progress', `Modpack: ${step}`);
  }

  install(gameId: string, planId: string): ModpackJob {
    const plan = this.plans.get(planId);
    if (!plan || plan.gameId !== gameId || this.deps.now() - plan.at > PLAN_TTL_MS) {
      throw new HttpError(404, 'not_found', undefined, 'Vorschau abgelaufen, bitte neu laden.');
    }
    this.requireMods(gameId);
    if (this.jobs.get(gameId)?.state === 'running' || this.deps.games.isBusy(gameId)) {
      throw new HttpError(409, 'busy');
    }
    if (plan.pack.files.length === 0) {
      throw new HttpError(409, 'conflict', undefined, 'Das Pack hat keine ladbaren Mods.');
    }
    this.plans.delete(planId);
    const job: ModpackJob = {
      state: 'running',
      step: 'Backup …',
      pack: { name: plan.pack.name, version: plan.pack.version },
      finishedAt: null,
    };
    this.jobs.set(gameId, job);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'game.modpack_import',
      target: gameId,
      details: {
        source: plan.pack.source,
        name: plan.pack.name,
        version: plan.pack.version,
        mods: plan.pack.files.length,
      },
    });
    const p = this.run(gameId, plan).catch((err: unknown) => {
      this.deps.log.warn({ gameId, err: err instanceof Error ? err.name : 'error' }, 'modpack job');
      this.finish(gameId, 'failed', 'Unerwarteter Fehler');
    });
    this.running.add(p);
    void p.finally(() => this.running.delete(p));
    return job;
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private finish(gameId: string, state: 'ok' | 'rolled_back' | 'failed', step: string): void {
    const j = this.jobs.get(gameId);
    this.jobs.set(gameId, {
      state,
      step,
      pack: j?.pack ?? null,
      finishedAt: iso(this.deps.now()),
    });
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: `game.modpack_${state}`,
      target: gameId,
      details: { step },
    });
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  private async waitIdle(gameId: string): Promise<void> {
    for (let i = 0; i < 360 && this.deps.games.isBusy(gameId); i++) {
      await this.sleep(5_000);
      await this.deps.games.idle();
    }
  }

  private async startsOk(gameId: string): Promise<boolean> {
    const tries = this.deps.startCheckTries ?? START_CHECK_TRIES;
    for (let i = 0; i < tries; i++) {
      await this.sleep(START_POLL_MS);
      await this.deps.games.statusTick();
      const s = this.deps.games.summary(gameId);
      if (s && (s.status === 'ok' || s.status === 'warn') && s.players !== null) return true;
      if (s?.status === 'crit' && i >= 2) return false;
    }
    return false;
  }

  private async installFile(gameId: string, f: PackFile): Promise<void> {
    const row = this.deps.games.row(gameId);
    if (!row) throw new Error('gone');
    if (f.hash.algo === 'sha512') {
      await this.deps.games.callAgent(
        row,
        'game.mods.install',
        {
          gameId: row.name,
          kind: 'mods',
          url: f.url,
          fileName: f.fileName,
          sha512: f.hash.value,
          sizeBytes: f.sizeBytes,
        },
        INSTALL_TIMEOUT_MS,
      );
    } else {
      await this.deps.games.callAgent(
        row,
        'game.mods.install_cf',
        {
          gameId: row.name,
          kind: 'mods',
          url: f.url,
          fileName: f.fileName,
          sha1: f.hash.value,
          sizeBytes: f.sizeBytes,
        },
        INSTALL_TIMEOUT_MS,
      );
    }
  }

  private async run(gameId: string, plan: Plan): Promise<void> {
    const games = this.deps.games;
    const pack = plan.pack;
    const backup = await games.backupNow(gameId);
    if (!backup.ok) {
      this.finish(gameId, 'failed', 'Backup fehlgeschlagen, nichts geändert.');
      return;
    }
    // The backup this run made, not just the newest one in the list.
    const backupId = backup.backupId;
    const row = games.row(gameId);
    if (!row) {
      this.finish(gameId, 'failed', 'Gameserver nicht gefunden, nichts geändert.');
      return;
    }
    const { t } = this.requireMods(gameId);
    const prev = games.fieldValuesOf(row);
    const mods = t.mods;
    if (!mods) return;
    const keys = [mods.typeField, mods.versionField, 'MEMORY'];
    const before: Record<string, string | number | boolean> = {};
    for (const k of keys) {
      const v = prev[k];
      if (v !== undefined) before[k] = v;
    }
    const wasRunning = games.isRunning(gameId);
    try {
      if (wasRunning) {
        this.step(gameId, 'Server wird gestoppt …');
        await games.action(gameId, 'stop');
      }
      this.step(gameId, 'Server-Typ und Version …');
      const values: Record<string, string> = {
        [mods.typeField]: PACK_LOADER_TYPE[pack.loader satisfies PackLoader],
        [mods.versionField]: pack.gameVersion,
      };
      const preview = this.memoryFor(gameId, pack.files.length);
      if (preview !== null) values.MEMORY = preview;
      await games.update(gameId, { values });
      this.step(gameId, 'Alte Mods entfernen …');
      const listed = gameModsListDataSchema.safeParse(
        await games.callAgent(
          row,
          'game.mods.list',
          { gameId: row.name, kind: 'mods' },
          RPC_TIMEOUT_MS,
        ),
      );
      for (const f of listed.success ? listed.data.files : []) {
        await games.callAgent(
          row,
          'game.mods.remove',
          { gameId: row.name, kind: 'mods', fileName: f.fileName },
          RPC_TIMEOUT_MS,
        );
      }
      let n = 0;
      for (const f of pack.files) {
        n += 1;
        this.step(gameId, `Mods laden ${n}/${pack.files.length} …`);
        await this.installFile(gameId, f);
      }
      await this.writeConfigs(gameId, row, pack.configs);
      this.step(gameId, 'Server startet, Prüfung läuft …');
      await games.action(gameId, 'start');
      if (!(await this.startsOk(gameId))) throw new Error('start check');
    } catch {
      await this.rollback(gameId, backupId, row.name, before, wasRunning);
      return;
    }
    writeSetting(
      this.deps.db,
      packMetaKey(gameId),
      {
        source: pack.source,
        name: pack.name,
        version: pack.version,
        gameVersion: pack.gameVersion,
        loader: pack.loader,
        link: plan.link,
        files: pack.files.map((f) => f.fileName),
      } satisfies PackMeta,
      this.deps.now(),
    );
    games.setModsRestartNeeded(gameId, false);
    this.finish(gameId, 'ok', `${pack.name} ${pack.version} läuft.`);
  }

  /** Config overrides in batches that fit one agent message (game.files.write). */
  private async writeConfigs(
    gameId: string,
    row: GameServerRow,
    configs: readonly PackConfigFile[],
  ): Promise<void> {
    let batch: PackConfigFile[] = [];
    let bytes = 0;
    let done = 0;
    const flush = async (): Promise<void> => {
      if (batch.length === 0) return;
      this.step(gameId, `Konfiguration ${done + batch.length}/${configs.length} …`);
      await this.deps.games.callAgent(
        row,
        'game.files.write',
        {
          gameId: row.name,
          files: batch.map((c) => ({ path: c.path, data: c.data.toString('base64') })),
        },
        RPC_TIMEOUT_MS,
      );
      done += batch.length;
      batch = [];
      bytes = 0;
    };
    for (const c of configs) {
      if (
        batch.length >= PACK_CONFIG_BATCH_FILES ||
        bytes + c.data.length > PACK_CONFIG_BATCH_BYTES
      ) {
        await flush();
      }
      batch.push(c);
      bytes += c.data.length;
    }
    await flush();
  }

  /** MEMORY option from the RAM rule when it is larger than the current one. */
  private memoryFor(gameId: string, mods: number): string | null {
    const row = this.deps.games.row(gameId);
    const t = row ? this.deps.games.templates.get(row.templateId)?.template : undefined;
    const mem = t?.fields.find((f) => f.key === 'MEMORY');
    if (!row || !t || mem?.type !== 'select') return null;
    const values = this.deps.games.fieldValuesOf(row);
    const cur = typeof values.MEMORY === 'string' ? Number(values.MEMORY.slice(0, -1)) : 0;
    const r = ruleRamGb({
      recommendedGb: Number(t.ram.recommended.slice(0, -1)),
      typicalPlayers: t.catalog?.players ?? 10,
      players: typeof values.MAX_PLAYERS === 'number' ? values.MAX_PLAYERS : 10,
      mods,
      options: mem.options,
    });
    return r.ramGb > cur && mem.options.includes(`${r.ramGb}G`) ? `${r.ramGb}G` : null;
  }

  private async rollback(
    gameId: string,
    backupId: string,
    name: string,
    before: Record<string, string | number | boolean>,
    wasRunning: boolean,
  ): Promise<void> {
    const games = this.deps.games;
    this.step(gameId, 'Fehler: zurück zum Backup …');
    try {
      await this.waitIdle(gameId);
      if (games.isRunning(gameId)) await games.action(gameId, 'stop');
      await games.update(gameId, { values: before });
      games.restore(gameId, backupId, name);
      await games.idle();
      await this.waitIdle(gameId);
      if (wasRunning) await games.action(gameId, 'start');
    } catch {
      this.finish(
        gameId,
        'failed',
        'Pack startet nicht, Zurücksetzen fehlgeschlagen. Backup manuell einspielen.',
      );
      return;
    }
    this.finish(
      gameId,
      'rolled_back',
      'Pack startet nicht. Das Backup von vorher ist wieder eingespielt.',
    );
  }

  // ---- friends -------------------------------------------------------------------

  friendPack(gameId: string): ShareModpackResponse['pack'] {
    const m = this.meta(gameId);
    if (!m) return null;
    return {
      name: m.name,
      version: m.version,
      gameVersion: m.gameVersion,
      loader: m.loader,
      link:
        m.link !== null && /^https:\/\/modrinth\.com\/modpack\/[A-Za-z0-9_-]{1,64}$/.test(m.link)
          ? m.link
          : null,
    };
  }
}

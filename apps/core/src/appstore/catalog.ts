import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { z } from 'zod';
import {
  APP_CATALOG_MAX_APPS,
  APP_CATALOG_MAX_DOWNLOAD_BYTES,
  APP_CATALOG_MAX_UNPACKED_BYTES,
  APP_CATALOG_SOURCES,
  appTemplateMetaSchema,
  type AppCatalogDiff,
  type AppCatalogId,
  type AppCatalogSource,
  type AppCatalogState,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import { writeAudit } from '../db/audit.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { convertCasaos, convertUmbrel, type ImportedApp } from './catalog-convert.js';
import { readTarGz, TarError } from './tar-stream.js';
import type { AppTemplate } from './templates.js';

/**
 * M29 foreign catalogs (optional, every catalog off by default). The core only
 * downloads the fixed URLs of APP_CATALOG_SOURCES (exact https host, redirects
 * refused, size limits), converts every app with catalog-convert.ts (the same
 * check as custom templates, never exceptions) and keeps the result in the
 * settings table, pinned to the commit of the archive. "Aktualisieren" downloads
 * into `pending` (preview new/changed/removed); only "Übernehmen" with that
 * commit replaces the snapshot in use. Imported apps that fail the check are
 * listed with their reason and can never be installed.
 */

export type CatalogFetch = (
  url: string,
  init: { redirect: 'manual'; signal: AbortSignal },
) => Promise<Pick<Response, 'status' | 'body'>>;

export interface CatalogLog {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;
const SETTINGS_PREFIX = 'apps.catalog.';
/** One download per catalog and minute (the archives are large). */
const REFRESH_COOLDOWN_MS = 60_000;

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);
const importedSchema = z.strictObject({
  id: z.string().max(40),
  path: z.string().max(120),
  meta: appTemplateMetaSchema,
  compose: z.string().max(64 * 1024),
  problems: z.array(z.string().max(300)).max(20),
});
const snapshotSchema = z.strictObject({
  commit: commitSchema,
  at: z.number().int(),
  apps: z.array(importedSchema).max(APP_CATALOG_MAX_APPS),
});
type Snapshot = z.infer<typeof snapshotSchema>;
const storeSchema = z.strictObject({
  enabled: z.boolean(),
  current: snapshotSchema.nullable(),
  pending: snapshotSchema.nullable(),
  lastError: z.string().max(300).nullable(),
});
type Store = z.infer<typeof storeSchema>;

const EMPTY: Store = { enabled: false, current: null, pending: null, lastError: null };

export function catalogSource(id: AppCatalogId): AppCatalogSource {
  const src = APP_CATALOG_SOURCES.find((s) => s.id === id);
  if (!src) throw new HttpError(404, 'not_found');
  return src;
}

/** The fixed URL must be https on exactly the expected host (no userinfo, no port). */
export function assertFixedUrl(src: AppCatalogSource): URL {
  const u = new URL(src.url);
  if (u.protocol !== 'https:' || u.host !== src.host || u.username !== '' || u.password !== '') {
    throw new Error('catalog url not allowed');
  }
  return u;
}

const CASAOS_FILE = /^[^/]{1,200}\/Apps\/([^/]{1,80})\/docker-compose\.ya?ml$/;
const UMBREL_FILE =
  /^[^/]{1,200}\/([a-z0-9][a-z0-9-]{0,59})\/(umbrel-app\.yml|docker-compose\.yml)$/;

/** Converts the files of one archive into imported apps (sorted, unique ids, capped). */
export function convertArchive(
  src: AppCatalogSource,
  files: ReadonlyMap<string, string>,
): ImportedApp[] {
  const out = new Map<string, ImportedApp>();
  if (src.format === 'casaos') {
    for (const [path, text] of files) {
      const m = CASAOS_FILE.exec(path);
      if (!m?.[1]) continue;
      const app = convertCasaos(src, m[1], text);
      if (app && !out.has(app.id)) out.set(app.id, app);
    }
  } else {
    const byFolder = new Map<string, { manifest?: string; compose?: string }>();
    for (const [path, text] of files) {
      const m = UMBREL_FILE.exec(path);
      if (!m?.[1] || !m[2]) continue;
      const entry = byFolder.get(m[1]) ?? {};
      if (m[2] === 'umbrel-app.yml') entry.manifest = text;
      else entry.compose = text;
      byFolder.set(m[1], entry);
    }
    for (const [folder, e] of byFolder) {
      if (e.manifest === undefined || e.compose === undefined) continue;
      const app = convertUmbrel(src, folder, e.manifest, e.compose);
      if (app && !out.has(app.id)) out.set(app.id, app);
    }
  }
  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id)).slice(0, APP_CATALOG_MAX_APPS);
}

export function diffSnapshots(prev: Snapshot | null, next: Snapshot): AppCatalogDiff {
  const old = new Map((prev?.apps ?? []).map((a) => [a.id, JSON.stringify([a.meta, a.compose])]));
  const now = new Set(next.apps.map((a) => a.id));
  const added: string[] = [];
  const changed: string[] = [];
  for (const a of next.apps) {
    const before = old.get(a.id);
    if (before === undefined) added.push(a.id);
    else if (before !== JSON.stringify([a.meta, a.compose])) changed.push(a.id);
  }
  return {
    commit: next.commit,
    fetchedAt: next.at,
    added,
    changed,
    removed: [...old.keys()].filter((id) => !now.has(id)),
    apps: next.apps.length,
    blocked: next.apps.filter((a) => a.problems.length > 0).length,
  };
}

export class CatalogService {
  private readonly refreshing = new Set<AppCatalogId>();
  /** Start of the last download per catalog (cooldown). */
  private readonly lastRefresh = new Map<AppCatalogId, number>();
  private readonly tracked = new Set<Promise<void>>();
  /** Parsed stores (the settings rows are large; read once per change). */
  private readonly cache = new Map<AppCatalogId, Store>();

  constructor(
    private readonly db: Db,
    private readonly now: Clock,
    private readonly log: CatalogLog,
    private readonly fetchFn: CatalogFetch = (url, init) => fetch(url, init),
  ) {}

  private store(id: AppCatalogId): Store {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const parsed = storeSchema.safeParse(readSetting(this.db, `${SETTINGS_PREFIX}${id}`));
    const s = parsed.success ? parsed.data : EMPTY;
    this.cache.set(id, s);
    return s;
  }

  private save(id: AppCatalogId, s: Store): void {
    writeSetting(this.db, `${SETTINGS_PREFIX}${id}`, s, this.now());
    this.cache.set(id, s);
  }

  states(): AppCatalogState[] {
    return APP_CATALOG_SOURCES.map((src) => {
      const s = this.store(src.id);
      return {
        id: src.id,
        name: src.name,
        license: src.license,
        licenseOk: src.licenseOk,
        enabled: s.enabled,
        commit: s.current?.commit ?? null,
        importedAt: s.current?.at ?? null,
        apps: s.current?.apps.length ?? 0,
        blocked: s.current?.apps.filter((a) => a.problems.length > 0).length ?? 0,
        pending: s.pending ? diffSnapshots(s.current, s.pending) : null,
        refreshing: this.refreshing.has(src.id),
        lastError: s.lastError,
      };
    });
  }

  setEnabled(id: AppCatalogId, enabled: boolean): void {
    const src = catalogSource(id);
    if (enabled && !src.licenseOk) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Die Lizenz dieses Katalogs erlaubt das Einlesen nicht (siehe docs/QUESTIONS.md).',
      );
    }
    this.save(id, { ...this.store(id), enabled });
    writeAudit(this.db, this.now(), {
      actor: 'admin',
      action: enabled ? 'app.catalog_enabled' : 'app.catalog_disabled',
      target: id,
    });
  }

  /** Starts the download into `pending` (background). */
  refresh(id: AppCatalogId): void {
    const src = catalogSource(id);
    const s = this.store(id);
    if (!s.enabled || !src.licenseOk) {
      throw new HttpError(409, 'conflict', undefined, 'Katalog ist ausgeschaltet');
    }
    if (this.refreshing.has(id)) throw new HttpError(409, 'busy');
    const last = this.lastRefresh.get(id);
    const now = this.now();
    if (last !== undefined && now - last < REFRESH_COOLDOWN_MS) {
      const wait = Math.ceil((REFRESH_COOLDOWN_MS - (now - last)) / 1000);
      throw new HttpError(
        429,
        'rate_limited',
        wait,
        'Katalog gerade erst abgerufen, bitte kurz warten',
      );
    }
    this.lastRefresh.set(id, now);
    this.refreshing.add(id);
    const p = this.download(src)
      .then((snap) => {
        this.save(id, { ...this.store(id), pending: snap, lastError: null });
        this.log.info({ catalog: id, apps: snap.apps.length }, 'app catalog downloaded');
      })
      .catch((err: unknown) => {
        const reason =
          err instanceof TarError || err instanceof CatalogError
            ? err.message
            : 'Abruf fehlgeschlagen';
        this.save(id, { ...this.store(id), lastError: reason.slice(0, 300) });
        this.log.warn({ catalog: id, reason }, 'app catalog download failed');
      })
      .finally(() => {
        this.refreshing.delete(id);
        this.tracked.delete(p);
      });
    this.tracked.add(p);
  }

  /** Download, unpack and convert. Throws CatalogError/TarError with a German message. */
  async download(src: AppCatalogSource): Promise<Snapshot> {
    assertFixedUrl(src);
    const res = await this.fetchFn(src.url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    }).catch(() => {
      throw new CatalogError('Katalog nicht erreichbar');
    });
    if (res.status !== 200 || !res.body) {
      // 3xx included: redirects are never followed. Free the connection.
      await res.body?.cancel().catch(() => undefined);
      throw new CatalogError(`Katalog antwortet mit HTTP ${res.status}`);
    }
    const re = src.format === 'casaos' ? CASAOS_FILE : UMBREL_FILE;
    let result;
    try {
      result = await readTarGz(
        Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
        (path) => re.test(path),
        {
          maxCompressedBytes: APP_CATALOG_MAX_DOWNLOAD_BYTES,
          maxUnpackedBytes: APP_CATALOG_MAX_UNPACKED_BYTES,
          maxFiles: APP_CATALOG_MAX_APPS * 2 + 10,
          maxFileBytes: 256 * 1024,
        },
      );
    } catch (err) {
      if (err instanceof TarError) throw new CatalogError(`Archiv ungültig: ${err.message}`);
      throw new CatalogError('Archiv ungültig');
    }
    const commit = commitSchema.safeParse(result.globalComment);
    if (!commit.success) throw new CatalogError('Archiv ohne Commit');
    return { commit: commit.data, at: this.now(), apps: convertArchive(src, result.files) };
  }

  /** Replaces the snapshot in use with the pending one (must be that commit). */
  apply(id: AppCatalogId, commit: string): void {
    const s = this.store(id);
    if (!s.pending || s.pending.commit !== commit) {
      throw new HttpError(409, 'conflict', undefined, 'Diese Katalog-Version liegt nicht bereit');
    }
    const diff = diffSnapshots(s.current, s.pending);
    this.save(id, { ...s, current: s.pending, pending: null });
    writeAudit(this.db, this.now(), {
      actor: 'admin',
      action: 'app.catalog_applied',
      target: id,
      details: {
        commit,
        added: diff.added.length,
        changed: diff.changed.length,
        removed: diff.removed.length,
      },
    });
  }

  discardPending(id: AppCatalogId): void {
    catalogSource(id);
    this.save(id, { ...this.store(id), pending: null });
  }

  /** Imported templates of the switched-on catalogs. */
  templates(): AppTemplate[] {
    const out: AppTemplate[] = [];
    for (const src of APP_CATALOG_SOURCES) {
      const s = this.store(src.id);
      if (!s.enabled || !src.licenseOk || !s.current) continue;
      for (const a of s.current.apps) {
        out.push({
          source: 'catalog',
          meta: a.meta,
          compose: a.compose,
          origin: {
            catalog: src.id,
            name: src.name,
            license: src.license,
            commit: s.current.commit,
            path: a.path,
          },
          problems: a.problems,
        });
      }
    }
    return out;
  }

  template(id: string): AppTemplate | null {
    for (const src of APP_CATALOG_SOURCES) {
      if (!id.startsWith(`${src.prefix}-`)) continue;
      const hit = this.templates().find((t) => t.meta.id === id && t.origin?.catalog === src.id);
      if (hit) return hit;
    }
    return null;
  }

  idle(): Promise<void> {
    return Promise.all([...this.tracked]).then(() => undefined);
  }
}

export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogError';
  }
}

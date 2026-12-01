import {
  APP_SORTS,
  appBackupsResponseSchema,
  appBundleInstallResponseSchema,
  appBundlesResponseSchema,
  appCatalogsResponseSchema,
  appVersionsResponseSchema,
  filterTemplates,
  installedAppSchema,
  type AppArch,
  type AppBackupSchedule,
  type AppBackupsResponse,
  type AppBind,
  type AppBundleSummary,
  type AppCatalogId,
  type AppCatalogState,
  type AppCategory,
  type AppSort,
  type AppTemplateSummary,
  type AppTemplateSource,
  type AppVersionsResponse,
  type InstalledApp,
  type ServerSummary,
} from '@hz/shared';
import { api } from './api.js';
import { formatBytes, formatDateTime } from './format.js';
import { dockerArch } from './gameFeatures.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { appsLibDict } from '../pages/apps/i18n.js';

/** M29 App-Store 2.0: search and filters, bundles, catalogs, versions, backups. */

export const appBundlesKey = ['apps', 'bundles'] as const;
export const appCatalogsKey = ['apps', 'catalogs'] as const;
export const appVersionsKey = (id: string) => ['apps', 'versions', id] as const;
export const appBackupsKey = (id: string) => ['apps', 'backups', id] as const;

const enc = encodeURIComponent;

export async function fetchBundles(signal?: AbortSignal): Promise<AppBundleSummary[]> {
  return (await api('/api/apps/bundles', { schema: appBundlesResponseSchema, signal })).bundles;
}

/** Step-up when a bundle app has exceptions (api() asks). 202. */
export async function installBundle(
  id: string,
  body: { serverId: string; bind: AppBind; acceptExceptions: boolean },
): Promise<InstalledApp[]> {
  const res = await api(`/api/apps/bundles/${enc(id)}/install`, {
    method: 'POST',
    body,
    schema: appBundleInstallResponseSchema,
  });
  return res.apps;
}

export async function fetchCatalogs(signal?: AbortSignal): Promise<AppCatalogState[]> {
  return (await api('/api/apps/catalogs', { schema: appCatalogsResponseSchema, signal })).catalogs;
}

/** Step-up. */
export async function setCatalogEnabled(
  id: AppCatalogId,
  enabled: boolean,
): Promise<AppCatalogState[]> {
  const r = await api(`/api/apps/catalogs/${id}`, {
    method: 'PUT',
    body: { enabled },
    schema: appCatalogsResponseSchema,
  });
  return r.catalogs;
}

export async function refreshCatalog(id: AppCatalogId): Promise<AppCatalogState[]> {
  const r = await api(`/api/apps/catalogs/${id}/refresh`, {
    method: 'POST',
    body: {},
    schema: appCatalogsResponseSchema,
  });
  return r.catalogs;
}

/** Step-up. */
export async function applyCatalog(id: AppCatalogId, commit: string): Promise<AppCatalogState[]> {
  const r = await api(`/api/apps/catalogs/${id}/apply`, {
    method: 'POST',
    body: { commit },
    schema: appCatalogsResponseSchema,
  });
  return r.catalogs;
}

export async function discardCatalog(id: AppCatalogId): Promise<AppCatalogState[]> {
  const r = await api(`/api/apps/catalogs/${id}/pending`, {
    method: 'DELETE',
    schema: appCatalogsResponseSchema,
  });
  return r.catalogs;
}

export function fetchVersions(id: string, signal?: AbortSignal): Promise<AppVersionsResponse> {
  return api(`/api/apps/${enc(id)}/versions`, { schema: appVersionsResponseSchema, signal });
}

/** Step-up and the appId typed again. 202. */
export function rollbackApp(
  id: string,
  index: number,
  confirmName: string,
  acceptExceptions = false,
): Promise<InstalledApp> {
  return api(`/api/apps/${enc(id)}/rollback`, {
    method: 'POST',
    body: { index, confirmName, acceptExceptions },
    schema: installedAppSchema,
  });
}

export function fetchBackups(id: string, signal?: AbortSignal): Promise<AppBackupsResponse> {
  return api(`/api/apps/${enc(id)}/backups`, { schema: appBackupsResponseSchema, signal });
}

export function backupNow(id: string): Promise<AppBackupsResponse> {
  return api(`/api/apps/${enc(id)}/backups`, {
    method: 'POST',
    body: {},
    schema: appBackupsResponseSchema,
  });
}

export function setBackupSchedule(id: string, s: AppBackupSchedule): Promise<AppBackupsResponse> {
  return api(`/api/apps/${enc(id)}/backups/schedule`, {
    method: 'PUT',
    body: s,
    schema: appBackupsResponseSchema,
  });
}

/** Step-up and the appId typed again. 202. */
export function restoreApp(
  id: string,
  fileName: string,
  confirmName: string,
): Promise<AppBackupsResponse> {
  return api(`/api/apps/${enc(id)}/restore`, {
    method: 'POST',
    body: { fileName, confirmName },
    schema: appBackupsResponseSchema,
  });
}

// ---- pure helpers (unit tested) ----

export interface StoreFilterState {
  q: string;
  category: AppCategory | '';
  /** '' = all, 'own' = architectures of the own servers, or one architecture. */
  arch: AppArch | 'own' | '';
  maxRamMb: number | null;
  installed: boolean;
  noExceptions: boolean;
  source: AppTemplateSource | '';
  sort: AppSort;
}

export const EMPTY_FILTER: StoreFilterState = {
  q: '',
  category: '',
  arch: '',
  maxRamMb: null,
  installed: false,
  noExceptions: false,
  source: '',
  sort: 'popular',
};

export const SORT_LABELS: Readonly<Record<AppSort, string>> = trRecord(appsLibDict, {
  popular: 'sortPopular',
  new: 'sortNew',
  name: 'sortName',
  ram: 'sortRam',
});
export const SORT_OPTIONS = APP_SORTS.map((s) => ({
  value: s,
  get label() {
    return SORT_LABELS[s];
  },
}));

export const RAM_OPTIONS: readonly { value: string; label: string }[] = (
  [
    ['', 'ramAny'],
    ['256', 'ram256'],
    ['512', 'ram512'],
    ['1024', 'ram1024'],
    ['2048', 'ram2048'],
  ] as const
).map(([value, key]) => ({
  value,
  get label() {
    return tr(appsLibDict)(key);
  },
}));

export const SOURCE_LABELS: Readonly<Record<AppTemplateSource, string>> = trRecord(appsLibDict, {
  builtin: 'srcBuiltin',
  custom: 'srcCustom',
  catalog: 'srcCatalog',
});

/** Architectures of the own servers (known ones only). */
export function ownArchs(servers: readonly Pick<ServerSummary, 'arch'>[]): AppArch[] {
  const out = new Set<AppArch>();
  for (const s of servers) {
    const a = dockerArch(s.arch);
    if (a === 'amd64' || a === 'arm64') out.add(a);
  }
  return [...out].sort();
}

/** The filter is the default (show the grouped catalog). */
export function isDefaultFilter(f: StoreFilterState): boolean {
  return JSON.stringify(f) === JSON.stringify(EMPTY_FILTER);
}

export function applyStoreFilter(
  list: readonly AppTemplateSummary[],
  f: StoreFilterState,
  own: readonly AppArch[],
): AppTemplateSummary[] {
  return filterTemplates(list, {
    q: f.q,
    sort: f.sort,
    ...(f.category ? { category: f.category } : {}),
    ...(f.arch === 'own' ? (own.length ? { archAny: own } : {}) : f.arch ? { arch: f.arch } : {}),
    ...(f.maxRamMb !== null ? { maxRamMb: f.maxRamMb } : {}),
    ...(f.installed ? { installed: true } : {}),
    ...(f.noExceptions ? { noExceptions: true } : {}),
    ...(f.source ? { source: f.source } : {}),
  });
}

/** Two letters for the logo square ("Home Assistant" -> "HA", "n8n" -> "N8"). */
export function monogram(name: string): string {
  const words = name.split(/[\s-]+/).filter((w) => /[A-Za-z0-9]/.test(w));
  const letters =
    words.length >= 2
      ? `${words[0]?.[0] ?? ''}${words[1]?.[0] ?? ''}`
      : (words[0] ?? '?').replace(/[^A-Za-z0-9]/g, '').slice(0, 2);
  return letters.toUpperCase() || '?';
}

/** "30.11.2026, 03:00 · 7,8 MB". */
export function backupLabel(b: AppBackupsResponse['backups'][number]): string {
  return `${formatDateTime(new Date(b.createdAt))} · ${formatBytes(b.sizeBytes)}`;
}

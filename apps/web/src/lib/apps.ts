import {
  APP_CATEGORIES,
  APP_COMPOSE_MAX_BYTES,
  APP_SECRET_MAX_LENGTH,
  PEM_KEY_BEGIN,
  PEM_KEY_END,
  appIdSchema,
  appPreviewResponseSchema,
  appSecretsResponseSchema,
  appTemplateDetailSchema,
  appTemplateMetaSchema,
  appTemplatesResponseSchema,
  appsResponseSchema,
  appImportConfigResponseSchema,
  installedAppSchema,
  type AppBind,
  type AppCategory,
  type AppInstallRequest,
  type AppParam,
  type AppParamsUpdateRequest,
  type AppPreviewResponse,
  type AppStatus,
  type AppTemplateCustomRequest,
  type AppTemplateDetail,
  type AppTemplateMeta,
  type AppTemplateSummary,
  type AppImportConfigResponse,
  type InstalledApp,
  type ServerSummary,
} from '@hz/shared';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Status } from '@hz/ui';
import { api, isApiError } from './api.js';
import { formatBytes, plural } from './format.js';
import { dockerArch } from './gameFeatures.js';
import { tr } from '../i18n/dict.js';
import { getLang } from '../i18n/lang.js';
import { trRecord } from '../i18n/record.js';
import { appsLibDict } from '../pages/apps/i18n.js';

const t = tr(appsLibDict);
const loc = (): string => (getLang() === 'de' ? 'de' : 'en');

/** M21 "App-Store und Stack-Vorlagen" (packages/shared/src/api/apps.ts). */

/** Category names in the current language (the shared table is German). */
export const APP_CATEGORY_LABELS: Readonly<Record<AppCategory, string>> = trRecord(appsLibDict, {
  medien: 'cMedien',
  dateien: 'cDateien',
  sicherheit: 'cSicherheit',
  entwicklung: 'cEntwicklung',
  smarthome: 'cSmarthome',
  netzwerk: 'cNetzwerk',
  werkzeuge: 'cWerkzeuge',
  finanzen: 'cFinanzen',
  automatik: 'cAutomatik',
  produktivitaet: 'cProduktivitaet',
  kommunikation: 'cKommunikation',
  ueberwachung: 'cUeberwachung',
  wissen: 'cWissen',
  ki: 'cKi',
});

export { APP_CATEGORIES };
export type { AppTemplateDetail, AppTemplateSummary, InstalledApp };

export const appTemplatesKey = ['apps', 'templates'] as const;
export const appTemplateKey = (id: string) => ['apps', 'templates', id] as const;
export const appsKey = ['apps', 'installed'] as const;

const enc = encodeURIComponent;
const noBody = { parse: (d: unknown): unknown => d };
type Out<S> = S extends { parse(data: unknown): infer T } ? T : never;
export type AppSecrets = Out<typeof appSecretsResponseSchema>;
export type AppAction = 'start' | 'stop' | 'restart' | 'update';

export async function fetchAppTemplates(signal?: AbortSignal): Promise<AppTemplateSummary[]> {
  const res = await api('/api/apps/templates', { schema: appTemplatesResponseSchema, signal });
  return res.templates;
}

export function fetchAppTemplate(id: string, signal?: AbortSignal): Promise<AppTemplateDetail> {
  return api(`/api/apps/templates/${enc(id)}`, { schema: appTemplateDetailSchema, signal });
}

export function createAppTemplate(body: AppTemplateCustomRequest): Promise<AppTemplateDetail> {
  return api('/api/apps/templates', { method: 'POST', body, schema: appTemplateDetailSchema });
}

export function updateAppTemplate(
  id: string,
  body: AppTemplateCustomRequest,
): Promise<AppTemplateDetail> {
  return api(`/api/apps/templates/${enc(id)}`, {
    method: 'PUT',
    body,
    schema: appTemplateDetailSchema,
  });
}

export async function deleteAppTemplate(id: string): Promise<void> {
  await api(`/api/apps/templates/${enc(id)}`, { method: 'DELETE', schema: noBody });
}

export function previewApp(body: AppInstallRequest): Promise<AppPreviewResponse> {
  return api(`/api/apps/templates/${enc(body.templateId)}/preview`, {
    method: 'POST',
    body,
    schema: appPreviewResponseSchema,
  });
}

export async function fetchApps(signal?: AbortSignal): Promise<InstalledApp[]> {
  const res = await api('/api/apps', { schema: appsResponseSchema, signal });
  return res.apps;
}

/** 202: the app is `installing`. */
export function installApp(body: AppInstallRequest): Promise<InstalledApp> {
  return api('/api/apps', { method: 'POST', body, schema: installedAppSchema });
}

/** Update of an app whose template has exceptions needs `acceptExceptions` (and step-up, api() asks). */
export function appAction(
  id: string,
  action: AppAction,
  acceptExceptions = false,
): Promise<InstalledApp> {
  return api(`/api/apps/${enc(id)}/${action}`, {
    method: 'POST',
    body: action === 'update' ? { acceptExceptions } : {},
    schema: installedAppSchema,
  });
}

/**
 * Step-up. Changes values of an installed app (empty password = keep the stored one);
 * 202, the app goes to `updating` (compose.write, pull, up).
 */
export function updateAppParams(id: string, body: AppParamsUpdateRequest): Promise<InstalledApp> {
  return api(`/api/apps/${enc(id)}/params`, {
    method: 'PUT',
    body,
    schema: installedAppSchema,
  });
}

/** M43, step-up: share one loopback port of the app as HTTPS on the tailnet, or stop it. */
export function setAppHttps(id: string, key: string, enable: boolean): Promise<InstalledApp> {
  return api(`/api/apps/${enc(id)}/https`, {
    method: 'POST',
    body: { key, enable },
    schema: installedAppSchema,
  });
}

/** Step-up: one import configuration (JSON text) into the app's data/import. */
export function uploadImportConfig(
  id: string,
  name: string,
  content: string,
): Promise<AppImportConfigResponse> {
  return api(`/api/apps/${enc(id)}/import-configs`, {
    method: 'POST',
    body: { name, content },
    schema: appImportConfigResponseSchema,
  });
}

/** Step-up. */
export function fetchAppSecrets(id: string): Promise<AppSecrets> {
  return api(`/api/apps/${enc(id)}/secrets`, { schema: appSecretsResponseSchema });
}

/** Step-up and the appId typed again. */
export async function removeApp(
  id: string,
  confirmName: string,
  deleteData: boolean,
): Promise<void> {
  await api(`/api/apps/${enc(id)}`, {
    method: 'DELETE',
    body: { confirmName, deleteData },
    schema: noBody,
  });
}

// ---------------------------------------------------------------------------
// Errors

/**
 * Text for app errors. An unsafe template is 400 invalid_input with the problems in
 * `message` (errorText shows it); the full list comes from the preview route.
 */
export function appErrorText(err: unknown, fallback: (e: unknown) => string): string {
  if (isApiError(err, 'exists')) return t('errExists');
  if (isApiError(err, 'in_use')) return t('errInUse');
  if (isApiError(err, 'confirm_mismatch')) return t('errConfirm');
  if (isApiError(err, 'forbidden')) return t('errForbidden');
  return fallback(err);
}

// ---------------------------------------------------------------------------
// Texts (pure, unit tested)

export const APP_STATUS: Record<AppStatus, Status> = {
  installing: 'busy',
  running: 'ok',
  stopped: 'off',
  updating: 'busy',
  error: 'crit',
  removing: 'busy',
};

export const APP_STATUS_TEXT: Readonly<Record<AppStatus, string>> = trRecord(appsLibDict, {
  installing: 'stInstalling',
  running: 'stRunning',
  stopped: 'stStopped',
  updating: 'stUpdating',
  error: 'stError',
  removing: 'stRemoving',
});

/** Running but a container is unhealthy or not running: warn. */
export function appStatus(a: Pick<InstalledApp, 'status' | 'containers'>): Status {
  const base = APP_STATUS[a.status];
  if (a.status !== 'running') return base;
  const bad = a.containers.some((c) => c.state !== 'running' || c.health === 'unhealthy');
  return bad ? 'warn' : 'ok';
}

export function appStatusText(a: Pick<InstalledApp, 'status' | 'containers'>): string {
  if (a.status === 'running' && appStatus(a) === 'warn') {
    const bad = a.containers.filter((c) => c.state !== 'running' || c.health === 'unhealthy');
    return t('runningProblem', {
      n: plural(bad.length, t('containerOne'), t('containerMany')),
    });
  }
  return APP_STATUS_TEXT[a.status];
}

export const BIND_OPTIONS: readonly { value: AppBind; label: string }[] = (
  [
    ['tailnet', 'bindTailnet'],
    ['localhost', 'bindLocalhost'],
    ['all', 'bindAll'],
  ] as const
).map(([value, key]) => ({
  value,
  get label() {
    return t(key);
  },
}));

export const BIND_SHORT: Record<AppBind, string> = {
  tailnet: 'Tailnet',
  localhost: '127.0.0.1',
  all: '0.0.0.0',
};

/** "8096/tcp Web, 7359/udp Suche". */
export function portsText(ports: InstalledApp['ports']): string {
  if (ports.length === 0) return t('noPorts');
  return ports.map((p) => `${p.port}/${p.protocol}${p.label ? ` ${p.label}` : ''}`).join(', ');
}

/** "amd64, arm64 · ab 512 MB RAM". */
export function templateMeta(m: Pick<AppTemplateSummary, 'arch' | 'minRamMb' | 'version'>): string {
  return `${m.version ? `${m.version} · ` : ''}${t('templateMeta', {
    arch: m.arch.join(', '),
    ram: formatBytes(m.minRamMb * 1024 * 1024),
  })}`;
}

/** Search over name, id, description and category; grouped in the fixed category order. */
export function groupTemplates(
  list: readonly AppTemplateSummary[],
  query: string,
): { category: AppCategory; label: string; templates: AppTemplateSummary[] }[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = list.filter((x) => {
    const hay =
      `${x.name} ${x.id} ${x.description} ${APP_CATEGORY_LABELS[x.category]}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  return APP_CATEGORIES.map((category) => ({
    category,
    label: APP_CATEGORY_LABELS[category],
    templates: hits
      .filter((x) => x.category === category)
      .sort((a, b) => a.name.localeCompare(b.name, loc())),
  })).filter((g) => g.templates.length > 0);
}

/** Statussatz of the apps page. */
export function appsSentence(apps: readonly InstalledApp[] | undefined): {
  em: string | null;
  rest: string;
} {
  if (!apps) return { em: null, rest: t('sentenceNone') };
  if (apps.length === 0) return { em: null, rest: t('noneInstalled') };
  const bad = apps.filter((a) => appStatus(a) === 'crit' || appStatus(a) === 'warn');
  const running = apps.filter((a) => a.status === 'running').length;
  const rest = t('runningOf', { running, n: plural(apps.length, t('appOne'), t('appMany')) });
  const one = bad.length === 1 ? bad[0] : undefined;
  if (one)
    return {
      em: t('appOn', { name: one.name, server: one.serverName, status: appStatusText(one) }),
      rest: ` · ${rest}`,
    };
  if (bad.length)
    return { em: plural(bad.length, t('problemOne'), t('problemMany')), rest: ` · ${rest}` };
  return { em: null, rest: `${rest}.` };
}

/** Problems first, then by name. */
export function sortApps(apps: readonly InstalledApp[]): InstalledApp[] {
  const rank = (a: InstalledApp): number => {
    const s = appStatus(a);
    return s === 'crit' ? 0 : s === 'warn' ? 1 : s === 'busy' ? 2 : 3;
  };
  return [...apps].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, loc()));
}

/** Server option for a template: wrong architecture or offline cannot be chosen. */
export function serverChoice(
  s: Pick<ServerSummary, 'id' | 'name' | 'arch' | 'connected'>,
  tpl: Pick<AppTemplateMeta, 'arch'>,
): { value: string; label: string; disabled: boolean } {
  const arch = dockerArch(s.arch);
  if (arch && !tpl.arch.includes(arch)) {
    return { value: s.id, label: t('notOnArch', { name: s.name, arch }), disabled: true };
  }
  if (!s.connected) return { value: s.id, label: t('offline', { name: s.name }), disabled: true };
  return { value: s.id, label: arch ? `${s.name} · ${arch}` : s.name, disabled: false };
}

/** "jellyfin", or "jellyfin-2" when that folder is taken on the server. */
export function suggestAppId(
  templateId: string,
  serverId: string,
  apps: readonly Pick<InstalledApp, 'appId' | 'serverId'>[],
): string {
  const taken = new Set(apps.filter((a) => a.serverId === serverId).map((a) => a.appId));
  const base = templateId.slice(0, 29);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const id = `${base}-${i}`;
    if (!taken.has(id)) return id;
  }
  return base;
}

// ---------------------------------------------------------------------------
// Install form

export type ParamValue = string | boolean;

export interface InstallDraft {
  serverId: string;
  appId: string;
  name: string;
  bind: AppBind;
  params: Record<string, ParamValue>;
}

export type InstallErrors = Partial<Record<'serverId' | 'appId' | 'name', string>> & {
  params?: Record<string, string>;
};

/** Defaults of the template as form values. Passwords start empty (generated). */
export function paramDefaults(params: readonly AppParam[]): Record<string, ParamValue> {
  const out: Record<string, ParamValue> = {};
  for (const p of params) {
    switch (p.type) {
      case 'bool':
        out[p.key] = p.default;
        break;
      case 'password':
        out[p.key] = '';
        break;
      case 'string':
        out[p.key] = p.default ?? '';
        break;
      default:
        out[p.key] = String(p.default);
    }
  }
  return out;
}

const BAD_CHARS = /[\r\n\0$]/;
/** Pasted PEM keys: line breaks and spaces are fine, $ and NUL never. */
const BAD_MULTILINE = /[\0$]/;

type PasswordParam = Extract<AppParam, { type: 'password' }>;

/** Never generated for pasted keys (multiline), otherwise as the template says. */
export function passwordGenerated(p: PasswordParam): boolean {
  return p.generate && !p.multiline;
}

/** Hint under a password field, from length, optional and generate. */
export function passwordHint(p: PasswordParam, keep = false): string {
  const len = p.length ? t('exactly', { n: p.length }) : t('atLeast', { n: p.minLength });
  if (keep) return t('keepEmpty', { len });
  if (passwordGenerated(p)) return `${t('generated')}${p.length ? ` ${len}` : ''}`;
  if (p.optional) return t('optional', { rest: p.multiline ? t('laterFill') : len });
  return p.multiline ? t('pastePem') : len;
}

/** Rough shape of a pasted PKCS#8 key (the core checks it exactly). */
const PEM_SHAPE = new RegExp(`^\\s*${PEM_KEY_BEGIN}[\\sA-Za-z0-9+/=]+${PEM_KEY_END}\\s*$`);

function checkPassword(
  p: PasswordParam,
  v: string,
  keepEmpty: boolean,
): { error: string | null; value?: string } {
  if ((p.multiline ? BAD_MULTILINE : BAD_CHARS).test(v))
    return { error: p.multiline ? t('noDollar') : t('noDollarNewline') };
  if (!v) {
    if (keepEmpty || passwordGenerated(p)) return { error: null };
    if (p.optional) return { error: null, value: '' };
    return {
      error: p.multiline ? t('required') : t('atLeast', { n: p.length ?? p.minLength }),
    };
  }
  const max = p.maxLength ?? 200;
  if (p.multiline && !PEM_SHAPE.test(v)) return { error: t('pemNeeded') };
  if (p.charset === 'base64url' && !/^[A-Za-z0-9_-]*$/.test(v)) return { error: t('base64url') };
  if (p.length !== undefined && v.length !== p.length)
    return { error: t('exactly', { n: p.length }) };
  if (!p.multiline && v.length < p.minLength) return { error: t('atLeast', { n: p.minLength }) };
  if (v.length > Math.min(max, APP_SECRET_MAX_LENGTH)) return { error: t('atMost', { n: max }) };
  return { error: null, value: v };
}

function anchored(pattern: string): RegExp | null {
  try {
    return new RegExp(`^(?:${pattern})$`, 'u');
  } catch {
    return null;
  }
}

/** Checks one value; returns the German error or null and the value to send (undefined = omit). */
export function checkParam(
  p: AppParam,
  raw: ParamValue | undefined,
  opts: { keepEmptyPassword?: boolean } = {},
): { error: string | null; value?: string | number | boolean } {
  if (p.type === 'bool') return { error: null, value: raw === true };
  const v = typeof raw === 'string' ? raw : '';
  if (p.type === 'password') return checkPassword(p, v, opts.keepEmptyPassword === true);
  if (BAD_CHARS.test(v)) return { error: t('noDollarNewline') };
  switch (p.type) {
    case 'string': {
      if (!v) return p.required ? { error: t('required') } : { error: null };
      if (v.length > 200) return { error: t('atMost', { n: 200 }) };
      if (p.pattern) {
        const re = anchored(p.pattern);
        if (re && !re.test(v)) return { error: t('format') };
      }
      return { error: null, value: v };
    }
    case 'port': {
      const n = Number(v.trim());
      if (!Number.isInteger(n) || n < 1024 || n > 65535) return { error: t('portRange') };
      return { error: null, value: n };
    }
    case 'number': {
      const n = Number(v.trim());
      if (!v.trim() || !Number.isInteger(n) || n < p.min || n > p.max) {
        return { error: t('range', { min: p.min, max: p.max }) };
      }
      return { error: null, value: n };
    }
    case 'select':
      if (!p.options.some((o) => o.value === v)) return { error: t('pick') };
      return { error: null, value: v };
  }
}

export function draftToInstall(
  d: InstallDraft,
  tpl: Pick<AppTemplateDetail, 'meta'>,
): { ok: true; body: AppInstallRequest } | { ok: false; errors: InstallErrors } {
  const errors: InstallErrors = {};
  if (!d.serverId) errors.serverId = t('pickServer');
  if (!appIdSchema.safeParse(d.appId).success) {
    errors.appId = t('appIdRule');
  }
  const name = d.name.trim();
  if (!name || name.length > 60) errors.name = t('nameRule');
  const params: Record<string, string | number | boolean> = {};
  const paramErrors: Record<string, string> = {};
  for (const p of tpl.meta.params) {
    const r = checkParam(p, d.params[p.key]);
    if (r.error) paramErrors[p.key] = r.error;
    else if (r.value !== undefined) params[p.key] = r.value;
  }
  if (Object.keys(paramErrors).length) errors.params = paramErrors;
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    body: {
      templateId: tpl.meta.id,
      serverId: d.serverId,
      appId: d.appId,
      name,
      bind: d.bind,
      params,
    },
  };
}

// ---------------------------------------------------------------------------
// Change values of an installed app ("Werte ändern")

/** Ports stay as installed (they are in the allowed ports of the server). */
export function editableParams(params: readonly AppParam[]): AppParam[] {
  // Generated passwords cannot change after the install (the app keeps its copy).
  return params.filter(
    (p) => p.type !== 'port' && !(p.type === 'password' && passwordGenerated(p)),
  );
}

/** Current values as form values; passwords start empty ("unverändert"). */
export function paramsToForm(
  params: readonly AppParam[],
  current: InstalledApp['params'],
): Record<string, ParamValue> {
  const out = paramDefaults(params);
  for (const p of params) {
    const v = current[p.key];
    if (p.type === 'password' || v === undefined) continue;
    out[p.key] = p.type === 'bool' ? v === true : String(v);
  }
  return out;
}

/**
 * Form -> PUT /api/apps/:id/params body: only changed non-port values, passwords only
 * when typed. `{ ok: true, body: null }` = nothing changed.
 */
export function buildParamsUpdate(
  params: readonly AppParam[],
  current: InstalledApp['params'],
  form: Record<string, ParamValue>,
):
  | { ok: true; body: AppParamsUpdateRequest | null }
  | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const out: Record<string, string | number | boolean> = {};
  for (const p of editableParams(params)) {
    const r = checkParam(p, form[p.key], { keepEmptyPassword: true });
    if (r.error) {
      errors[p.key] = r.error;
      continue;
    }
    if (r.value === undefined) {
      // An optional text that was set and is now empty: clear it.
      if (p.type === 'string' && current[p.key] !== undefined && current[p.key] !== '')
        out[p.key] = '';
      continue;
    }
    if (p.type !== 'password' && current[p.key] === r.value) continue;
    out[p.key] = r.value;
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, body: Object.keys(out).length ? { params: out } : null };
}

// ---------------------------------------------------------------------------
// Own templates (editor)

export interface TemplateDraft {
  id: string;
  name: string;
  description: string;
  category: AppCategory;
  version: string;
  website: string;
  amd64: boolean;
  arm64: boolean;
  minRamMb: string;
  /** One hint per line. */
  hints: string;
  /** JSON array of parameters. */
  params: string;
  compose: string;
}

export const EXAMPLE_PARAMS = `[
  { "type": "port", "key": "WEB_PORT", "label": "Web-Port", "default": 8080, "web": true }
]`;

export const EXAMPLE_COMPOSE = `services:
  web:
    image: nginx:1.27.3
    container_name: \${APP_ID}
    restart: unless-stopped
    ports:
      - "\${BIND}:\${WEB_PORT}:80"
    volumes:
      - ./data/html:/usr/share/nginx/html:ro
`;

export function emptyTemplateDraft(): TemplateDraft {
  return {
    id: '',
    name: '',
    description: '',
    category: 'werkzeuge',
    version: '',
    website: '',
    amd64: true,
    arm64: true,
    minRamMb: '128',
    hints: '',
    params: EXAMPLE_PARAMS,
    compose: EXAMPLE_COMPOSE,
  };
}

export function templateToDraft(tpl: AppTemplateDetail): TemplateDraft {
  const m = tpl.meta;
  return {
    id: m.id,
    name: m.name,
    description: m.description,
    category: m.category,
    version: m.version,
    website: m.website ?? '',
    amd64: m.arch.includes('amd64'),
    arm64: m.arch.includes('arm64'),
    minRamMb: String(m.minRamMb),
    hints: m.hints.join('\n'),
    params: JSON.stringify(m.params, null, 2),
    compose: tpl.compose,
  };
}

export type TemplateField = keyof Omit<TemplateDraft, 'amd64' | 'arm64'> | 'arch';
export type TemplateErrors = Partial<Record<TemplateField, string>>;

const FIELD_TEXT: Readonly<Partial<Record<TemplateField, string>>> = trRecord(appsLibDict, {
  id: 'fId',
  name: 'fName',
  description: 'fDescription',
  version: 'fVersion',
  website: 'fWebsite',
  arch: 'fArch',
  minRamMb: 'fRam',
  hints: 'fHints',
  params: 'fParams',
});

const PARAM_TYPES_TEXT = 'string, password, port, number, select oder bool';

function paramIssue(path: readonly PropertyKey[], message: string, list: unknown): string {
  const i = typeof path[1] === 'number' ? path[1] : undefined;
  if (i === undefined) {
    if (message.includes('duplicate')) return t('pDuplicate');
    if (message.includes('web port')) return t('pWebPort');
    return t('pList');
  }
  const item = Array.isArray(list) ? (list[i] as { key?: unknown } | undefined) : undefined;
  const key = typeof item?.key === 'string' ? ` (${item.key})` : '';
  const field = typeof path[2] === 'string' ? path[2] : undefined;
  const what =
    field === 'key'
      ? t('pKey')
      : field === 'type' || field === undefined
        ? t('pType', { types: PARAM_TYPES_TEXT })
        : t('pField', { field });
  return t('pIssue', { n: i + 1, key, what });
}

/** Validates the editor like the core does for the meta part; compose is checked by the core. */
export function draftToTemplate(
  d: TemplateDraft,
): { ok: true; body: AppTemplateCustomRequest } | { ok: false; errors: TemplateErrors } {
  const errors: TemplateErrors = {};
  let params: unknown;
  try {
    params = JSON.parse(d.params || '[]');
  } catch {
    errors.params = t('noJson');
  }
  const ram = Number(d.minRamMb.trim());
  const hints = d.hints
    .split('\n')
    .map((h) => h.trim())
    .filter(Boolean);
  const arch = [...(d.amd64 ? ['amd64' as const] : []), ...(d.arm64 ? ['arm64' as const] : [])];
  const meta = {
    id: d.id.trim(),
    name: d.name.trim(),
    description: d.description.trim(),
    category: d.category,
    version: d.version.trim(),
    ...(d.website.trim() ? { website: d.website.trim() } : {}),
    arch,
    minRamMb: Number.isInteger(ram) ? ram : -1,
    params: Array.isArray(params) ? params : [],
    hints,
  };
  const res = appTemplateMetaSchema.safeParse(meta);
  if (!res.success) {
    for (const issue of res.error.issues) {
      const top = issue.path[0];
      const field: TemplateField | undefined =
        top === undefined
          ? 'params'
          : typeof top === 'string' && top in FIELD_TEXT
            ? (top as TemplateField)
            : undefined;
      if (!field || errors[field]) continue;
      errors[field] =
        field === 'params'
          ? paramIssue(issue.path, issue.message, params)
          : (FIELD_TEXT[field] ?? t('checkInput'));
    }
  }
  if (!errors.params && params !== undefined && !Array.isArray(params)) {
    errors.params = t('jsonList');
  }
  const bytes = new TextEncoder().encode(d.compose).length;
  if (!d.compose.trim()) errors.compose = t('composeMissing');
  else if (bytes > APP_COMPOSE_MAX_BYTES) errors.compose = t('composeMax');
  if (Object.keys(errors).length || !res.success) {
    return {
      ok: false,
      errors: Object.keys(errors).length ? errors : { params: t('checkInput') },
    };
  }
  return { ok: true, body: { meta: res.data, compose: d.compose } };
}

/** Installed apps; polled faster while one installs, updates or is removed. */
export function useApps(enabled = true): UseQueryResult<InstalledApp[]> {
  return useQuery({
    queryKey: appsKey,
    queryFn: ({ signal }) => fetchApps(signal),
    enabled,
    refetchInterval: (q) =>
      q.state.data?.some((a) => APP_STATUS[a.status] === 'busy') ? 3_000 : 30_000,
  });
}

export function useAppTemplates(enabled = true): UseQueryResult<AppTemplateSummary[]> {
  return useQuery({
    queryKey: appTemplatesKey,
    queryFn: ({ signal }) => fetchAppTemplates(signal),
    enabled,
    staleTime: 60_000,
  });
}

// ---- install wizard (2026-11-30): fill in what the Zentrale can know itself ----------

/**
 * The server the wizard picks: connected, right architecture, lowest RAM use in
 * percent (unknown counts as half full). The check step still verifies the RAM
 * reserve. '' when none fits.
 */
export function bestServer(
  servers: readonly Pick<ServerSummary, 'id' | 'name' | 'arch' | 'connected' | 'ramPct'>[],
  tpl: Pick<AppTemplateMeta, 'arch'>,
): string {
  const fit = servers.filter((s) => !serverChoice(s, tpl).disabled);
  fit.sort((a, b) => (a.ramPct ?? 50) - (b.ramPct ?? 50));
  return fit[0]?.id ?? '';
}

/** Keys of address parameters the wizard fills with the app's own address. */
const SELF_URL_KEYS = new Set([
  'APP_URL',
  'BASE_URL',
  'SITE_URL',
  'SITE_ROOT',
  'PUBLIC_URL',
  'DOMAIN',
  'FIREFLY_URL',
  'WOODPECKER_HOST',
]);

/** Address of the app as the browser will see it, null while unknown (no IPv4). */
export function selfUrl(
  params: readonly AppParam[],
  values: Readonly<Record<string, ParamValue>>,
  tailscaleIp: string | null,
): string | null {
  if (!tailscaleIp || !/^\d{1,3}(\.\d{1,3}){3}$/.test(tailscaleIp)) return null;
  const web = params.find((p) => p.type === 'port' && p.web);
  const port = web ? String(values[web.key] ?? '') : '';
  return /^\d{1,5}$/.test(port) ? `http://${tailscaleIp}:${port}` : `http://${tailscaleIp}`;
}

/**
 * Values the wizard fills in itself: the app's own address (only where the template
 * allows http://) and Nextcloud's trusted domains. Keyed by parameter.
 */
export function autoValues(
  params: readonly AppParam[],
  values: Readonly<Record<string, ParamValue>>,
  tailscaleIp: string | null,
): Record<string, string> {
  const out: Record<string, string> = {};
  const url = selfUrl(params, values, tailscaleIp);
  if (!url || !tailscaleIp) return out;
  for (const p of params) {
    if (p.type !== 'string') continue;
    if (SELF_URL_KEYS.has(p.key) && (p.pattern ?? '').includes('https?://')) out[p.key] = url;
    if (p.key === 'TRUSTED_DOMAINS') out[p.key] = `localhost ${tailscaleIp}`;
  }
  return out;
}

/**
 * Applies `autoValues` after a change: a value the user left empty or untouched
 * (still the old automatic one, or the template default) follows the new one.
 */
export function refreshAuto(
  params: readonly AppParam[],
  before: Readonly<Record<string, ParamValue>>,
  after: Record<string, ParamValue>,
  ipBefore: string | null,
  ipAfter: string | null,
): Record<string, ParamValue> {
  const old = autoValues(params, before, ipBefore);
  const next = autoValues(params, after, ipAfter);
  const out = { ...after };
  for (const p of params) {
    const v = next[p.key];
    const cur = out[p.key];
    const dflt = p.type === 'string' ? (p.default ?? '') : '';
    if (v === undefined) {
      // No address known any more (server without IPv4): drop the stale automatic one.
      if (old[p.key] !== undefined && cur === old[p.key]) out[p.key] = dflt;
      continue;
    }
    if (cur === '' || cur === old[p.key] || cur === dflt) out[p.key] = v;
  }
  return out;
}

/**
 * Parameters the user has to answer in the wizard's short form: required text
 * without a value and passwords the Zentrale cannot make up (pasted keys, tokens).
 * Everything else sits under "Erweitert".
 */
export function needsAnswer(p: AppParam, value: ParamValue | undefined): boolean {
  switch (p.type) {
    case 'string':
      return p.required && (typeof value !== 'string' || value.trim() === '');
    case 'password':
      return !passwordGenerated(p) && !p.optional;
    default:
      return false;
  }
}

/** Port values from the preview's free ports, as form values. */
export function withFreePorts(
  values: Readonly<Record<string, ParamValue>>,
  free: Readonly<Record<string, number>> | undefined,
): Record<string, ParamValue> {
  const out = { ...values };
  for (const [k, port] of Object.entries(free ?? {})) {
    if (Object.hasOwn(out, k)) out[k] = String(port);
  }
  return out;
}

/** "Port 8222 war belegt, nimmt jetzt 8223." per moved port. */
export function movedPortsText(
  params: readonly AppParam[],
  before: Readonly<Record<string, ParamValue>>,
  free: Readonly<Record<string, number>> | undefined,
): string[] {
  return Object.entries(free ?? {}).flatMap(([k, port]) => {
    const p = params.find((x) => x.key === k);
    if (!p) return [];
    return [t('portMoved', { label: p.label, before: String(before[k]), port })];
  });
}

/** True when every problem of a preview is a taken port (the wizard fixes those). */
export function onlyPortProblems(problems: readonly string[]): boolean {
  return problems.length > 0 && problems.every((p) => /^Port \d+\/(tcp|udp) ist/.test(p));
}

/** A check problem of the core in plain words, with what to do about it. */
export function plainProblem(p: string): string {
  // The problem texts come from the core (German); only the hint is translated.
  if (p === 'Agent offline') return t('probOffline');
  if (p === 'Tailscale-IP unbekannt') return t('probNoIp');
  if (p.startsWith('Zu wenig RAM')) return t('probRam', { p });
  if (p.startsWith('Läuft nicht auf')) return t('probArch', { p });
  if (/^Port \d+\/(tcp|udp) ist/.test(p)) return t('probPort', { p });
  return p;
}

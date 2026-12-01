import {
  PROJECT_KIND_LABELS,
  projectDetectResponseSchema,
  projectLogResponseSchema,
  projectRuntimeLogResponseSchema,
  projectSchema,
  projectsResponseSchema,
  type Project,
  type ProjectConfigInput,
  type ProjectCreateRequest,
  type ProjectDetectRequest,
  type ProjectDetectResponse,
  type ProjectDomainStatus,
  type ProjectEnvRequest,
  type ProjectLogResponse,
  type ProjectRevision,
  type ProjectStatus,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api, isApiError } from './api.js';
import { formatBytes, plural } from './format.js';
import { tr } from '../i18n/dict.js';
import { projectsDict } from '../pages/projects/i18n.js';

const t = tr(projectsDict);

/** M28 Projekte hosten (packages/shared/src/api/projects.ts). */

export { PROJECT_KIND_LABELS };
export type { Project, ProjectDetectResponse, ProjectLogResponse };

export const projectsKey = ['projects'] as const;
export const projectKey = (id: string) => ['projects', id] as const;
export const projectLogKey = (id: string) => ['projects', id, 'log'] as const;

const enc = encodeURIComponent;
const noBody = { parse: (d: unknown): unknown => d };

export async function fetchProjects(signal?: AbortSignal): Promise<Project[]> {
  return (await api('/api/projects', { schema: projectsResponseSchema, signal })).projects;
}

export function fetchProject(id: string, signal?: AbortSignal): Promise<Project> {
  return api(`/api/projects/${enc(id)}`, { schema: projectSchema, signal });
}

export function detectProject(body: ProjectDetectRequest): Promise<ProjectDetectResponse> {
  return api('/api/projects/detect', {
    method: 'POST',
    body,
    schema: projectDetectResponseSchema,
  });
}

/** 202; a public domain asks for the step-up code. */
export function createProject(body: ProjectCreateRequest): Promise<Project> {
  return api('/api/projects', { method: 'POST', body, schema: projectSchema });
}

export function updateProjectConfig(id: string, config: ProjectConfigInput): Promise<Project> {
  return api(`/api/projects/${enc(id)}/config`, {
    method: 'PUT',
    body: { config },
    schema: projectSchema,
  });
}

/** Step-up. Secrets: new value, null = remove, missing = keep. */
export function updateProjectEnv(id: string, body: ProjectEnvRequest): Promise<Project> {
  return api(`/api/projects/${enc(id)}/env`, { method: 'PUT', body, schema: projectSchema });
}

export function deployProject(id: string, sha?: string): Promise<Project> {
  return api(`/api/projects/${enc(id)}/deploy`, {
    method: 'POST',
    body: sha ? { sha } : {},
    schema: projectSchema,
  });
}

export function rollbackProject(id: string, sha: string): Promise<Project> {
  return api(`/api/projects/${enc(id)}/rollback`, {
    method: 'POST',
    body: { sha },
    schema: projectSchema,
  });
}

export type ProjectAction = 'start' | 'stop' | 'restart';
export function projectAction(id: string, action: ProjectAction): Promise<Project> {
  return api(`/api/projects/${enc(id)}/${action}`, {
    method: 'POST',
    body: {},
    schema: projectSchema,
  });
}

export function fetchProjectLog(id: string, signal?: AbortSignal): Promise<ProjectLogResponse> {
  return api(`/api/projects/${enc(id)}/log`, { schema: projectLogResponseSchema, signal });
}

export async function fetchRuntimeLog(id: string): Promise<string> {
  return (
    await api(`/api/projects/${enc(id)}/runtime-log`, {
      schema: projectRuntimeLogResponseSchema,
    })
  ).text;
}

/** Step-up and the name typed again. */
export async function removeProject(id: string, confirmName: string): Promise<void> {
  await api(`/api/projects/${enc(id)}`, {
    method: 'DELETE',
    body: { confirmName },
    schema: noBody,
  });
}

export function projectErrorText(err: unknown, fallback: (e: unknown) => string): string {
  if (isApiError(err, 'exists')) return t('thisProjectNameAlready');
  if (isApiError(err, 'busy')) return t('aDeployIsAlready');
  if (isApiError(err, 'confirm_mismatch')) return t('theNameDoesNot');
  return fallback(err);
}

// ---------------------------------------------------------------------------
// Texts (pure, unit tested)

export const PROJECT_STATUS: Record<ProjectStatus, Status> = {
  new: 'off',
  deploying: 'busy',
  running: 'ok',
  stopped: 'off',
  failed: 'crit',
  removing: 'busy',
};

export const PROJECT_STATUS_TEXT: Record<ProjectStatus, string> = {
  get new() {
    return t('notDeployedYet');
  },
  get deploying() {
    return t('deployRunning');
  },
  get running() {
    return t('running');
  },
  get stopped() {
    return t('stopped');
  },
  get failed() {
    return t('error');
  },
  get removing() {
    return t('beingRemoved');
  },
};

/** Running, but the last deploy failed (old revision still live): warn. */
export function projectStatus(p: Pick<Project, 'status' | 'lastError'>): Status {
  if (p.status === 'running' && p.lastError) return 'warn';
  return PROJECT_STATUS[p.status];
}

export function projectStatusText(p: Pick<Project, 'status' | 'lastError'>): string {
  if (p.status === 'running' && p.lastError) return t('runningLastDeployFailed');
  return PROJECT_STATUS_TEXT[p.status];
}

export const REVISION_TEXT: Record<ProjectRevision['status'], string> = {
  get building() {
    return t('building');
  },
  starting: 'startet',
  live: 'LIVE',
  failed: 'fehlgeschlagen',
  previous: 'vorherige',
};

export const REVISION_STATUS: Record<ProjectRevision['status'], Status> = {
  building: 'busy',
  starting: 'busy',
  live: 'ok',
  failed: 'crit',
  previous: 'off',
};

export const TRIGGER_TEXT: Record<ProjectRevision['trigger'], string> = {
  create: 'angelegt',
  get manual() {
    return t('byButton');
  },
  get push() {
    return t('newCommit');
  },
  get rollback() {
    return t('rollback');
  },
};

export const shortSha = (sha: string): string => sha.slice(0, 7);

/** "Node.js · Web · Port 3000" / "Python · Hintergrunddienst". */
export function kindText(c: Pick<Project['config'], 'kind' | 'worker' | 'containerPort'>): string {
  const parts = [PROJECT_KIND_LABELS[c.kind]];
  if (c.worker) parts.push(t('backgroundService'));
  else if (c.containerPort !== null) parts.push(t('port', { containerPort: c.containerPort }));
  return parts.join(' · ');
}

const DNS_TEXT: Record<ProjectDomainStatus['dns'], string> = {
  get ok() {
    return t('dnsOk');
  },
  get pending() {
    return t('dnsWaiting');
  },
  error: 'DNS-Fehler',
  get missing() {
    return t('noDns');
  },
};
const CERT_TEXT: Record<ProjectDomainStatus['cert'], string> = {
  get valid() {
    return t('certificateValid');
  },
  get pending() {
    return t('certificateBeingIssued');
  },
  get renewing() {
    return t('certificateBeingRenewed');
  },
  get error() {
    return t('certificateError');
  },
  get expired() {
    return t('certificateExpired');
  },
  get missing() {
    return t('noCertificate');
  },
};
const PROXY_TEXT: Record<ProjectDomainStatus['proxy'], string> = {
  get ok() {
    return t('proxyActive');
  },
  get waiting_cert() {
    return t('proxyWaitingForThe');
  },
  get refused() {
    return t('proxyRefusesPublicAccess');
  },
  get pending() {
    return t('proxyBeingSetUp');
  },
};

/** "DNS ok · Zertifikat gültig · Proxy aktiv". */
export function domainText(d: Pick<ProjectDomainStatus, 'dns' | 'cert' | 'proxy'>): string {
  return [DNS_TEXT[d.dns], CERT_TEXT[d.cert], PROXY_TEXT[d.proxy]].join(' · ');
}

export function domainStatus(d: Pick<ProjectDomainStatus, 'dns' | 'cert' | 'proxy'>): Status {
  if (d.dns === 'error' || d.cert === 'error' || d.cert === 'expired' || d.proxy === 'refused')
    return 'crit';
  if (d.dns === 'ok' && d.cert === 'valid' && d.proxy === 'ok') return 'ok';
  return 'warn';
}

/** "2 Container · 3,1 % CPU · 120 MB". */
export function resourcesText(list: Project['containers']): string {
  if (list.length === 0) return t('noContainer');
  const cpu = list.reduce((a, c) => a + (c.cpuPercent ?? 0), 0);
  const mem = list.reduce((a, c) => a + (c.memBytes ?? 0), 0);
  const cpuText = cpu.toLocaleString('de-AT', { maximumFractionDigits: 1 });
  return `${plural(list.length, t('container'), t('containers'))} · ${cpuText} % CPU · ${formatBytes(mem)}`;
}

/** Problems first, then by name. */
export function sortProjects(list: readonly Project[]): Project[] {
  const rank = (p: Project): number => {
    const s = projectStatus(p);
    return s === 'crit' ? 0 : s === 'warn' ? 1 : s === 'busy' ? 2 : 3;
  };
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, 'de'));
}

/** Statussatz of /projects. */
export function projectsSentence(list: readonly Project[] | undefined): {
  em: string | null;
  rest: string;
} {
  if (!list) return { em: null, rest: t('projects') };
  if (list.length === 0) return { em: null, rest: t('noProjectsYet') };
  const bad = list.filter((p) => ['crit', 'warn'].includes(projectStatus(p)));
  const running = list.filter((p) => p.status === 'running').length;
  const rest = t('ofRunning', {
    running,
    plural: plural(list.length, t('project'), t('projects2')),
  });
  const one = bad.length === 1 ? bad[0] : undefined;
  if (one) return { em: `${one.name}: ${projectStatusText(one)}`, rest: ` · ${rest}` };
  if (bad.length)
    return { em: plural(bad.length, t('problem'), t('problems')), rest: ` · ${rest}` };
  return { em: null, rest: `${rest}.` };
}

/** Default project name from a repo URL: last segment, lower case, [a-z0-9-]. */
export function nameFromRepo(url: string): string {
  const last =
    url
      .replace(/\.git$/, '')
      .split(/[/:]/)
      .pop() ?? '';
  const n = last
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^(hz|homelab)-?/, '')
    .slice(0, 24)
    .replace(/-$/, '');
  return n.length >= 2 ? n : '';
}

/** "KEY=wert" lines -> vars (empty lines and # comments skipped). Returns null on a bad line. */
export function parseVars(text: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) return null;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key)) return null;
    out[key] = line.slice(eq + 1);
  }
  return out;
}

export function varsText(vars: Record<string, string>): string {
  return Object.entries(vars)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

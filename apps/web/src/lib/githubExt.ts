import {
  deployResponseSchema,
  githubNotifySecretResponseSchema,
  githubNotifySettingsSchema,
  githubPermissionReportSchema,
  jobListResponseSchema,
  jobLogResponseSchema,
  okResponseSchema,
  previewListResponseSchema,
  previewResponseSchema,
  pullListResponseSchema,
  pullMergeResponseSchema,
  releaseListResponseSchema,
  releaseResponseSchema,
  repoOptionsSchema,
  repoWriteResponseSchema,
  runListResponseSchema,
  updateScanResponseSchema,
  workflowListResponseSchema,
  type Deploy,
  type GithubPermissionReport,
  type JobSummary,
  type PermissionRow,
  type Preview,
  type RepoOptions,
  type UpdateLevel,
  type UpdateScan,
  type PullSummary,
  type ReleaseSummary,
  type WorkflowInput,
  type WorkflowRunSummary,
  type WorkflowSummary,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api, isApiError } from './api.js';
import { tr } from '../i18n/dict.js';
import { githubDict } from '../pages/github/i18n.js';

const t = tr(githubDict);

// M25 GitHub-Ausbau: REST calls and pure helpers (routes in packages/shared/src/api/github-ext.ts).

const enc = encodeURIComponent;

export const permissionsKey = ['github', 'permissions'] as const;
export const pullsKey = ['github', 'pulls'] as const;
export const runsKey = (repoId: string) => ['github', 'runs', repoId] as const;
export const jobsKey = (repoId: string, runId: number) =>
  ['github', 'jobs', repoId, runId] as const;
export const jobLogKey = (repoId: string, jobId: number) =>
  ['github', 'job-log', repoId, jobId] as const;
export const workflowsKey = (repoId: string) => ['github', 'workflows', repoId] as const;
export const releasesKey = (repoId: string) => ['github', 'releases', repoId] as const;

export async function fetchPermissions(
  signal?: AbortSignal,
): Promise<GithubPermissionReport | null> {
  try {
    return await api('/api/github/permissions', { schema: githubPermissionReportSchema, signal });
  } catch (err) {
    if (isApiError(err, 'not_found')) return null;
    throw err;
  }
}

export function checkPermissions(): Promise<GithubPermissionReport> {
  return api('/api/github/permissions/check', {
    method: 'POST',
    body: {},
    schema: githubPermissionReportSchema,
  });
}

/** Switching on is a step-up route (api() asks for the code). */
export async function setRepoWrite(repoId: string, enabled: boolean): Promise<boolean> {
  const res = await api(`/api/github/repos/${enc(repoId)}/write`, {
    method: 'PUT',
    body: { enabled },
    schema: repoWriteResponseSchema,
  });
  return res.enabled;
}

export function fetchPulls(signal?: AbortSignal) {
  return api('/api/github/pulls', { schema: pullListResponseSchema, signal });
}

export function mergePull(repoId: string, n: number) {
  return api(`/api/github/repos/${enc(repoId)}/pulls/${n}/merge`, {
    method: 'POST',
    body: {},
    schema: pullMergeResponseSchema,
  });
}

export async function updatePullBranch(repoId: string, n: number): Promise<void> {
  await api(`/api/github/repos/${enc(repoId)}/pulls/${n}/update-branch`, {
    method: 'POST',
    body: {},
    schema: okResponseSchema,
  });
}

export async function closePull(repoId: string, n: number): Promise<void> {
  await api(`/api/github/repos/${enc(repoId)}/pulls/${n}/close`, {
    method: 'POST',
    body: {},
    schema: okResponseSchema,
  });
}

export async function fetchRuns(
  repoId: string,
  signal?: AbortSignal,
): Promise<WorkflowRunSummary[]> {
  return (
    await api(`/api/github/repos/${enc(repoId)}/runs`, { schema: runListResponseSchema, signal })
  ).runs;
}

export async function fetchJobs(
  repoId: string,
  runId: number,
  signal?: AbortSignal,
): Promise<JobSummary[]> {
  return (
    await api(`/api/github/repos/${enc(repoId)}/runs/${runId}/jobs`, {
      schema: jobListResponseSchema,
      signal,
    })
  ).jobs;
}

export function fetchJobLog(repoId: string, jobId: number, signal?: AbortSignal) {
  return api(`/api/github/repos/${enc(repoId)}/jobs/${jobId}/log`, {
    schema: jobLogResponseSchema,
    signal,
  });
}

export async function rerunFailed(repoId: string, runId: number): Promise<void> {
  await api(`/api/github/repos/${enc(repoId)}/runs/${runId}/rerun-failed`, {
    method: 'POST',
    body: {},
    schema: okResponseSchema,
  });
}

export async function fetchWorkflows(
  repoId: string,
  signal?: AbortSignal,
): Promise<WorkflowSummary[]> {
  return (
    await api(`/api/github/repos/${enc(repoId)}/workflows`, {
      schema: workflowListResponseSchema,
      signal,
    })
  ).workflows;
}

export async function dispatchWorkflow(
  repoId: string,
  workflowId: number,
  body: { ref: string; inputs: Record<string, string | boolean | number> },
): Promise<void> {
  await api(`/api/github/repos/${enc(repoId)}/workflows/${workflowId}/dispatch`, {
    method: 'POST',
    body,
    schema: okResponseSchema,
  });
}

export function fetchReleases(repoId: string, signal?: AbortSignal) {
  return api(`/api/github/repos/${enc(repoId)}/releases`, {
    schema: releaseListResponseSchema,
    signal,
  });
}

export async function createRelease(repoId: string, targetId: string): Promise<ReleaseSummary> {
  return (
    await api(`/api/github/repos/${enc(repoId)}/releases`, {
      method: 'POST',
      body: { targetId },
      schema: releaseResponseSchema,
    })
  ).release;
}

export async function deployRelease(targetId: string, tag: string): Promise<Deploy> {
  return (
    await api(`/api/github/targets/${enc(targetId)}/release-deploy`, {
      method: 'POST',
      body: { tag },
      schema: deployResponseSchema,
    })
  ).deploy;
}

// ---- pure helpers ------------------------------------------------------------------------

export const REVIEW_TEXT: Record<PullSummary['review'], string> = {
  get approved() {
    return t('reviewApproved');
  },
  get changes_requested() {
    return t('reviewChangesRequested');
  },
  get pending() {
    return t('reviewPending');
  },
  get none() {
    return t('noReview');
  },
};

export const VERDICT: Record<PermissionRow['verdict'], { status: Status; label: string }> = {
  ok: {
    status: 'ok',
    get label() {
      return t('fits');
    },
  },
  missing: {
    status: 'warn',
    get label() {
      return t('missing');
    },
  },
  too_much: {
    status: 'crit',
    get label() {
      return t('tooMuch');
    },
  },
  unknown: {
    status: 'off',
    get label() {
      return t('unknown');
    },
  },
  optional: {
    status: 'off',
    get label() {
      return t('optional2');
    },
  },
};

export const LEVEL_TEXT: Record<PermissionRow['have'], string> = {
  get none() {
    return t('levelNone');
  },
  read: 'Read',
  write: 'Read and write',
  unknown: '?',
};

export const NEED_TEXT: Record<PermissionRow['need'], string> = {
  get none() {
    return t('neverGrant');
  },
  read: 'Read',
  write: 'Read and write',
};

/** Initial form values for a workflow_dispatch dialog (defaults of the workflow file). */
export function dispatchDefaults(
  inputs: readonly WorkflowInput[],
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const i of inputs) {
    if (i.type === 'boolean') out[i.name] = i.default === true || i.default === 'true';
    else if (i.default !== null) out[i.name] = String(i.default);
    else if (i.type === 'choice') out[i.name] = i.options[0] ?? '';
    else out[i.name] = '';
  }
  return out;
}

/**
 * Form values to the dispatch body: numbers as numbers, empty optional fields left
 * out. Returns a German error for the first invalid field instead.
 */
export function dispatchValues(
  inputs: readonly WorkflowInput[],
  form: Record<string, string | boolean>,
): { inputs: Record<string, string | boolean | number> } | { error: string } {
  const out: Record<string, string | boolean | number> = {};
  for (const i of inputs) {
    const v = form[i.name];
    if (i.type === 'boolean') {
      out[i.name] = v === true;
      continue;
    }
    const s = typeof v === 'string' ? v.trim() : '';
    if (s === '') {
      if (i.required && i.default === null) return { error: t('isRequired', { name: i.name }) };
      continue;
    }
    if (i.type === 'number') {
      const n = Number(s.replace(',', '.'));
      if (!Number.isFinite(n)) return { error: t('mustBeANumber', { name: i.name }) };
      out[i.name] = n;
    } else if (i.type === 'choice' && !i.options.includes(s)) {
      return { error: t('valueNotAllowed', { name: i.name }) };
    } else out[i.name] = s;
  }
  return { inputs: out };
}

/** Failed jobs first (their log is what one wants to see). */
export function failedJobs(jobs: readonly JobSummary[]): JobSummary[] {
  return jobs.filter((j) => j.ci === 'crit');
}

// ---- automation (deploy status, issues, update PRs, previews, CI notify) -------------

export const repoOptionsKey = (repoId: string) => ['github', 'options', repoId] as const;
export const updatesKey = (repoId: string) => ['github', 'updates', repoId] as const;
export const previewsKey = ['github', 'previews'] as const;
export const notifyKey = ['github', 'notify'] as const;

export function fetchRepoOptions(repoId: string, signal?: AbortSignal): Promise<RepoOptions> {
  return api(`/api/github/repos/${enc(repoId)}/options`, { schema: repoOptionsSchema, signal });
}

/** Choosing a preview server is a step-up change (api() asks for the code). */
export function saveRepoOptions(repoId: string, o: RepoOptions): Promise<RepoOptions> {
  return api(`/api/github/repos/${enc(repoId)}/options`, {
    method: 'PUT',
    body: o,
    schema: repoOptionsSchema,
  });
}

export function fetchUpdates(repoId: string, signal?: AbortSignal): Promise<UpdateScan> {
  return api(`/api/github/repos/${enc(repoId)}/updates`, {
    schema: updateScanResponseSchema,
    signal,
  });
}

export function scanUpdates(repoId: string): Promise<UpdateScan> {
  return api(`/api/github/repos/${enc(repoId)}/updates/scan`, {
    method: 'POST',
    body: {},
    schema: updateScanResponseSchema,
  });
}

export async function fetchPreviews(signal?: AbortSignal): Promise<Preview[]> {
  return (await api('/api/github/previews', { schema: previewListResponseSchema, signal }))
    .previews;
}

export async function createPreview(repoId: string, n: number): Promise<Preview> {
  return (
    await api(`/api/github/repos/${enc(repoId)}/pulls/${n}/preview`, {
      method: 'POST',
      body: {},
      schema: previewResponseSchema,
    })
  ).preview;
}

export async function removePreview(id: string): Promise<void> {
  await api(`/api/github/previews/${enc(id)}`, { method: 'DELETE', schema: okResponseSchema });
}

export function fetchNotifySettings(signal?: AbortSignal) {
  return api('/api/github/notify/settings', { schema: githubNotifySettingsSchema, signal });
}

export function setNotifyEnabled(enabled: boolean) {
  return api('/api/github/notify/settings', {
    method: 'PUT',
    body: { enabled },
    schema: githubNotifySettingsSchema,
  });
}

export async function rotateNotifySecret(): Promise<string> {
  return (
    await api('/api/github/notify/secret', {
      method: 'POST',
      body: {},
      schema: githubNotifySecretResponseSchema,
    })
  ).secret;
}

export const UPDATE_LEVEL_TEXT: Record<UpdateLevel, string> = {
  get off() {
    return t('levelOff');
  },
  get patch() {
    return t('patchesOnly12');
  },
  get minor() {
    return t('patchesAndMinor1');
  },
  get major() {
    return t('allMajorToo2');
  },
};

export const PREVIEW_STATUS: Record<Preview['status'], { status: Status; label: string }> = {
  deploying: {
    status: 'warn',
    get label() {
      return t('deploying');
    },
  },
  running: {
    status: 'ok',
    get label() {
      return t('running');
    },
  },
  failed: {
    status: 'crit',
    get label() {
      return t('failed2');
    },
  },
  removing: {
    status: 'off',
    get label() {
      return t('beingRemoved');
    },
  },
};

/** Workflow step for "Push aus dem CI" (runner must be in the tailnet). */
export function notifySnippet(coreUrl: string, repo: string): string {
  return [
    '- name: Homelab-Zentrale benachrichtigen',
    '  env:',
    '    HZ_NOTIFY_SECRET: ${{ secrets.HZ_NOTIFY_SECRET }}',
    '  run: |',
    '    ts=$(date +%s)',
    `    sig=$(printf '%s.%s' "$ts" "${repo}" | openssl dgst -sha256 -hmac "$HZ_NOTIFY_SECRET" | sed 's/^.* //')`,
    `    curl -fsS -X POST "${coreUrl}/api/github/notify" \\`,
    '      -H "content-type: application/json" \\',
    '      -H "x-hz-timestamp: $ts" -H "x-hz-signature: sha256=$sig" \\',
    `      -d '{"repo":"${repo}"}'`,
  ].join('\n');
}

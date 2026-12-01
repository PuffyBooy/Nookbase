import {
  appTemplateDetailSchema,
  stackJobResponseSchema,
  stackPinnedResponseSchema,
  stackPreviewResponseSchema,
  stackRevisionResponseSchema,
  stackRevisionsResponseSchema,
  stackTagsResponseSchema,
  stackTemplateDraftResponseSchema,
  stackUpdateAdviceResponseSchema,
  type StackImages,
  type StackJob,
  type StackPreviewResponse,
  type StackRevision,
  type StackRevisionsResponse,
  type StackTagsResponse,
  type StackTemplateDraftResponse,
  type StackUpdateAdvice,
} from '@hz/shared';
import { api } from './api.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { containerPagesDict } from '../pages/containers/i18n.js';

const tp = tr(containerPagesDict);

/**
 * M24 "Docker schnell wechseln" (SPEC 6.1c, packages/shared api/stack-revisions.ts):
 * stack versions, image switch with preview, pinning and "Als Vorlage speichern",
 * plus the pure helpers of the stack page (unit tested).
 */

const stackUrl = (serverId: string, project: string): string =>
  `/api/servers/${encodeURIComponent(serverId)}/stacks/${encodeURIComponent(project)}`;

export const stackRevisionsKey = (serverId: string, project: string) =>
  ['stacks', serverId, project, 'revisions'] as const;
export const stackTagsKey = (serverId: string, project: string, service: string) =>
  ['stacks', serverId, project, 'tags', service] as const;

export const stackPinnedKey = ['stacks', 'pinned'] as const;

/** Stacks pinned to digests (badge, hint on "Aktualisieren"). */
export async function fetchPinned(signal?: AbortSignal): Promise<Set<string>> {
  const res = await api('/api/stacks/pinned', { schema: stackPinnedResponseSchema, signal });
  return new Set(res.stacks.map((x) => pinKey(x.serverId, x.project)));
}
export const pinKey = (serverId: string, project: string): string => `${serverId}/${project}`;

/** Hint in the update dialog of a pinned stack. */
export function pinnedUpdateHint(): string {
  return tp('pinnedHint');
}

export function fetchRevisions(
  serverId: string,
  project: string,
  signal?: AbortSignal,
): Promise<StackRevisionsResponse> {
  return api(`${stackUrl(serverId, project)}/revisions`, {
    schema: stackRevisionsResponseSchema,
    signal,
  });
}

export async function saveRevision(serverId: string, project: string): Promise<StackRevision> {
  const res = await api(`${stackUrl(serverId, project)}/revisions`, {
    method: 'POST',
    body: {},
    schema: stackRevisionResponseSchema,
  });
  return res.revision;
}

export function previewRevision(
  serverId: string,
  project: string,
  revisionId: string,
): Promise<StackPreviewResponse> {
  return api(`${stackUrl(serverId, project)}/revisions/${revisionId}/preview`, {
    method: 'POST',
    body: {},
    schema: stackPreviewResponseSchema,
  });
}

export function previewImages(
  serverId: string,
  project: string,
  images: StackImages,
): Promise<StackPreviewResponse> {
  return api(`${stackUrl(serverId, project)}/images/preview`, {
    method: 'POST',
    body: { images },
    schema: stackPreviewResponseSchema,
  });
}

/** Starts a job: switch to a revision, set images, pin or unpin. */
export async function startStackJob(
  serverId: string,
  project: string,
  what:
    | { kind: 'switch'; revisionId: string }
    | { kind: 'images'; images: StackImages }
    | { kind: 'pin' }
    | { kind: 'unpin' },
): Promise<StackJob> {
  const base = stackUrl(serverId, project);
  const url =
    what.kind === 'switch'
      ? `${base}/revisions/${what.revisionId}/switch`
      : what.kind === 'images'
        ? `${base}/images`
        : `${base}/${what.kind}`;
  const res = await api(url, {
    method: 'POST',
    body: what.kind === 'images' ? { images: what.images } : {},
    schema: stackJobResponseSchema,
  });
  return res.job;
}

export function fetchTags(
  serverId: string,
  project: string,
  service: string,
  signal?: AbortSignal,
): Promise<StackTagsResponse> {
  return api(`${stackUrl(serverId, project)}/tags?service=${encodeURIComponent(service)}`, {
    schema: stackTagsResponseSchema,
    signal,
  });
}

/** "Lohnt sich das Update?" (module ai with a key; otherwise 404). */
export function fetchUpdateAdvice(
  serverId: string,
  project: string,
  service: string,
  tag: string,
): Promise<StackUpdateAdvice> {
  return api(`${stackUrl(serverId, project)}/update-advice`, {
    method: 'POST',
    body: { service, tag },
    schema: stackUpdateAdviceResponseSchema,
  }).then((r) => r.advice);
}

export const ADVICE_VERDICT: Readonly<Record<StackUpdateAdvice['verdict'], string>> = trRecord(
  containerPagesDict,
  { yes: 'verdictYes', no: 'verdictNo', unclear: 'verdictUnclear' },
);

export function fetchTemplateDraft(
  serverId: string,
  project: string,
): Promise<StackTemplateDraftResponse> {
  return api(`${stackUrl(serverId, project)}/template-draft`, {
    method: 'POST',
    body: {},
    schema: stackTemplateDraftResponseSchema,
  });
}

/** Saves the draft as an own M21 template (the core runs the safety check again). */
export async function saveTemplate(draft: StackTemplateDraftResponse): Promise<string> {
  const res = await api('/api/apps/templates', {
    method: 'POST',
    body: { meta: draft.meta, compose: draft.compose },
    schema: appTemplateDetailSchema,
  });
  return res.meta.id;
}

// ---- pure helpers ---------------------------------------------------------------------

export const REVISION_REASON: Readonly<Record<StackRevision['reason'], string>> = trRecord(
  containerPagesDict,
  {
    update: 'reasonUpdate',
    switch: 'reasonSwitch',
    images: 'reasonImages',
    pin: 'reasonPin',
    unpin: 'reasonUnpin',
    manual: 'reasonManual',
  },
);

/** Status with shape and text (never colour only). */
export function revisionStatus(r: Pick<StackRevision, 'status'>): {
  status: 'ok' | 'crit' | 'off';
  label: string;
} {
  if (r.status === 'good') return { status: 'ok', label: 'UP' };
  if (r.status === 'failed') return { status: 'crit', label: 'DOWN' };
  return { status: 'off', label: 'OFF' };
}

export function jobStatus(job: StackJob): {
  status: 'busy' | 'ok' | 'warn' | 'crit';
  label: string;
} {
  switch (job.status) {
    case 'running':
      return { status: 'busy', label: tp('jobRunning') };
    case 'applied':
      return { status: 'ok', label: job.message ?? tp('jobApplied') };
    case 'rolled_back':
      return { status: 'warn', label: job.message ?? tp('jobRolledBack') };
    default:
      return { status: 'crit', label: job.message ?? tp('jobFailed') };
  }
}

/** "nginx:1.27@sha256:abcd…" -> short form for the list. */
export function shortImage(ref: string): string {
  const at = ref.indexOf('@sha256:');
  return at < 0 ? ref : `${ref.slice(0, at)}@${ref.slice(at + 8, at + 20)}`;
}

/** Tag part of a reference (without digest), null without one. */
export function tagOf(ref: string): string | null {
  const noDigest = ref.split('@')[0] ?? ref;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(colon + 1) : null;
}

/** Same repository with another tag (any digest dropped). */
export function withTag(ref: string, tag: string): string {
  const noDigest = ref.split('@')[0] ?? ref;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  const repo = colon > slash ? noDigest.slice(0, colon) : noDigest;
  return `${repo}:${tag}`;
}

/** Tags filtered by a search text (case-insensitive substring), max 60 shown. */
export function filterTags(tags: readonly string[], q: string, max = 60): string[] {
  const needle = q.trim().toLowerCase();
  const list = needle ? tags.filter((t) => t.toLowerCase().includes(needle)) : tags;
  return list.slice(0, max);
}

/** Is the service pinned to a digest? */
export const isPinned = (ref: string): boolean => /@sha256:[0-9a-f]{64}$/.test(ref);

export function diffPrefix(op: 'same' | 'add' | 'del'): string {
  return op === 'add' ? '+' : op === 'del' ? '-' : ' ';
}

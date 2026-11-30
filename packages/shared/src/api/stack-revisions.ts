import { z } from 'zod';
import { composeProjectSchema } from '../agent-docker.js';
import {
  composeServiceSchema,
  stackEnvEntrySchema,
  stackFileSchema,
  stackImagesSchema,
  stackServiceStateSchema,
} from '../agent-stack-revisions.js';
import { appTemplateMetaSchema } from './apps.js';
import { serverIdSchema } from './servers.js';

/**
 * M24 "Docker schnell wechseln" (SPEC 6.1c): versions of compose stacks, switching
 * with a health gate and automatic rollback, image tag switch with preview, pinning
 * to digests, and "Als Vorlage speichern". Agent side: agent-stack-revisions.ts.
 *
 * Every route needs the admin session (global guard). The same guards as the M23
 * stack actions apply before anything reaches the agent: unknown server or project
 * 404, a protected container (hz.role) in the project 403, a game project 409
 * (Gameserver-Seite), agent offline 409. Like `update` of a stack the changes need
 * no step-up (nothing is deleted, volumes stay, an automatic rollback exists);
 * the web asks for confirmation.
 *
 * Revisions: the core stores one after every compose up it runs on a stack (M23
 * `update`, switches, tag changes, pins) and on "Version speichern"; at most
 * STACK_REVISIONS_MAX per stack (oldest go first), identical states are not stored
 * twice. A revision holds the compose files (redacted, STACK_SECRET_PLACEHOLDER
 * instead of secret values), the .env entries (secret values null, they stay on
 * the server and are never written by the Zentrale), and image + digest per service.
 *
 * Routes (prefix /api/servers/:serverId/stacks/:project):
 * GET  /revisions                          -> StackRevisionsResponse
 * POST /revisions                     {}   -> 201 { revision } (save the current state)
 * POST /revisions/:revisionId/preview {}   -> StackPreviewResponse
 * POST /revisions/:revisionId/switch  {}   -> 202 { job }
 * POST /images/preview  { images }         -> StackPreviewResponse
 * POST /images          { images }         -> 202 { job } (only the given services change)
 * POST /pin             {}                 -> 202 { job } (every service on its running digest)
 * POST /unpin           {}                 -> 202 { job } (override removed: the compose file's images again)
 * GET  /tags?service=<name>                -> StackTagsResponse (registry allowlist below)
 * POST /template-draft  {}                 -> StackTemplateDraftResponse (M21 check result)
 * POST /update-advice   { service, tag }   -> StackUpdateAdviceResponse (404 without the AI module)
 *
 * GET /api/stacks/pinned -> StackPinnedResponse: stacks whose newest revision has a
 * service pinned to a digest (badge "festgenagelt"; M23 "Aktualisieren" pulls nothing new there).
 *
 * One job per stack at a time (409 busy). The job runs in the background (pull,
 * up, health gate up to 3 min, rollback); GET /revisions shows its state.
 */

export const STACK_REVISIONS_MAX = 20;

/** Registries the core asks for tags. No other host, no redirects, 10 s, 1 MB. */
export const STACK_REGISTRY_HOSTS = [
  'registry-1.docker.io',
  'ghcr.io',
  'lscr.io',
  'quay.io',
] as const;
/** Token endpoints (anonymous bearer token of the registry's WWW-Authenticate realm). */
export const STACK_REGISTRY_TOKEN_HOSTS = [
  'auth.docker.io',
  'ghcr.io',
  'lscr.io',
  'quay.io',
] as const;

export const stackRevisionIdSchema = z.string().regex(/^[a-f0-9]{16}$/);

export const stackParamsSchema = z.strictObject({
  serverId: serverIdSchema,
  project: composeProjectSchema,
});
export const stackRevisionParamsSchema = stackParamsSchema.extend({
  revisionId: stackRevisionIdSchema,
});

export const stackRevisionReasonSchema = z.enum([
  /** M23 stack update (pull + up). */
  'update',
  /** Switched to an older revision. */
  'switch',
  /** Image tag changed. */
  'images',
  /** Pinned to digests. */
  'pin',
  /** Pin removed (the compose file's own images again). */
  'unpin',
  /** Saved by hand ("Version speichern") or as the baseline before a change. */
  'manual',
]);
export type StackRevisionReason = z.infer<typeof stackRevisionReasonSchema>;

/** good = all containers ran (or passed the gate), failed = fell back after the gate. */
export const stackRevisionStatusSchema = z.enum(['good', 'failed', 'unknown']);

export const stackRevisionSchema = z.strictObject({
  id: stackRevisionIdSchema,
  createdAt: z.number().int(),
  reason: stackRevisionReasonSchema,
  status: stackRevisionStatusSchema,
  via: z.enum(['inside', 'host']),
  workingDir: z.string().max(1024),
  files: z.array(stackFileSchema).max(8),
  /** The files were larger than the limit and are not stored (images still are). */
  filesOmitted: z.boolean(),
  env: z.array(stackEnvEntrySchema).max(200).nullable(),
  services: z.array(stackServiceStateSchema).max(20),
  override: stackImagesSchema.nullable(),
  /** sha256 over the stored (redacted) content, to spot identical states. */
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type StackRevision = z.infer<typeof stackRevisionSchema>;

export const stackJobKindSchema = z.enum(['switch', 'images', 'pin', 'unpin']);
export const stackJobStatusSchema = z.enum([
  'running',
  'applied',
  'rolled_back',
  'rollback_failed',
  'failed',
]);
export type StackJobStatus = z.infer<typeof stackJobStatusSchema>;

export const stackJobSchema = z.strictObject({
  kind: stackJobKindSchema,
  status: stackJobStatusSchema,
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  /** The revision switched to (kind switch). */
  targetRevisionId: stackRevisionIdSchema.nullable(),
  /** German text for the UI (fixed texts, never agent output). */
  message: z.string().max(300).nullable(),
});
export type StackJob = z.infer<typeof stackJobSchema>;

export const stackRevisionsResponseSchema = z.strictObject({
  /** Newest first. */
  revisions: z.array(stackRevisionSchema).max(STACK_REVISIONS_MAX),
  job: stackJobSchema.nullable(),
});
export type StackRevisionsResponse = z.infer<typeof stackRevisionsResponseSchema>;

export const stackPinnedResponseSchema = z.strictObject({
  stacks: z.array(z.strictObject({ serverId: serverIdSchema, project: composeProjectSchema })),
});
export type StackPinnedResponse = z.infer<typeof stackPinnedResponseSchema>;

export const stackRevisionResponseSchema = z.strictObject({ revision: stackRevisionSchema });
export const stackJobResponseSchema = z.strictObject({ job: stackJobSchema });

export const stackImagesRequestSchema = z.strictObject({
  images: stackImagesSchema.refine((m) => Object.keys(m).length > 0, {
    message: 'no service',
  }),
});
export type StackImagesRequest = z.infer<typeof stackImagesRequestSchema>;

export const stackDiffLineSchema = z.strictObject({
  op: z.enum(['same', 'add', 'del']),
  text: z.string().max(2000),
});
export type StackDiffLine = z.infer<typeof stackDiffLineSchema>;

export const stackPreviewResponseSchema = z.strictObject({
  /** Services whose image changes. */
  changes: z
    .array(z.strictObject({ service: composeServiceSchema, from: z.string(), to: z.string() }))
    .max(20),
  /** The images of every service before and after (one line per service). */
  diff: z.array(stackDiffLineSchema).max(200),
  /** German hints (compose file changed since the revision, local build not restorable, ...). */
  warnings: z.array(z.string().max(300)).max(20),
});
export type StackPreviewResponse = z.infer<typeof stackPreviewResponseSchema>;

export const stackTagsQuerySchema = z.strictObject({ service: composeServiceSchema });
export const STACK_TAGS_MAX = 300;
export const stackTagsResponseSchema = z.strictObject({
  service: composeServiceSchema,
  /** Image reference the service runs now. */
  image: z.string().max(300),
  registry: z.enum(STACK_REGISTRY_HOSTS),
  repository: z.string().max(255),
  /** Newest version first (as far as tags tell), at most STACK_TAGS_MAX. */
  tags: z.array(z.string().max(128)).max(STACK_TAGS_MAX),
  truncated: z.boolean(),
});
export type StackTagsResponse = z.infer<typeof stackTagsResponseSchema>;

export const stackTemplateDraftResponseSchema = z.strictObject({
  meta: appTemplateMetaSchema,
  compose: z.string(),
  /** Problems of the M21 safety check (empty = can be saved with POST /api/apps/templates). */
  problems: z.array(z.string().max(500)).max(60),
});
export type StackTemplateDraftResponse = z.infer<typeof stackTemplateDraftResponseSchema>;

/**
 * "Lohnt sich das Update?" extension point. The core has no AI here: the route
 * answers 404 until the AI module registers an advisor. Input is the service and
 * the target tag only; the advisor may read public GitHub release notes.
 */
export const stackUpdateAdviceRequestSchema = z.strictObject({
  service: composeServiceSchema,
  tag: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/),
});
export type StackUpdateAdviceRequest = z.infer<typeof stackUpdateAdviceRequestSchema>;
export const stackUpdateAdviceSchema = z.strictObject({
  verdict: z.enum(['yes', 'no', 'unclear']),
  summary: z.string().max(2000),
  /** Public release note URLs the summary is based on. */
  sources: z.array(z.url({ protocol: /^https$/ }).max(500)).max(10),
});
export type StackUpdateAdvice = z.infer<typeof stackUpdateAdviceSchema>;
export const stackUpdateAdviceResponseSchema = z.strictObject({ advice: stackUpdateAdviceSchema });

/** Line diff (LCS) of two texts; small inputs only (services lists, override files). */
export function lineDiff(before: readonly string[], after: readonly string[]): StackDiffLine[] {
  const n = before.length;
  const m = after.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const row = lcs[i] as number[];
      row[j] =
        before[i] === after[j]
          ? ((lcs[i + 1] as number[])[j + 1] as number) + 1
          : Math.max((lcs[i + 1] as number[])[j] as number, row[j + 1] as number);
    }
  }
  const out: StackDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (before[i] === after[j]) {
      out.push({ op: 'same', text: before[i] as string });
      i += 1;
      j += 1;
    } else if (((lcs[i + 1] as number[])[j] as number) >= ((lcs[i] as number[])[j + 1] as number)) {
      out.push({ op: 'del', text: before[i] as string });
      i += 1;
    } else {
      out.push({ op: 'add', text: after[j] as string });
      j += 1;
    }
  }
  for (; i < n; i += 1) out.push({ op: 'del', text: before[i] as string });
  for (; j < m; j += 1) out.push({ op: 'add', text: after[j] as string });
  return out;
}

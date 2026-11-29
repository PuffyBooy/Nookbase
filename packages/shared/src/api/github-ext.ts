import { z } from 'zod';
import { shaSchema } from '../agent-protocol.js';
import { branchSchema, ciStatusSchema, repoFullNameSchema } from './github.js';

/**
 * M25 GitHub-Ausbau (docs/M25-GITHUB-PLAN.md). Reading stays the default;
 * writing is switched on per repo (step-up). The core's GitHub client only
 * sends requests that match an entry of GITHUB_CALLS; anything else is refused
 * locally before a byte leaves the core.
 */

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const ghIdSchema = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

// ---- allowlist of GitHub calls --------------------------------------------------

export type GithubMethod = 'GET' | 'POST' | 'PUT' | 'PATCH';

export interface GithubCallDef {
  readonly id: string;
  readonly method: GithubMethod;
  /** Path template; placeholders: {owner} {repo} {n} (number/id) {sha} {wfile}. */
  readonly path: string;
  /** Writing call: only for repos with write access switched on. */
  readonly write: boolean;
}

/**
 * Every request the core may send to api.github.com. Never in here: deleting
 * repos or branches, branch protection, secrets, variables, members,
 * permissions, webhooks, force pushes. Branches are only written under `hz/`
 * (body guard in the client).
 */
export const GITHUB_CALLS = [
  { id: 'user', method: 'GET', path: '/user', write: false },
  { id: 'user.repos', method: 'GET', path: '/user/repos', write: false },
  { id: 'repo', method: 'GET', path: '/repos/{owner}/{repo}', write: false },
  { id: 'commits', method: 'GET', path: '/repos/{owner}/{repo}/commits', write: false },
  { id: 'tags', method: 'GET', path: '/repos/{owner}/{repo}/tags', write: false },
  { id: 'runs', method: 'GET', path: '/repos/{owner}/{repo}/actions/runs', write: false },
  {
    id: 'run.jobs',
    method: 'GET',
    path: '/repos/{owner}/{repo}/actions/runs/{n}/jobs',
    write: false,
  },
  {
    id: 'job.logs',
    method: 'GET',
    path: '/repos/{owner}/{repo}/actions/jobs/{n}/logs',
    write: false,
  },
  { id: 'workflows', method: 'GET', path: '/repos/{owner}/{repo}/actions/workflows', write: false },
  {
    id: 'workflow.file',
    method: 'GET',
    path: '/repos/{owner}/{repo}/contents/{wfile}',
    write: false,
  },
  { id: 'pulls', method: 'GET', path: '/repos/{owner}/{repo}/pulls', write: false },
  { id: 'pull', method: 'GET', path: '/repos/{owner}/{repo}/pulls/{n}', write: false },
  {
    id: 'pull.reviews',
    method: 'GET',
    path: '/repos/{owner}/{repo}/pulls/{n}/reviews',
    write: false,
  },
  { id: 'releases', method: 'GET', path: '/repos/{owner}/{repo}/releases', write: false },
  { id: 'issues', method: 'GET', path: '/repos/{owner}/{repo}/issues', write: false },
  { id: 'deployments', method: 'GET', path: '/repos/{owner}/{repo}/deployments', write: false },
  {
    id: 'dependabot.alerts',
    method: 'GET',
    path: '/repos/{owner}/{repo}/dependabot/alerts',
    write: false,
  },
  {
    id: 'codescan.alerts',
    method: 'GET',
    path: '/repos/{owner}/{repo}/code-scanning/alerts',
    write: false,
  },
  /** Probe only: answers 200 when the token has Administration (too much). */
  {
    id: 'admin.probe',
    method: 'GET',
    path: '/repos/{owner}/{repo}/actions/permissions',
    write: false,
  },
  { id: 'pull.merge', method: 'PUT', path: '/repos/{owner}/{repo}/pulls/{n}/merge', write: true },
  {
    id: 'pull.update',
    method: 'PUT',
    path: '/repos/{owner}/{repo}/pulls/{n}/update-branch',
    write: true,
  },
  { id: 'pull.close', method: 'PATCH', path: '/repos/{owner}/{repo}/pulls/{n}', write: true },
  {
    id: 'run.rerun',
    method: 'POST',
    path: '/repos/{owner}/{repo}/actions/runs/{n}/rerun-failed-jobs',
    write: true,
  },
  {
    id: 'workflow.dispatch',
    method: 'POST',
    path: '/repos/{owner}/{repo}/actions/workflows/{n}/dispatches',
    write: true,
  },
  { id: 'release.create', method: 'POST', path: '/repos/{owner}/{repo}/releases', write: true },
  {
    id: 'status.create',
    method: 'POST',
    path: '/repos/{owner}/{repo}/statuses/{sha}',
    write: true,
  },
  /** Branches of the core: body.ref must be refs/heads/hz/…; never force. */
  { id: 'ref.create', method: 'POST', path: '/repos/{owner}/{repo}/git/refs', write: true },
  {
    id: 'ref.get',
    method: 'GET',
    path: '/repos/{owner}/{repo}/git/ref/heads/{branch}',
    write: false,
  },
  {
    id: 'compose.file',
    method: 'GET',
    path: '/repos/{owner}/{repo}/contents/{cfile}',
    write: false,
  },
  /** Body guard: only on a branch below hz/. */
  {
    id: 'compose.update',
    method: 'PUT',
    path: '/repos/{owner}/{repo}/contents/{cfile}',
    write: true,
  },
  /** Body guard: head below hz/. */
  { id: 'pull.create', method: 'POST', path: '/repos/{owner}/{repo}/pulls', write: true },
  {
    id: 'deployment.create',
    method: 'POST',
    path: '/repos/{owner}/{repo}/deployments',
    write: true,
  },
  {
    id: 'deployment.status',
    method: 'POST',
    path: '/repos/{owner}/{repo}/deployments/{n}/statuses',
    write: true,
  },
  { id: 'issue.create', method: 'POST', path: '/repos/{owner}/{repo}/issues', write: true },
  {
    id: 'issue.comment',
    method: 'POST',
    path: '/repos/{owner}/{repo}/issues/{n}/comments',
    write: true,
  },
  /** Body guard: only { state: 'closed' }. */
  { id: 'issue.close', method: 'PATCH', path: '/repos/{owner}/{repo}/issues/{n}', write: true },
] as const satisfies readonly GithubCallDef[];

export type GithubCallId = (typeof GITHUB_CALLS)[number]['id'];

const PLACEHOLDER: Record<string, string> = {
  owner: '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})',
  repo: '[A-Za-z0-9_.-]{1,100}',
  n: '[1-9][0-9]{0,15}',
  sha: '[0-9a-f]{40}',
  wfile: '\\.github/workflows/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}\\.ya?ml',
  cfile: '(?:docker-)?compose\\.ya?ml',
  branch: '[A-Za-z0-9][A-Za-z0-9._/-]{0,199}',
};

const MATCHERS: { def: GithubCallDef; re: RegExp }[] = GITHUB_CALLS.map((def) => ({
  def,
  re: new RegExp(
    `^${def.path.replace(/\{(\w+)\}/g, (_m, name: string) => `(${PLACEHOLDER[name] ?? '(?!)'})`)}$`,
  ),
}));

/**
 * The entry of GITHUB_CALLS that allows `method` on `path` (no query), or null.
 * Repo names with `..` are never allowed.
 */
export function matchGithubCall(method: string, path: string): GithubCallDef | null {
  if (path.includes('..') || path.includes('//') || path.includes('%')) return null;
  for (const m of MATCHERS) {
    if (m.def.method === method && m.re.test(path)) return m.def;
  }
  return null;
}

/** A ref the core may create: only below refs/heads/hz/. */
export function isHzBranchRef(ref: string): boolean {
  return (
    /^refs\/heads\/hz\/[A-Za-z0-9][A-Za-z0-9._/-]{0,150}$/.test(ref) &&
    !ref.includes('..') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.lock')
  );
}

/** Branch name the core may write to: below hz/. */
export function isHzBranch(branch: string): boolean {
  return isHzBranchRef(`refs/heads/${branch}`);
}

/**
 * Body rules of writing calls that could otherwise do more than intended.
 * Returns false when the body is not allowed (the client refuses locally).
 */
export function githubBodyAllowed(id: string, body: Record<string, unknown> | undefined): boolean {
  const b = body ?? {};
  const keysIn = (allowed: readonly string[]): boolean =>
    Object.keys(b).every((k) => allowed.includes(k));
  switch (id) {
    case 'ref.create':
      return typeof b.ref === 'string' && isHzBranchRef(b.ref) && keysIn(['ref', 'sha']);
    case 'compose.update':
      return (
        typeof b.branch === 'string' &&
        isHzBranch(b.branch) &&
        keysIn(['message', 'content', 'sha', 'branch'])
      );
    case 'pull.create':
      return (
        typeof b.head === 'string' &&
        isHzBranch(b.head) &&
        keysIn(['title', 'head', 'base', 'body', 'maintainer_can_modify', 'draft'])
      );
    case 'pull.close':
    case 'issue.close':
      return b.state === 'closed' && keysIn(['state', 'state_reason']);
    default:
      return true;
  }
}

// ---- params ------------------------------------------------------------------------

export const githubRepoNumberParamsSchema = z.strictObject({ id: idSchema, number: ghIdSchema });
export const githubRunParamsSchema = z.strictObject({ id: idSchema, runId: ghIdSchema });
export const githubJobParamsSchema = z.strictObject({ id: idSchema, jobId: ghIdSchema });
export const githubWorkflowParamsSchema = z.strictObject({ id: idSchema, workflowId: ghIdSchema });

// ---- write access per repo --------------------------------------------------------

// PUT /api/github/repos/:id/write { enabled } (switching on needs step-up) -> { repoId, enabled }
export const repoWriteRequestSchema = z.strictObject({ enabled: z.boolean() });
export const repoWriteResponseSchema = z.strictObject({ repoId: idSchema, enabled: z.boolean() });

// ---- token permission report ------------------------------------------------------

export const githubPermissionKeySchema = z.enum([
  'metadata',
  'contents',
  'pull_requests',
  'actions',
  'statuses',
  'deployments',
  'issues',
  'dependabot_alerts',
  'code_scanning_alerts',
  'administration',
]);
export type GithubPermissionKey = z.infer<typeof githubPermissionKeySchema>;

export const permissionLevelSchema = z.enum(['none', 'read', 'write', 'unknown']);
export const permissionVerdictSchema = z.enum(['ok', 'missing', 'too_much', 'unknown', 'optional']);

export const permissionRowSchema = z.strictObject({
  key: githubPermissionKeySchema,
  /** German label, e.g. "Pull requests". */
  label: z.string().max(60),
  need: z.enum(['none', 'read', 'write']),
  /** Only needed for an optional feature (e.g. "Meldung als Issue"). */
  optional: z.boolean(),
  have: permissionLevelSchema,
  verdict: permissionVerdictSchema,
  /** German purpose, e.g. "PR-Übersicht, Mergen". */
  purpose: z.string().max(120),
});
export type PermissionRow = z.infer<typeof permissionRowSchema>;

// GET /api/github/permissions, POST /api/github/permissions/check -> report
export const githubPermissionReportSchema = z.strictObject({
  tokenKind: z.enum(['fine_grained', 'classic', 'unknown']),
  checkedAt: z.iso.datetime().nullable(),
  /** Repo the probe calls went to (null: no repo tracked yet). */
  probeRepo: repoFullNameSchema.nullable(),
  expiresAt: z.iso.datetime().nullable(),
  /** Classic tokens: scopes from X-OAuth-Scopes. */
  scopes: z.array(z.string().max(60)).max(50),
  rows: z.array(permissionRowSchema),
  /** German warnings, e.g. "Klassisches Token mit repo: Zugriff auf alle Repos". */
  warnings: z.array(z.string().max(300)).max(20),
});
export type GithubPermissionReport = z.infer<typeof githubPermissionReportSchema>;

// ---- pull requests ----------------------------------------------------------------

export const reviewStateSchema = z.enum(['approved', 'changes_requested', 'pending', 'none']);

export const pullSummarySchema = z.strictObject({
  repoId: idSchema,
  repoFullName: repoFullNameSchema,
  number: z.number().int().positive(),
  /** Foreign text: shown as text only. */
  title: z.string().max(300),
  author: z.string().max(100),
  headRef: z.string().max(255),
  baseRef: z.string().max(255),
  headSha: shaSchema,
  draft: z.boolean(),
  createdAt: z.iso.datetime(),
  htmlUrl: z.url({ protocol: /^https$/ }),
  ci: ciStatusSchema,
  review: reviewStateSchema,
  /** GitHub's mergeable flag (null: still computing). */
  mergeable: z.boolean().nullable(),
  conflict: z.boolean(),
  writeEnabled: z.boolean(),
  /** All merge rules hold (write on, CI green, mergeable, not draft). */
  canMerge: z.boolean(),
  /** German reason why merging is not offered, else null. */
  mergeBlock: z.string().max(200).nullable(),
});
export type PullSummary = z.infer<typeof pullSummarySchema>;

// GET /api/github/pulls
export const pullListResponseSchema = z.strictObject({
  pulls: z.array(pullSummarySchema),
  /** Repos whose PRs could not be read, with a short German reason. */
  errors: z.array(
    z.strictObject({ repoFullName: repoFullNameSchema, reason: z.string().max(200) }),
  ),
});

// POST /api/github/repos/:id/pulls/:number/merge (step-up) -> { merged, sha }
export const pullMergeResponseSchema = z.strictObject({
  merged: z.boolean(),
  sha: shaSchema.nullable(),
});
// POST /api/github/repos/:id/pulls/:number/update-branch -> ok
// POST /api/github/repos/:id/pulls/:number/close -> ok

// ---- actions -------------------------------------------------------------------------

export const workflowRunSummarySchema = z.strictObject({
  id: z.number().int().positive(),
  runNumber: z.number().int().nonnegative(),
  name: z.string().max(200),
  workflowId: z.number().int().positive(),
  branch: z.string().max(255),
  sha: shaSchema,
  event: z.string().max(60),
  status: z.string().max(40),
  conclusion: z.string().max(40).nullable(),
  ci: ciStatusSchema,
  createdAt: z.iso.datetime(),
  htmlUrl: z.url({ protocol: /^https$/ }),
});
export type WorkflowRunSummary = z.infer<typeof workflowRunSummarySchema>;

// GET /api/github/repos/:id/runs
export const runListResponseSchema = z.strictObject({ runs: z.array(workflowRunSummarySchema) });

export const jobSummarySchema = z.strictObject({
  id: z.number().int().positive(),
  name: z.string().max(200),
  status: z.string().max(40),
  conclusion: z.string().max(40).nullable(),
  ci: ciStatusSchema,
  startedAt: z.iso.datetime().nullable(),
  completedAt: z.iso.datetime().nullable(),
  steps: z.array(z.strictObject({ name: z.string().max(200), ci: ciStatusSchema })).max(200),
});
export type JobSummary = z.infer<typeof jobSummarySchema>;

// GET /api/github/repos/:id/runs/:runId/jobs
export const jobListResponseSchema = z.strictObject({ jobs: z.array(jobSummarySchema) });

/** Lines of a job log shown at most (tail). */
export const JOB_LOG_LINES = 300;
// GET /api/github/repos/:id/jobs/:jobId/log -> last 300 lines, secrets redacted
export const jobLogResponseSchema = z.strictObject({
  lines: z.array(z.string().max(4000)).max(JOB_LOG_LINES),
  truncated: z.boolean(),
});

// POST /api/github/repos/:id/runs/:runId/rerun-failed -> ok

export const workflowInputTypeSchema = z.enum([
  'string',
  'boolean',
  'choice',
  'number',
  'environment',
]);
export const workflowInputSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/),
  type: workflowInputTypeSchema,
  description: z.string().max(300),
  required: z.boolean(),
  default: z.union([z.string().max(500), z.boolean(), z.number()]).nullable(),
  options: z.array(z.string().max(200)).max(100),
});
export type WorkflowInput = z.infer<typeof workflowInputSchema>;

export const workflowSummarySchema = z.strictObject({
  id: z.number().int().positive(),
  name: z.string().max(200),
  path: z.string().max(200),
  state: z.string().max(40),
  /** Has `on: workflow_dispatch` (can be started from the core). */
  dispatch: z.boolean(),
  inputs: z.array(workflowInputSchema).max(25),
});
export type WorkflowSummary = z.infer<typeof workflowSummarySchema>;

// GET /api/github/repos/:id/workflows
export const workflowListResponseSchema = z.strictObject({
  workflows: z.array(workflowSummarySchema),
});

// POST /api/github/repos/:id/workflows/:workflowId/dispatch -> ok
export const workflowDispatchRequestSchema = z.strictObject({
  ref: branchSchema,
  inputs: z
    .record(
      z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]{0,99}$/),
      z.union([z.string().max(500), z.boolean(), z.number().finite()]),
    )
    .default({})
    .refine((r) => Object.keys(r).length <= 25, { message: 'too many inputs' }),
});

// ---- releases ----------------------------------------------------------------------

export const releaseTagSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  .refine((t) => !t.includes('..') && !t.endsWith('.lock'), { message: 'invalid tag' });

export const releaseSummarySchema = z.strictObject({
  id: z.number().int().positive(),
  tag: releaseTagSchema,
  name: z.string().max(200),
  sha: shaSchema.nullable(),
  createdAt: z.iso.datetime(),
  htmlUrl: z.url({ protocol: /^https$/ }),
  draft: z.boolean(),
  prerelease: z.boolean(),
  /** Deploy targets of the repo where this release runs now. */
  liveOn: z.array(idSchema),
});
export type ReleaseSummary = z.infer<typeof releaseSummarySchema>;

// GET /api/github/repos/:id/releases
export const releaseListResponseSchema = z.strictObject({
  releases: z.array(releaseSummarySchema),
  /** Tag a new release would get today (vJJJJ.MM.TT-N). */
  nextTag: releaseTagSchema,
});

// POST /api/github/repos/:id/releases { targetId } (step-up): release of the LIVE commit
export const releaseCreateRequestSchema = z.strictObject({ targetId: idSchema });
export const releaseResponseSchema = z.strictObject({ release: releaseSummarySchema });

// POST /api/github/targets/:id/release-deploy { tag } (step-up) -> 202 { deploy }
// A failed release deploy goes back to the commit that was LIVE before.
export const releaseDeployRequestSchema = z.strictObject({ tag: releaseTagSchema });

// ---- per-repo options (M25: deploy status, issues, update PRs, previews) -------------

export const updateLevelSchema = z.enum(['off', 'patch', 'minor', 'major']);
export type UpdateLevel = z.infer<typeof updateLevelSchema>;

export const repoOptionsSchema = z.strictObject({
  /** Commit status homelab/<server> and a GitHub deployment per deploy (needs write access). */
  deployStatus: z.boolean().default(true),
  /** "Meldung als Issue": failed deploy or CRIT of a deployed container opens an issue. */
  issues: z.boolean().default(false),
  /** Without server names in issues ("Ziel 1" instead). */
  pseudonymize: z.boolean().default(true),
  /** Update PRs for newer image versions in compose.yml (Renovate light). */
  updates: updateLevelSchema.default('off'),
  /** Server for preview deploys of PRs (null: no previews). */
  previewServerId: z.string().min(1).max(64).nullable().default(null),
  /** Post the preview link as PR comment. */
  previewComment: z.boolean().default(false),
});
export type RepoOptions = z.infer<typeof repoOptionsSchema>;

// GET /api/github/repos/:id/options -> RepoOptions; PUT (same body) -> RepoOptions
export const repoOptionsRequestSchema = repoOptionsSchema;

// ---- update PRs ------------------------------------------------------------------------

export const imageUpdateSchema = z.strictObject({
  image: z.string().max(200),
  from: z.string().max(128),
  to: z.string().max(128),
  kind: z.enum(['patch', 'minor', 'major']),
  /** Open PR for this update (null: not opened, e.g. the limit of 5 is reached). */
  pull: z.number().int().positive().nullable(),
  branch: z.string().max(200).nullable(),
});
export type ImageUpdate = z.infer<typeof imageUpdateSchema>;

// GET /api/github/repos/:id/updates -> last scan; POST /api/github/repos/:id/updates/scan
export const updateScanResponseSchema = z.strictObject({
  scannedAt: z.iso.datetime().nullable(),
  file: z.string().max(40).nullable(),
  updates: z.array(imageUpdateSchema).max(50),
  /** Short German note, e.g. "Kein compose.yml im Repo". */
  note: z.string().max(200).nullable(),
});
export type UpdateScan = z.infer<typeof updateScanResponseSchema>;

/** At most this many open update PRs per repo. */
export const MAX_UPDATE_PRS = 5;

// ---- previews ----------------------------------------------------------------------------

export const previewStatusSchema = z.enum(['deploying', 'running', 'failed', 'removing']);
export const previewSchema = z.strictObject({
  id: idSchema,
  repoId: idSchema,
  pull: z.number().int().positive(),
  branch: z.string().max(255),
  sha: shaSchema,
  serverId: z.string().max(64),
  serverName: z.string().max(100),
  project: z.string().max(40),
  port: z.number().int(),
  /** http://<tailnet ip>:<port>, null while the server has no tailnet address. */
  url: z.string().max(200).nullable(),
  status: previewStatusSchema,
  summary: z.string().max(200).nullable(),
  createdAt: z.iso.datetime(),
  /** Removed automatically at the latest then (7 days). */
  expiresAt: z.iso.datetime(),
});
export type Preview = z.infer<typeof previewSchema>;

/** A preview lives at most this long. */
export const PREVIEW_TTL_MS = 7 * 24 * 60 * 60_000;

// GET /api/github/previews -> { previews }
export const previewListResponseSchema = z.strictObject({ previews: z.array(previewSchema) });
// POST /api/github/repos/:id/pulls/:number/preview -> { preview }; DELETE /api/github/previews/:id
export const previewResponseSchema = z.strictObject({ preview: previewSchema });

// ---- "Push aus dem CI" (/api/github/notify) ---------------------------------------------

// GET /api/github/notify/settings; PUT { enabled } (step-up)
export const githubNotifySettingsSchema = z.strictObject({
  enabled: z.boolean(),
  secretSet: z.boolean(),
});
export const githubNotifySettingsRequestSchema = z.strictObject({ enabled: z.boolean() });
// POST /api/github/notify/secret (step-up) -> the new secret, shown once
export const githubNotifySecretResponseSchema = z.strictObject({
  secret: z.string().min(32).max(128),
});

/**
 * POST /api/github/notify (no session; tailnet only; HMAC):
 *   header x-hz-timestamp: unix seconds (within 300 s)
 *   header x-hz-signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<repo>")>
 *   body { repo: "owner/name" }
 * Only a hint "poll this repo now"; nothing from the request is trusted.
 * -> 202 { ok: true }; 401 on a bad signature; 404 module off or notify off.
 */
export const githubNotifyRequestSchema = z.strictObject({ repo: repoFullNameSchema });
export const NOTIFY_MAX_SKEW_S = 300;

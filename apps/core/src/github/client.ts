import { z } from 'zod';
import {
  branchSchema,
  isHzBranchRef,
  matchGithubCall,
  repoFullNameSchema,
  shaSchema,
  type CiStatus,
  type GithubMethod,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { clockTime } from '../format.js';

/**
 * Minimal GitHub REST client over fetch (SPEC 7). The token is only ever put
 * into the Authorization header of requests to the configured API base URL;
 * it never appears in errors, logs or return values. Responses are reduced to
 * the few fields the core needs and cached with their ETag, so polling uses
 * conditional requests (304 does not count against the rate limit).
 */

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export const GITHUB_API = 'https://api.github.com';
const TIMEOUT_MS = 15_000;
const MAX_BODY_CHARS = 5 * 1024 * 1024;

/** Reads the body as text and aborts once it exceeds `max` bytes (checked before reading). */
async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('too large');
  }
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
      throw new Error('too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const MAX_REPO_PAGES = 10;
/** Without a reset header, wait this long after a rate-limit answer. */
const DEFAULT_BACKOFF_MS = 60_000;
export const COMMITS_PER_BRANCH = 30;

export type GithubErrorKind =
  | 'no_token'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'network'
  | 'server'
  | 'invalid'
  /** The request is not in GITHUB_CALLS (refused locally, nothing was sent). */
  | 'not_allowed'
  /** Writing call for a repo without write access (refused locally). */
  | 'write_disabled'
  /** 405/409 on a writing call (e.g. not mergeable, head moved). */
  | 'conflict';

/** Expected failure with a short German reason (safe to show and store). */
export class GithubError extends Error {
  constructor(
    public readonly kind: GithubErrorKind,
    public readonly reason: string,
  ) {
    super(kind);
    this.name = 'GithubError';
  }
}

export interface EtagStore {
  get(url: string): { etag: string; data: unknown } | undefined;
  set(url: string, etag: string, data: unknown): void;
}

export interface RepoInfo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  /** Merge methods the repo allows (M25: merge "wie im Repo eingestellt"). */
  mergeMethods?: ('merge' | 'squash' | 'rebase')[];
}

export interface RawCommit {
  sha: string;
  message: string;
  author: string;
  at: string;
}

export interface WorkflowRun {
  id: number;
  workflowId: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
}

export interface RateInfo {
  remaining: number | null;
  /** Epoch ms of the next reset. */
  resetAt: number | null;
  /** Requests are held back until then (rate limit hit). */
  blockedUntil: number | null;
}

// ---- response schemas (GitHub returns many more fields; zod strips them) -------

const userSchema = z.object({ login: z.string().min(1).max(100) });

const repoSchema = z.object({
  full_name: repoFullNameSchema,
  private: z.boolean(),
  default_branch: branchSchema,
  allow_merge_commit: z.boolean().nullish(),
  allow_squash_merge: z.boolean().nullish(),
  allow_rebase_merge: z.boolean().nullish(),
});

const commitItemSchema = z.object({
  sha: shaSchema,
  commit: z.object({
    message: z.string(),
    author: z.object({ name: z.string().nullish(), date: z.string().nullish() }).nullish(),
    committer: z.object({ date: z.string().nullish() }).nullish(),
  }),
  author: z.object({ login: z.string() }).nullish(),
});

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({
      id: z.number(),
      workflow_id: z.number(),
      head_sha: z.string(),
      status: z.string().nullish(),
      conclusion: z.string().nullish(),
      created_at: z.string(),
    }),
  ),
});

function firstLine(message: string): string {
  const line = (message.split('\n')[0] ?? '').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

function isoOr(date: string | null | undefined, fallback: string): string {
  const ms = date ? Date.parse(date) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

export function reduceCommit(c: z.infer<typeof commitItemSchema>): RawCommit {
  const author = (c.commit.author?.name ?? c.author?.login ?? '').trim().slice(0, 100);
  return {
    sha: c.sha,
    message: firstLine(c.commit.message),
    author,
    at: isoOr(c.commit.committer?.date ?? c.commit.author?.date, new Date(0).toISOString()),
  };
}

const IGNORED_CONCLUSIONS = new Set(['neutral', 'skipped', 'stale']);

/**
 * CI status of one commit from its workflow runs: the latest run per workflow
 * counts. Any failure (failure, cancelled, timed_out, action_required,
 * startup_failure) is crit, else anything running is busy, else success is
 * ok. No runs (or only skipped/neutral) is off.
 */
export function ciOf(runs: readonly WorkflowRun[]): CiStatus {
  const latest = new Map<number, WorkflowRun>();
  for (const r of runs) {
    const prev = latest.get(r.workflowId);
    if (!prev || r.createdAt > prev.createdAt || (r.createdAt === prev.createdAt && r.id > prev.id))
      latest.set(r.workflowId, r);
  }
  let busy = false;
  let ok = false;
  for (const r of latest.values()) {
    if (r.status !== 'completed') {
      // queued, in_progress, waiting, requested, pending (and unknown states).
      busy = true;
      continue;
    }
    if (r.conclusion === 'success') ok = true;
    else if (r.conclusion !== null && IGNORED_CONCLUSIONS.has(r.conclusion)) continue;
    else return 'crit';
  }
  if (busy) return 'busy';
  return ok ? 'ok' : 'off';
}

/** CI status per head sha from a list of runs. */
export function ciBySha(runs: readonly WorkflowRun[]): Map<string, CiStatus> {
  const bySha = new Map<string, WorkflowRun[]>();
  for (const r of runs) {
    const list = bySha.get(r.headSha) ?? [];
    list.push(r);
    bySha.set(r.headSha, list);
  }
  const out = new Map<string, CiStatus>();
  for (const [sha, list] of bySha) out.set(sha, ciOf(list));
  return out;
}

export interface GithubClientDeps {
  token: () => string | null;
  etags: EtagStore;
  now: Clock;
  fetch?: FetchLike;
  baseUrl?: string;
  /** Write access of a repo (M25). Without it every writing call is refused locally. */
  writeAllowed?: (fullName: string) => boolean;
  /** A writing call answered 403: which permission GitHub wants (X-Accepted-GitHub-Permissions). */
  onWriteForbidden?: (callId: string, accepted: string | null) => void;
}

/** What GitHub tells about the token on GET /user. */
export interface TokenInfo {
  /** Classic tokens only (X-OAuth-Scopes); null for fine-grained tokens. */
  scopes: string[] | null;
  /** Epoch ms from github-authentication-token-expiration, null without expiry. */
  expiresAt: number | null;
}

/** Hosts a job log download may be redirected to (signed URL, sent without token). */
const LOG_HOSTS = [/\.actions\.githubusercontent\.com$/, /\.blob\.core\.windows\.net$/];
const LOG_TAIL_BYTES = 1024 * 1024;

/** "2026-12-31 12:00:00 UTC" or "… +0100" -> epoch ms. */
export function parseTokenExpiry(value: string | null): number | null {
  if (!value) return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})\s*(UTC|[+-]\d{2}:?\d{2})?$/.exec(
    value.trim(),
  );
  if (!m) return null;
  let zone = m[3] ?? 'UTC';
  if (zone === 'UTC') zone = 'Z';
  else if (!zone.includes(':')) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isFinite(ms) ? ms : null;
}

/** Owner/name of a /repos/{owner}/{repo}/… path. */
function repoOfPath(path: string): string | null {
  const m = /^\/repos\/([^/]+)\/([^/?]+)/.exec(path);
  return m ? `${decodeURIComponent(m[1] ?? '')}/${decodeURIComponent(m[2] ?? '')}` : null;
}

/** Keeps the last `max` bytes of a body (logs can be large). */
async function readTail(res: Response, max: number): Promise<{ text: string; cut: boolean }> {
  if (!res.body) return { text: '', cut: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    while (size > max && chunks.length > 1) {
      size -= chunks[0]?.byteLength ?? 0;
      chunks.shift();
      cut = true;
    }
  }
  let buf = Buffer.concat(chunks);
  if (buf.length > max) {
    buf = buf.subarray(buf.length - max);
    cut = true;
  }
  return { text: buf.toString('utf8'), cut };
}

export interface SendOptions {
  /** Use and store ETags (GET only). */
  etag?: boolean;
  token?: string;
  body?: Record<string, unknown>;
  /** Accepted success codes (default 200). */
  ok?: readonly number[];
}

export function repoPath(fullName: string): string {
  const [owner = '', name = ''] = fullName.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export function repoApiPrefix(fullName: string): string {
  return repoPath(fullName);
}

export class GithubClient {
  private readonly base: string;
  private readonly fetchImpl: FetchLike;
  readonly rate: RateInfo = { remaining: null, resetAt: null, blockedUntil: null };
  /** From the last GET /user. */
  tokenInfo: TokenInfo = { scopes: null, expiresAt: null };

  constructor(private readonly deps: GithubClientDeps) {
    this.base = (deps.baseUrl ?? GITHUB_API).replace(/\/+$/, '');
    this.fetchImpl = deps.fetch ?? fetch;
  }

  /** Short German reason while rate-limited, else null. */
  rateLimitReason(): string | null {
    const until = this.rate.blockedUntil;
    if (until === null || until <= this.deps.now()) return null;
    return `Rate-Limit bis ${clockTime(until)}`;
  }

  /** Token check: GET /user. Returns the login. */
  async user(tokenOverride?: string): Promise<string> {
    const data = await this.get('/user', (j) => userSchema.parse(j).login, {
      etag: false,
      ...(tokenOverride !== undefined ? { token: tokenOverride } : {}),
    });
    return data;
  }

  /** Repos the token can see (owner, collaborator, organization member). */
  async repos(): Promise<RepoInfo[]> {
    const out: RepoInfo[] = [];
    for (let page = 1; page <= MAX_REPO_PAGES; page++) {
      const list = await this.get(
        `/user/repos?per_page=100&sort=full_name&page=${page}`,
        (j) => {
          const items = z.array(z.unknown()).parse(j);
          const repos: RepoInfo[] = [];
          for (const item of items) {
            const r = repoSchema.safeParse(item);
            if (r.success) repos.push(toRepoInfo(r.data));
          }
          return { repos, count: items.length };
        },
        { etag: true },
      );
      out.push(...list.repos);
      if (list.count < 100) break;
    }
    return out;
  }

  async repo(fullName: string): Promise<RepoInfo> {
    return this.get(repoPath(fullName), (j) => toRepoInfo(repoSchema.parse(j)), { etag: true });
  }

  /** Last 30 commits of a branch, newest first. */
  async commits(fullName: string, branch: string): Promise<RawCommit[]> {
    return this.get(
      `${repoPath(fullName)}/commits?sha=${encodeURIComponent(branch)}&per_page=${COMMITS_PER_BRANCH}`,
      (j) => z.array(commitItemSchema).parse(j).slice(0, COMMITS_PER_BRANCH).map(reduceCommit),
      { etag: true },
    );
  }

  /** Recent workflow runs of a branch (one request gives the CI of all its recent commits). */
  async branchRuns(fullName: string, branch: string): Promise<WorkflowRun[]> {
    return this.get(
      `${repoPath(fullName)}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100`,
      reduceRuns,
      { etag: true },
    );
  }

  /** CI status of one commit (latest run per workflow for head_sha). */
  async ciForSha(fullName: string, sha: string): Promise<CiStatus> {
    const runs = await this.get(
      `${repoPath(fullName)}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`,
      reduceRuns,
      // One URL per sha: an ETag row per deploy would only grow the table.
      { etag: false },
    );
    return ciOf(runs.filter((r) => r.headSha === sha));
  }

  /** GET through the allowlist (kept for the M5 callers). */
  private get<T>(
    path: string,
    reduce: (json: unknown) => T,
    opts: { etag: boolean; token?: string },
  ): Promise<T> {
    return this.send('GET', path, reduce, opts);
  }

  /**
   * The only way a request leaves the core: method + path must match
   * GITHUB_CALLS, writing calls need write access for the repo, refs are only
   * created below refs/heads/hz/. Redirects are never followed.
   */
  async send<T>(
    method: GithubMethod,
    path: string,
    reduce: (json: unknown) => T,
    opts: SendOptions = {},
  ): Promise<T> {
    const cached = opts.etag && method === 'GET' ? this.deps.etags.get(path) : undefined;
    const res = await this.raw(method, path, opts);
    if (res.status === 304 && cached) {
      await res.body?.cancel().catch(() => undefined);
      return cached.data as T;
    }
    if (!(opts.ok ?? [200]).includes(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      throw this.statusError(res, method !== 'GET');
    }
    let json: unknown;
    try {
      const text = await readCapped(res, MAX_BODY_CHARS);
      json = text === '' ? null : JSON.parse(text);
    } catch {
      throw new GithubError('invalid', 'Unerwartete Antwort von GitHub');
    }
    let data: T;
    try {
      data = reduce(json);
    } catch {
      throw new GithubError('invalid', 'Unerwartete Antwort von GitHub');
    }
    const etag = res.headers.get('etag');
    if (opts.etag && method === 'GET' && etag && etag.length <= 200)
      this.deps.etags.set(path, etag, data);
    return data;
  }

  /** Checks the allowlist and sends; returns the raw response (status not checked). */
  private async raw(
    method: GithubMethod,
    path: string,
    opts: SendOptions & { redirect?: 'error' | 'manual' },
  ): Promise<Response> {
    const pathname = path.split('?')[0] ?? '';
    const def = matchGithubCall(method, pathname);
    if (!def) throw new GithubError('not_allowed', 'Aufruf nicht erlaubt');
    if (def.write) {
      const repo = repoOfPath(pathname);
      if (repo === null || this.deps.writeAllowed?.(repo) !== true)
        throw new GithubError('write_disabled', 'Schreibzugriff für dieses Repo ist aus');
      if (def.id === 'ref.create') {
        const ref = opts.body?.ref;
        if (typeof ref !== 'string' || !isHzBranchRef(ref) || 'force' in (opts.body ?? {}))
          throw new GithubError('not_allowed', 'Nur Branches unter hz/ erlaubt');
      }
    }
    const token = opts.token ?? this.deps.token();
    if (!token) throw new GithubError('no_token', 'Kein Token gesetzt');
    const limited = this.rateLimitReason();
    if (limited) throw new GithubError('rate_limited', limited);

    const cached = opts.etag && method === 'GET' ? this.deps.etags.get(path) : undefined;
    const headers: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'homelab-zentrale',
      authorization: `Bearer ${token}`,
    };
    if (cached) headers['if-none-match'] = cached.etag;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';

    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers,
        redirect: opts.redirect ?? 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
    } catch {
      // The fetch error may carry the URL or headers; only a fixed text leaves here.
      throw new GithubError('network', 'GitHub nicht erreichbar');
    }
    this.readRate(res);
    if (def.id === 'user' && res.status === 200) {
      const scopes = res.headers.get('x-oauth-scopes');
      this.tokenInfo = {
        scopes:
          scopes === null
            ? null
            : scopes
                .split(',')
                .map((x) => x.trim())
                .filter((x) => /^[a-z:_]{1,60}$/.test(x))
                .slice(0, 50),
        expiresAt: parseTokenExpiry(res.headers.get('github-authentication-token-expiration')),
      };
    }
    if (def.write && res.status === 403 && this.rateLimitReason() === null) {
      const accepted = res.headers.get('x-accepted-github-permissions');
      this.deps.onWriteForbidden?.(def.id, accepted && accepted.length < 300 ? accepted : null);
    }
    return res;
  }

  /** HTTP status of a probe GET (no body is read; 0 on network errors). */
  async probe(path: string): Promise<number> {
    let res: Response;
    try {
      res = await this.raw('GET', path, {});
    } catch (err) {
      if (err instanceof GithubError && err.kind === 'network') return 0;
      throw err;
    }
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  }

  /**
   * Job log: api.github.com answers with a redirect to a signed download URL.
   * The redirect is not followed automatically: its target must be one of the
   * known log hosts, and it is fetched without the token. Only the tail is kept.
   */
  async jobLog(fullName: string, jobId: number): Promise<{ text: string; cut: boolean }> {
    const res = await this.raw('GET', `${repoPath(fullName)}/actions/jobs/${jobId}/logs`, {
      redirect: 'manual',
    });
    if (res.status === 200) return readTail(res, LOG_TAIL_BYTES);
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 302 && res.status !== 301) throw this.statusError(res, false);
    let target: URL;
    try {
      target = new URL(res.headers.get('location') ?? '');
    } catch {
      throw new GithubError('invalid', 'Unerwartete Antwort von GitHub');
    }
    if (
      target.protocol !== 'https:' ||
      target.port !== '' ||
      target.username !== '' ||
      target.password !== '' ||
      !LOG_HOSTS.some((re) => re.test(target.hostname))
    )
      throw new GithubError('invalid', 'Log-Adresse nicht erlaubt');
    let logRes: Response;
    try {
      logRes = await this.fetchImpl(target.href, {
        method: 'GET',
        headers: { 'user-agent': 'homelab-zentrale' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new GithubError('network', 'Log nicht erreichbar');
    }
    if (logRes.status !== 200) {
      await logRes.body?.cancel().catch(() => undefined);
      throw new GithubError('not_found', 'Log nicht mehr vorhanden');
    }
    return readTail(logRes, LOG_TAIL_BYTES);
  }

  private readRate(res: Response): void {
    const remaining = Number.parseInt(res.headers.get('x-ratelimit-remaining') ?? '', 10);
    const reset = Number.parseInt(res.headers.get('x-ratelimit-reset') ?? '', 10);
    if (Number.isFinite(remaining)) this.rate.remaining = remaining;
    if (Number.isFinite(reset)) this.rate.resetAt = reset * 1000;
    const now = this.deps.now();
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    const limitedAnswer =
      (res.status === 403 || res.status === 429) &&
      (remaining === 0 || Number.isFinite(retryAfter) || res.status === 429);
    if (limitedAnswer || (res.status === 200 && remaining === 0)) {
      let until = Number.isFinite(retryAfter) ? now + retryAfter * 1000 : null;
      if (until === null && remaining === 0 && Number.isFinite(reset)) until = reset * 1000;
      if (until === null || until <= now) until = now + DEFAULT_BACKOFF_MS;
      this.rate.blockedUntil = until;
    } else if (this.rate.blockedUntil !== null && this.rate.blockedUntil <= now) {
      this.rate.blockedUntil = null;
    }
  }

  private statusError(res: Response, write = false): GithubError {
    const limited = this.rateLimitReason();
    if (limited) return new GithubError('rate_limited', limited);
    if (write && (res.status === 405 || res.status === 409))
      return new GithubError('conflict', 'GitHub lehnt ab: Stand hat sich geändert');
    if (write && res.status === 422)
      return new GithubError('invalid', 'GitHub lehnt die Anfrage ab (HTTP 422)');
    if (write && res.status === 403)
      return new GithubError('forbidden', 'Token fehlt das Schreibrecht dafür');
    switch (res.status) {
      case 401:
        return new GithubError('unauthorized', 'Token ungültig oder abgelaufen');
      case 403:
        return new GithubError('forbidden', 'Keine Berechtigung, Token-Rechte prüfen');
      case 404:
      case 422:
        return new GithubError('not_found', 'Repo oder Branch nicht gefunden');
      default:
        return res.status >= 500
          ? new GithubError('server', `GitHub-Fehler (HTTP ${res.status})`)
          : new GithubError('invalid', `Unerwartete Antwort von GitHub (HTTP ${res.status})`);
    }
  }
}

function toRepoInfo(r: z.infer<typeof repoSchema>): RepoInfo {
  const mergeMethods: ('merge' | 'squash' | 'rebase')[] = [];
  if (r.allow_merge_commit !== false) mergeMethods.push('merge');
  if (r.allow_squash_merge !== false) mergeMethods.push('squash');
  if (r.allow_rebase_merge !== false) mergeMethods.push('rebase');
  return {
    fullName: r.full_name,
    private: r.private,
    defaultBranch: r.default_branch,
    mergeMethods,
  };
}

function reduceRuns(j: unknown): WorkflowRun[] {
  return runsSchema.parse(j).workflow_runs.map((r) => ({
    id: r.id,
    workflowId: r.workflow_id,
    headSha: r.head_sha,
    status: r.status ?? '',
    conclusion: r.conclusion ?? null,
    createdAt: r.created_at,
  }));
}

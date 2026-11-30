import { containers } from '../src/db/schema.js';
import type { WsClient } from './agent-helpers.js';
import { stepUp } from './agent-helpers.js';
import {
  addRepo,
  addTarget,
  deployDone,
  deployRequest,
  nextSha,
  withGithub,
  type FakeGithub,
  type GithubSetup,
} from './github-helpers.js';

export interface FakePull {
  number: number;
  title: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  draft: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  state: 'open' | 'closed';
  reviews: { user: string; state: string }[];
  merged: boolean;
  /** Head repo of a fork PR (default: the repo itself). */
  fork?: string;
}

export interface FakeJob {
  id: number;
  runId: number;
  name: string;
  status: string;
  conclusion: string | null;
  log: string;
}

export interface FakeWorkflow {
  id: number;
  name: string;
  path: string;
  yaml: string;
}

export interface FakeRelease {
  id: number;
  tag: string;
  createdAt: string;
}

/** Writing permissions the fake token lacks (403 + X-Accepted-GitHub-Permissions). */
export type WriteDenied = Set<string>;

/**
 * M25 part of the GitHub fake: pull requests, jobs and logs, workflows,
 * releases and tags, and all writing endpoints of GITHUB_CALLS. Installed as
 * FakeGithub.handler; per repo (one repo is enough for the tests).
 */
export class M25Fake {
  readonly pulls = new Map<string, FakePull[]>();
  readonly jobs: FakeJob[] = [];
  readonly workflows = new Map<string, FakeWorkflow[]>();
  readonly releases = new Map<string, FakeRelease[]>();
  readonly tags = new Map<string, Map<string, string>>();
  readonly writeDenied: WriteDenied = new Set();
  /** Status of GET probes by path suffix (e.g. '/actions/permissions' -> 403). */
  readonly probe = new Map<string, number>();
  readonly dispatches: { workflowId: number; body: unknown }[] = [];
  readonly reruns: number[] = [];
  /** compose.yml per repo (default branch) and files written to hz/ branches. */
  readonly compose = new Map<string, { name: string; text: string }>();
  readonly branches = new Map<string, string>();
  readonly written: { branch: string; path: string; text: string }[] = [];
  readonly issues: {
    number: number;
    title: string;
    body: string;
    state: string;
    comments: string[];
  }[] = [];
  readonly deployments: { id: number; ref: string; environment: string; statuses: string[] }[] = [];
  readonly statuses: { sha: string; state: string; context: string; description: string }[] = [];
  /** Image tags at the fake registries by repository path (library/nginx, owner/app). */
  readonly registry = new Map<string, string[]>();
  readonly prComments: { number: number; body: string }[] = [];
  private nextId = 500;
  /** Where the log redirect points (tests change it to a foreign host). */
  logLocation = (jobId: number): string =>
    `https://pipelines.actions.githubusercontent.com/logs/${jobId}?sig=abc`;
  private releaseId = 100;

  constructor(private readonly gh: FakeGithub) {
    gh.handler = (method, u, body) => this.route(method, u, body);
    gh.logHost = (u) => {
      const id = Number(/\/logs\/(\d+)/.exec(u.pathname)?.[1] ?? '0');
      const job = this.jobs.find((j) => j.id === id);
      return job
        ? new Response(job.log, { status: 200, headers: { 'content-type': 'text/plain' } })
        : new Response('gone', { status: 404 });
    };
    gh.registryHost = (u, headers) => {
      const j = (status: number, b: unknown): Response =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (u.pathname === '/token') {
        if (headers.authorization) return j(400, { message: 'no credentials expected' });
        return j(200, { token: 'registry-token' });
      }
      const m = /^\/v2\/(.+)\/tags\/list$/.exec(u.pathname);
      const tags = m ? this.registry.get(m[1] ?? '') : undefined;
      if (headers.authorization !== 'Bearer registry-token' || !tags) return j(404, {});
      return j(200, { name: m?.[1], tags });
    };
  }

  addPull(repo: string, p: Partial<FakePull> & { number: number }): FakePull {
    const pull: FakePull = {
      title: `PR ${p.number}`,
      headRef: `feature-${p.number}`,
      headSha: nextSha(`pr-${p.number}`),
      baseRef: 'main',
      draft: false,
      mergeable: true,
      mergeableState: 'clean',
      state: 'open',
      reviews: [],
      merged: false,
      ...p,
    };
    const list = this.pulls.get(repo.toLowerCase()) ?? [];
    list.push(pull);
    this.pulls.set(repo.toLowerCase(), list);
    return pull;
  }

  tag(repo: string, tag: string, sha: string): void {
    const m = this.tags.get(repo.toLowerCase()) ?? new Map<string, string>();
    m.set(tag, sha);
    this.tags.set(repo.toLowerCase(), m);
  }

  release(repo: string, tag: string, sha: string): FakeRelease {
    this.tag(repo, tag, sha);
    const r = { id: (this.releaseId += 1), tag, createdAt: new Date().toISOString() };
    const list = this.releases.get(repo.toLowerCase()) ?? [];
    list.unshift(r);
    this.releases.set(repo.toLowerCase(), list);
    return r;
  }

  private denied(perm: string) {
    return {
      status: 403,
      body: { message: 'Resource not accessible by personal access token' },
      headers: { 'x-accepted-github-permissions': `${perm}=write` },
    };
  }

  private route(
    method: string,
    u: URL,
    body: unknown,
  ): { status: number; body?: unknown; headers?: Record<string, string> } | null {
    const m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(u.pathname);
    if (!m) return null;
    const repo =
      `${decodeURIComponent(m[1] ?? '')}/${decodeURIComponent(m[2] ?? '')}`.toLowerCase();
    const rest = m[3] ?? '';
    for (const [suffix, status] of this.probe) {
      if (method === 'GET' && rest === suffix) return { status, body: [] };
    }
    const pulls = this.pulls.get(repo) ?? [];
    const pullJson = (p: FakePull) => ({
      number: p.number,
      title: p.title,
      user: { login: 'friend' },
      head: { ref: p.headRef, sha: p.headSha, repo: { full_name: p.fork ?? repo } },
      base: { ref: p.baseRef },
      draft: p.draft,
      created_at: '2026-11-28T10:00:00Z',
      html_url: `https://github.com/${repo}/pull/${p.number}`,
      requested_reviewers: [],
      mergeable: p.mergeable,
      mergeable_state: p.mergeableState,
      state: p.state,
    });
    if (method === 'GET' && rest === '/pulls')
      return { status: 200, body: pulls.filter((p) => p.state === 'open').map(pullJson) };
    let pm = /^\/pulls\/(\d+)(\/[a-z-]+)?$/.exec(rest);
    if (pm) {
      const pull = pulls.find((p) => p.number === Number(pm?.[1]));
      if (!pull) return { status: 404, body: { message: 'Not Found' } };
      const sub = pm[2] ?? '';
      if (method === 'GET' && sub === '') return { status: 200, body: pullJson(pull) };
      if (method === 'GET' && sub === '/reviews')
        return {
          status: 200,
          body: pull.reviews.map((r) => ({ user: { login: r.user }, state: r.state })),
        };
      if (this.writeDenied.has('pull_requests') && method !== 'GET')
        return this.denied('pull_requests');
      if (method === 'PUT' && sub === '/merge') {
        if (!pull.mergeable) return { status: 405, body: { message: 'not mergeable' } };
        pull.merged = true;
        pull.state = 'closed';
        return { status: 200, body: { merged: true, sha: nextSha('merge'), message: 'ok' } };
      }
      if (method === 'PUT' && sub === '/update-branch')
        return { status: 202, body: { message: 'ok' } };
      if (method === 'PATCH' && sub === '') {
        pull.state = 'closed';
        return { status: 200, body: pullJson(pull) };
      }
    }
    pm = /^\/actions\/runs\/(\d+)\/(jobs|rerun-failed-jobs)$/.exec(rest);
    if (pm) {
      const runId = Number(pm[1]);
      if (pm[2] === 'jobs' && method === 'GET')
        return {
          status: 200,
          body: {
            jobs: this.jobs
              .filter((j) => j.runId === runId)
              .map((j) => ({
                id: j.id,
                name: j.name,
                status: j.status,
                conclusion: j.conclusion,
                started_at: '2026-11-28T10:00:00Z',
                completed_at: null,
                steps: [{ name: 'Test', status: j.status, conclusion: j.conclusion }],
              })),
          },
        };
      if (pm[2] === 'rerun-failed-jobs' && method === 'POST') {
        if (this.writeDenied.has('actions')) return this.denied('actions');
        this.reruns.push(runId);
        for (const j of this.jobs)
          if (j.runId === runId && j.conclusion === 'failure') {
            j.status = 'queued';
            j.conclusion = null;
          }
        return { status: 201, body: {} };
      }
    }
    pm = /^\/actions\/jobs\/(\d+)\/logs$/.exec(rest);
    if (pm && method === 'GET') {
      const id = Number(pm[1]);
      if (!this.jobs.some((j) => j.id === id))
        return { status: 404, body: { message: 'Not Found' } };
      return { status: 302, headers: { location: this.logLocation(id) } };
    }
    const wfs = this.workflows.get(repo) ?? [];
    if (method === 'GET' && rest === '/actions/workflows')
      return {
        status: 200,
        body: {
          workflows: wfs.map((w) => ({ id: w.id, name: w.name, path: w.path, state: 'active' })),
        },
      };
    const cf = this.compose.get(repo);
    const cm = /^\/contents\/((?:docker-)?compose\.ya?ml)$/.exec(rest.split('?')[0] ?? '');
    if (cm && method === 'GET') {
      if (!cf || cf.name !== cm[1]) return { status: 404, body: { message: 'Not Found' } };
      return {
        status: 200,
        body: {
          content: Buffer.from(cf.text).toString('base64'),
          encoding: 'base64',
          sha: nextSha(cf.text),
        },
      };
    }
    if (cm && method === 'PUT') {
      if (this.writeDenied.has('contents')) return this.denied('contents');
      const b = body as { content: string; branch: string };
      this.written.push({
        branch: b.branch,
        path: cm[1] ?? '',
        text: Buffer.from(b.content, 'base64').toString('utf8'),
      });
      return { status: 200, body: { content: {} } };
    }
    if (method === 'GET' && rest.startsWith('/git/ref/heads/'))
      return {
        status: 200,
        body: { ref: 'refs/heads/main', object: { sha: nextSha('main-head') } },
      };
    if (rest === '/git/refs' && method === 'POST') {
      if (this.writeDenied.has('contents')) return this.denied('contents');
      const b = body as { ref: string; sha: string };
      if (this.branches.has(b.ref))
        return { status: 422, body: { message: 'Reference already exists' } };
      this.branches.set(b.ref, b.sha);
      return { status: 201, body: { ref: b.ref } };
    }
    if (rest === '/pulls' && method === 'POST') {
      if (this.writeDenied.has('pull_requests')) return this.denied('pull_requests');
      const b = body as { title: string; head: string };
      const p = this.addPull(repo, { number: (this.nextId += 1), title: b.title, headRef: b.head });
      return {
        status: 201,
        body: { number: p.number, html_url: `https://github.com/${repo}/pull/${p.number}` },
      };
    }
    pm = /^\/statuses\/([0-9a-f]{40})$/.exec(rest);
    if (pm && method === 'POST') {
      if (this.writeDenied.has('statuses')) return this.denied('statuses');
      const b = body as { state: string; context: string; description: string };
      this.statuses.push({ sha: pm[1] ?? '', ...b });
      return { status: 201, body: {} };
    }
    if (rest === '/deployments' && method === 'POST') {
      if (this.writeDenied.has('deployments')) return this.denied('deployments');
      const b = body as { ref: string; environment: string };
      const d = {
        id: (this.nextId += 1),
        ref: b.ref,
        environment: b.environment,
        statuses: [] as string[],
      };
      this.deployments.push(d);
      return { status: 201, body: { id: d.id } };
    }
    pm = /^\/deployments\/(\d+)\/statuses$/.exec(rest);
    if (pm && method === 'POST') {
      const d = this.deployments.find((x) => x.id === Number(pm?.[1]));
      if (!d) return { status: 404, body: { message: 'Not Found' } };
      d.statuses.push((body as { state: string }).state);
      return { status: 201, body: {} };
    }
    if (rest === '/issues' && method === 'POST') {
      if (this.writeDenied.has('issues')) return this.denied('issues');
      const b = body as { title: string; body: string };
      const i = {
        number: (this.nextId += 1),
        title: b.title,
        body: b.body,
        state: 'open',
        comments: [] as string[],
      };
      this.issues.push(i);
      return { status: 201, body: { number: i.number } };
    }
    pm = /^\/issues\/(\d+)(\/comments)?$/.exec(rest);
    if (pm && method !== 'GET') {
      const n = Number(pm[1]);
      const i = this.issues.find((x) => x.number === n);
      if (pm[2] && method === 'POST') {
        const text = (body as { body: string }).body;
        if (i) i.comments.push(text);
        else this.prComments.push({ number: n, body: text });
        return { status: 201, body: {} };
      }
      if (!pm[2] && method === 'PATCH' && i) {
        i.state = 'closed';
        return { status: 200, body: {} };
      }
      return { status: 404, body: { message: 'Not Found' } };
    }
    if (method === 'GET' && rest.startsWith('/contents/')) {
      const w = wfs.find((x) => `/contents/${x.path}` === rest);
      if (!w) return { status: 404, body: { message: 'Not Found' } };
      return {
        status: 200,
        body: { content: Buffer.from(w.yaml).toString('base64'), encoding: 'base64' },
      };
    }
    pm = /^\/actions\/workflows\/(\d+)\/dispatches$/.exec(rest);
    if (pm && method === 'POST') {
      if (this.writeDenied.has('actions')) return this.denied('actions');
      this.dispatches.push({ workflowId: Number(pm[1]), body });
      return { status: 204 };
    }
    if (rest === '/releases' && method === 'GET')
      return {
        status: 200,
        body: (this.releases.get(repo) ?? []).map((r) => ({
          id: r.id,
          tag_name: r.tag,
          name: r.tag,
          created_at: r.createdAt,
          html_url: `https://github.com/${repo}/releases/tag/${r.tag}`,
          draft: false,
          prerelease: false,
        })),
      };
    if (rest === '/releases' && method === 'POST') {
      if (this.writeDenied.has('contents')) return this.denied('contents');
      const b = body as { tag_name?: string; target_commitish?: string };
      if (!b.tag_name || !b.target_commitish) return { status: 422, body: { message: 'invalid' } };
      const r = this.release(repo, b.tag_name, b.target_commitish);
      return {
        status: 201,
        body: {
          id: r.id,
          tag_name: r.tag,
          name: r.tag,
          created_at: r.createdAt,
          html_url: `https://github.com/${repo}/releases/tag/${r.tag}`,
        },
      };
    }
    if (rest === '/tags' && method === 'GET')
      return {
        status: 200,
        body: [...(this.tags.get(repo) ?? new Map<string, string>())].map(([name, sha]) => ({
          name,
          commit: { sha },
        })),
      };
    return null;
  }
}

export interface M25Setup extends GithubSetup {
  m25: M25Fake;
  repoId: string;
  targetId: string;
  sha: string;
}

/** App + fake GitHub + one repo admin/blog with green head, one target deployed once. */
export async function withM25(
  clients: WsClient[],
  opts: { write?: boolean; deploy?: boolean; captureLogs?: boolean } = {},
): Promise<M25Setup> {
  const s = await withGithub(clients, {
    token: true,
    ...(opts.captureLogs ? { captureLogs: true } : {}),
  });
  const m25 = new M25Fake(s.gh);
  s.gh.addRepo('admin/blog');
  const sha = s.gh.push('admin/blog', 'Initial commit');
  s.gh.ci(sha, 'success');
  const repo = await addRepo(s, 'admin/blog');
  const tg = await addTarget(s, repo.id);
  if (opts.deploy !== false) {
    const res = await deployRequest(s, tg.id);
    if (res.statusCode !== 202) throw new Error(`deploy ${res.statusCode}`);
    await deployDone(s, tg.id);
  }
  const setup: M25Setup = { ...s, m25, repoId: repo.id, targetId: tg.id, sha };
  if (opts.write) await enableWrite(setup);
  return setup;
}

export async function enableWrite(s: GithubSetup & { repoId: string }): Promise<void> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await s.t.app.inject({
    method: 'PUT',
    url: `/api/github/repos/${s.repoId}/write`,
    headers: s.headers,
    payload: { enabled: true },
  });
  if (res.statusCode !== 200) throw new Error(`write ${res.statusCode}`);
}

/** Requests to GitHub with a writing method. */
export function writes(gh: FakeGithub): { method: string; path: string }[] {
  return gh.requests
    .filter((r) => r.method !== 'GET')
    .map((r) => ({ method: r.method, path: r.path }));
}

/** Puts (or updates) the container of the target dir as a fresh inventory would. */
export function setContainer(
  s: GithubSetup,
  state: 'running' | 'exited',
  health: 'healthy' | 'unhealthy' | 'starting' | 'none',
  dir = '/opt/homelab/apps/blog',
): void {
  const values = {
    id: `c-${s.serverId}-blog`,
    serverId: s.serverId,
    name: 'blog-web-1',
    dockerId: 'a'.repeat(12),
    image: 'blog:latest',
    composeProject: 'blog',
    composeService: 'web',
    composeDir: dir,
    state,
    health,
    infoJson: '{}',
    updatedAt: s.t.clock.t,
  };
  s.t.db.db
    .insert(containers)
    .values(values)
    .onConflictDoUpdate({ target: containers.id, set: values })
    .run();
}

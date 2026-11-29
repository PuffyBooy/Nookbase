import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { GithubError } from '../src/github/client.js';
import { auditLog } from '../src/db/schema.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { TOKEN } from './github-helpers.js';
import { enableWrite, withM25, writes, type M25Setup } from './github-m25-helpers.js';
import { authHeaders, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withM25>[1] = {}): Promise<M25Setup> {
  const s = await withM25(clients, opts);
  t = s.t;
  return s;
}

const ROUTES = [
  ['GET', '/api/github/permissions'],
  ['POST', '/api/github/permissions/check'],
  ['PUT', '/api/github/repos/:id/write'],
  ['GET', '/api/github/pulls'],
  ['POST', '/api/github/repos/:id/pulls/:number/merge'],
  ['POST', '/api/github/repos/:id/pulls/:number/update-branch'],
  ['POST', '/api/github/repos/:id/pulls/:number/close'],
  ['GET', '/api/github/repos/:id/runs'],
  ['GET', '/api/github/repos/:id/runs/:runId/jobs'],
  ['GET', '/api/github/repos/:id/jobs/:jobId/log'],
  ['POST', '/api/github/repos/:id/runs/:runId/rerun-failed'],
  ['GET', '/api/github/repos/:id/workflows'],
  ['POST', '/api/github/repos/:id/workflows/:workflowId/dispatch'],
  ['GET', '/api/github/repos/:id/releases'],
  ['POST', '/api/github/repos/:id/releases'],
  ['POST', '/api/github/targets/:id/release-deploy'],
  ['GET', '/api/github/repos/:id/options'],
  ['PUT', '/api/github/repos/:id/options'],
  ['GET', '/api/github/repos/:id/updates'],
  ['POST', '/api/github/repos/:id/updates/scan'],
  ['GET', '/api/github/previews'],
  ['POST', '/api/github/repos/:id/pulls/:number/preview'],
  ['DELETE', '/api/github/previews/:id'],
  ['GET', '/api/github/notify/settings'],
  ['PUT', '/api/github/notify/settings'],
  ['POST', '/api/github/notify/secret'],
] as const;

/** Routes that write to GitHub only with write access, or not at all (no 403 without it). */
const NOT_WRITE_GATED = [
  '/api/github/permissions/check',
  '/api/github/repos/:id/updates/scan',
  '/api/github/repos/:id/pulls/:number/preview',
  '/api/github/notify/secret',
];

function concrete(url: string, s: M25Setup): string {
  return url
    .replace('/targets/:id', `/targets/${s.targetId}`)
    .replace(':id', s.repoId)
    .replace(':number', '7')
    .replace(':runId', '1')
    .replace(':jobId', '55')
    .replace(':workflowId', '9');
}

function payload(url: string, s: M25Setup): Record<string, unknown> {
  if (url.endsWith('/write') || url.endsWith('/notify/settings')) return { enabled: true };
  if (url.endsWith('/options'))
    return {
      deployStatus: true,
      issues: true,
      pseudonymize: true,
      updates: 'patch',
      previewServerId: null,
      previewComment: false,
    };
  if (url.endsWith('/dispatch')) return { ref: 'main', inputs: {} };
  if (url.endsWith('/releases')) return { targetId: s.targetId };
  if (url.endsWith('/release-deploy')) return { tag: 'v2026.11.29-1' };
  return {};
}

/** Writing routes (each needs write access of the repo). */
const WRITING = ROUTES.filter(
  ([m, u]) => m === 'POST' && !NOT_WRITE_GATED.includes(u) && !u.includes('release-deploy'),
);

describe('M25 routes: auth and module gate', () => {
  it('are registered, not public, and 401 without a session', async () => {
    const s = await setup();
    const routes = s.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    for (const [method, url] of ROUTES) {
      expect(routes).toContain(`${method} ${url}`);
      expect(PUBLIC_API_ROUTES).not.toContain(url);
      const res = await s.t.app.inject({
        method,
        url: concrete(url, s),
        headers: { host: 'localhost', origin: 'http://localhost' },
        payload: payload(url, s),
      });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('module off: every M25 route is 404 and nothing reaches GitHub', async () => {
    const s = await setup({ write: true });
    await stepUp(s.t, s.secret, s.cookie);
    const off = await s.t.app.inject({
      method: 'PUT',
      url: '/api/settings/modules',
      headers: s.headers,
      payload: { github: false },
    });
    expect(off.statusCode).toBe(200);
    const before = s.gh.requests.length;
    for (const [method, url] of ROUTES) {
      const res = await s.t.app.inject({
        method,
        url: concrete(url, s),
        headers: s.headers,
        payload: payload(url, s),
      });
      expect(res.statusCode, url).toBe(404);
    }
    expect(s.gh.requests.length).toBe(before);
    // Everything else keeps working.
    const servers = await s.t.app.inject({
      method: 'GET',
      url: '/api/servers',
      headers: s.headers,
    });
    expect(servers.statusCode).toBe(200);
  });
});

describe('M25 write access', () => {
  it('without write access no writing request leaves the core', async () => {
    const s = await setup();
    s.m25.addPull('admin/blog', { number: 7 });
    s.gh.ci(s.m25.pulls.get('admin/blog')?.[0]?.headSha ?? '', 'success');
    await stepUp(s.t, s.secret, s.cookie);
    for (const [method, url] of WRITING) {
      if (url.endsWith('/write')) continue;
      const res = await s.t.app.inject({
        method,
        url: concrete(url, s),
        headers: s.headers,
        payload: payload(url, s),
      });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toMatchObject({ error: 'forbidden' });
    }
    expect(writes(s.gh)).toEqual([]);
    // The client itself refuses too, even if a route forgot the check.
    await expect(
      s.t.app.hzCore.github.client.send(
        'POST',
        '/repos/admin/blog/actions/runs/1/rerun-failed-jobs',
        () => null,
        {
          body: {},
        },
      ),
    ).rejects.toMatchObject({ kind: 'write_disabled' });
    expect(writes(s.gh)).toEqual([]);
  });

  it('switching write access on needs step-up, switching off does not; both are audited', async () => {
    const s = await setup();
    s.t.clock.advance(16 * 60_000);
    const on = await s.t.app.inject({
      method: 'PUT',
      url: `/api/github/repos/${s.repoId}/write`,
      headers: s.headers,
      payload: { enabled: true },
    });
    expect(on.statusCode).toBe(403);
    expect(on.json()).toMatchObject({ error: 'step_up_required' });
    await enableWrite(s);
    expect(s.t.app.hzCore.github.summary(s.repoId)?.writeEnabled).toBe(true);
    s.t.clock.advance(16 * 60_000);
    const off = await s.t.app.inject({
      method: 'PUT',
      url: `/api/github/repos/${s.repoId}/write`,
      headers: s.headers,
      payload: { enabled: false },
    });
    expect(off.statusCode).toBe(200);
    const actions = s.t.db.db
      .select()
      .from(auditLog)
      .all()
      .map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining(['github.write_enabled', 'github.write_disabled']),
    );
  });

  it('merge, release and release deploy need step-up', async () => {
    const s = await setup({ write: true });
    s.t.clock.advance(16 * 60_000);
    for (const url of [
      `/api/github/repos/${s.repoId}/pulls/7/merge`,
      `/api/github/repos/${s.repoId}/releases`,
      `/api/github/targets/${s.targetId}/release-deploy`,
      `/api/github/repos/${s.repoId}/pulls/7/preview`,
      '/api/github/notify/secret',
    ]) {
      const res = await s.t.app.inject({
        method: 'POST',
        url,
        headers: s.headers,
        payload: url.endsWith('releases') ? { targetId: s.targetId } : { tag: 'v1' },
      });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toMatchObject({ error: 'step_up_required' });
    }
    for (const [method, url, body] of [
      ['PUT', '/api/github/notify/settings', { enabled: true }],
      [
        'PUT',
        `/api/github/repos/${s.repoId}/options`,
        {
          deployStatus: true,
          issues: false,
          pseudonymize: true,
          updates: 'off',
          previewServerId: s.serverId,
          previewComment: false,
        },
      ],
    ] as const) {
      const res = await s.t.app.inject({ method, url, headers: s.headers, payload: body });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toMatchObject({ error: 'step_up_required' });
    }
    expect(s.t.app.hzCore.githubExt.notify.settings().enabled).toBe(false);
    // Switching off never needs a code.
    const offRes = await s.t.app.inject({
      method: 'PUT',
      url: '/api/github/notify/settings',
      headers: s.headers,
      payload: { enabled: false },
    });
    expect(offRes.statusCode).toBe(200);
    expect(writes(s.gh)).toEqual([]);
  });

  it('/api/github/notify: public but 404 with the module off, never with an Origin of another site', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    await s.t.app.inject({
      method: 'PUT',
      url: '/api/github/notify/settings',
      headers: s.headers,
      payload: { enabled: true },
    });
    await s.t.app.inject({ method: 'POST', url: '/api/github/notify/secret', headers: s.headers });
    expect(PUBLIC_API_ROUTES).toContain('/api/github/notify');
    const foreign = await s.t.app.inject({
      method: 'POST',
      url: '/api/github/notify',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      payload: JSON.stringify({ repo: 'admin/blog' }),
    });
    expect(foreign.statusCode).toBe(403);
    const unsigned = await s.t.app.inject({
      method: 'POST',
      url: '/api/github/notify',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ repo: 'admin/blog' }),
    });
    expect(unsigned.statusCode).toBe(401);
    // Rate limited per source IP: unsigned floods end in 429.
    const codes: number[] = [];
    for (let i = 0; i < 40; i++) {
      const r = await s.t.app.inject({
        method: 'POST',
        url: '/api/github/notify',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ repo: 'admin/blog' }),
      });
      codes.push(r.statusCode);
    }
    expect(codes).toContain(429);
    expect(codes.filter((c) => c !== 401 && c !== 429)).toEqual([]);
    await s.t.app.inject({
      method: 'PUT',
      url: '/api/settings/modules',
      headers: s.headers,
      payload: { github: false },
    });
    const off = await s.t.app.inject({
      method: 'POST',
      url: '/api/github/notify',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ repo: 'admin/blog' }),
    });
    expect(off.statusCode).toBe(404);
  });
});

describe('M25 client allowlist', () => {
  it('refuses every call outside GITHUB_CALLS locally', async () => {
    const s = await setup({ write: true });
    const c = s.t.app.hzCore.github.client;
    const before = s.gh.requests.length;
    const bad: [Parameters<typeof c.send>[0], string, Record<string, unknown>?][] = [
      ['GET', '/repos/admin/blog/actions/secrets'],
      ['PUT', '/repos/admin/blog/branches/main/protection', {}],
      ['PUT', '/repos/admin/blog/collaborators/eve', {}],
      ['PATCH', '/repos/admin/blog', { private: false }],
      ['POST', '/repos/admin/blog/hooks', {}],
      ['PATCH', '/repos/admin/blog/git/refs/heads/main', { sha: 'x', force: true }],
      // Branch creation only below hz/, never with force.
      ['POST', '/repos/admin/blog/git/refs', { ref: 'refs/heads/main', sha: 'a'.repeat(40) }],
      [
        'POST',
        '/repos/admin/blog/git/refs',
        { ref: 'refs/heads/hz/x', sha: 'a'.repeat(40), force: true },
      ],
    ];
    for (const [m, p, body] of bad) {
      const err = await c.send(m, p, () => null, body ? { body } : {}).catch((e: unknown) => e);
      expect(err, `${m} ${p}`).toBeInstanceOf(GithubError);
      expect((err as GithubError).kind).toBe('not_allowed');
    }
    const del = await (
      c.send as unknown as (m: string, p: string, r: () => null) => Promise<unknown>
    )('DELETE', '/repos/admin/blog', () => null).catch((e: unknown) => e);
    expect((del as GithubError).kind).toBe('not_allowed');
    expect(s.gh.requests.length).toBe(before);
    // An hz/ branch passes the guard.
    await c.send('POST', '/repos/admin/blog/git/refs', () => null, {
      body: { ref: 'refs/heads/hz/update-nginx-1.27', sha: 'a'.repeat(40) },
      ok: [201],
    });
    expect(writes(s.gh)).toEqual([{ method: 'POST', path: '/repos/admin/blog/git/refs' }]);
  });

  it('only api.github.com, redirects never followed; the log redirect must point to a log host', async () => {
    const s = await setup();
    s.gh.ci(s.sha, 'failure', { workflowId: 2 });
    const runId = s.gh.runs[0]?.id ?? 1;
    s.m25.jobs.push({
      id: 55,
      runId,
      name: 't',
      status: 'completed',
      conclusion: 'failure',
      log: 'x\n',
    });
    await s.t.app.inject({
      method: 'GET',
      url: `/api/github/repos/${s.repoId}/runs`,
      headers: s.headers,
    });
    for (const r of s.gh.requests) expect(new URL(r.url).origin).toBe('https://api.github.com');
    s.m25.logLocation = () => 'https://evil.example/steal';
    const res = await s.t.app.inject({
      method: 'GET',
      url: `/api/github/repos/${s.repoId}/jobs/55/log`,
      headers: s.headers,
    });
    expect(res.statusCode).toBe(502);
    expect(s.gh.requests.some((r) => r.url.includes('evil.example'))).toBe(false);
    s.m25.logLocation = () => 'http://pipelines.actions.githubusercontent.com/logs/55';
    const plain = await s.t.app.inject({
      method: 'GET',
      url: `/api/github/repos/${s.repoId}/jobs/55/log`,
      headers: s.headers,
    });
    expect(plain.statusCode).toBe(502);
  });

  it('the token never appears in a response, an error, the audit log or the logs', async () => {
    const s = await setup({ write: true, captureLogs: true });
    s.m25.addPull('admin/blog', { number: 7, title: `leak ${TOKEN}` });
    s.gh.ci(s.sha, 'failure', { workflowId: 2 });
    const runId = s.gh.runs[0]?.id ?? 1;
    s.m25.jobs.push({
      id: 55,
      runId,
      name: 't',
      status: 'completed',
      conclusion: 'failure',
      log: `echo ${TOKEN}\nGITHUB_TOKEN=${TOKEN}\n`,
    });
    s.m25.writeDenied.add('actions');
    await stepUp(s.t, s.secret, s.cookie);
    const bodies: string[] = [];
    for (const [method, url] of ROUTES) {
      const res = await s.t.app.inject({
        method,
        url: concrete(url, s),
        headers: s.headers,
        payload: payload(url, s),
      });
      bodies.push(res.body);
    }
    // GitHub down: the error text is fixed.
    s.gh.down = true;
    bodies.push(
      (await s.t.app.inject({ method: 'GET', url: '/api/github/pulls', headers: s.headers })).body,
    );
    bodies.push(
      (
        await s.t.app.inject({
          method: 'GET',
          url: `/api/github/repos/${s.repoId}/runs`,
          headers: s.headers,
        })
      ).body,
    );
    const audit = JSON.stringify(s.t.db.db.select().from(auditLog).all());
    // The PR title is foreign text the admin put on GitHub; only the log is checked for it here.
    const all = [...bodies.filter((b) => !b.includes('leak ')), audit, ...s.t.logs].join('\n');
    expect(all).not.toContain(TOKEN);
    const log = bodies.find((b) => b.includes('"lines"')) ?? '';
    expect(log).toContain('[geschwärzt]');
    expect(log).not.toContain(TOKEN);
  });
});

describe('M25 permission report: never more than a GET', () => {
  it('the check sends only GET probes, even with write access on', async () => {
    const s = await setup({ write: true });
    const before = s.gh.requests.length;
    const res = await s.t.app.inject({
      method: 'POST',
      url: '/api/github/permissions/check',
      headers: authHeaders(s.cookie),
    });
    expect(res.statusCode).toBe(200);
    expect(s.gh.requests.slice(before).every((r) => r.method === 'GET')).toBe(true);
  });
});

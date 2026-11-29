import { afterEach, describe, expect, it } from 'vitest';
import {
  STACK_SECRET_PLACEHOLDER,
  stackPreviewResponseSchema,
  stackRevisionsResponseSchema,
  stackTagsResponseSchema,
  stackTemplateDraftResponseSchema,
  type StackSnapshotData,
} from '@hz/shared';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { parseImageRef, RegistryClient } from '../src/docker/registry.js';
import { until, type Received, type WsClient } from './agent-helpers.js';
import { info, withAgent, type AgentSetup } from './container-helpers.js';
import { authHeaders, makeApp, SAME_ORIGIN, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

// Fake secrets, split so no scanner takes them for real ones.
const GH_TOKEN = 'ghp_' + 'z9'.repeat(18);
const DB_PASSWORD = 'pw-' + 'q'.repeat(10);
const D_OLD = `sha256:${'1'.repeat(64)}`;
const D_NEW = `sha256:${'2'.repeat(64)}`;

const ROUTES = [
  'GET /api/servers/:serverId/stacks/:project/revisions',
  'POST /api/servers/:serverId/stacks/:project/revisions',
  'POST /api/servers/:serverId/stacks/:project/revisions/:revisionId/preview',
  'POST /api/servers/:serverId/stacks/:project/revisions/:revisionId/switch',
  'POST /api/servers/:serverId/stacks/:project/images/preview',
  'POST /api/servers/:serverId/stacks/:project/images',
  'POST /api/servers/:serverId/stacks/:project/pin',
  'POST /api/servers/:serverId/stacks/:project/unpin',
  'GET /api/servers/:serverId/stacks/:project/tags',
  'POST /api/servers/:serverId/stacks/:project/template-draft',
  'POST /api/servers/:serverId/stacks/:project/update-advice',
  'GET /api/stacks/pinned',
];

const CONTAINERS = [
  info('web', { composeProject: 'site', composeService: 'web' }),
  info('web-db', { composeProject: 'site', composeService: 'db' }),
  info('hz-core', { role: 'core', composeProject: 'hz' }),
  info('game-mc', { game: 'mc', composeProject: 'mc' }),
];

/** What the fake agent reports; tests change it. */
function snap(webImage = 'nginx:1.27', webDigest: string | null = D_OLD): StackSnapshotData {
  return {
    via: 'host',
    workingDir: '/srv/site',
    files: [
      {
        name: 'compose.yml',
        // A careless agent: secrets in the text (the core must redact them again).
        text: [
          'services:',
          '  web:',
          '    image: nginx:1.27',
          '    container_name: web',
          '    ports:',
          '      - "8080:80"',
          '    environment:',
          `      DB_PASSWORD: ${DB_PASSWORD}`,
          `      GIT: ${GH_TOKEN}`,
          '      TZ: ${TZ}',
          '      SITE: ${SITE_NAME}',
          '    volumes:',
          '      - ./html:/usr/share/nginx/html',
          '  db:',
          '    image: postgres:16',
          '',
        ].join('\n'),
      },
    ],
    env: [
      { key: 'SITE_NAME', value: 'Mein Blog', secret: false },
      { key: 'API_TOKEN', value: GH_TOKEN, secret: false },
      { key: 'DB_PASSWORD', value: null, secret: true },
    ],
    services: [
      {
        service: 'db',
        container: 'web-db',
        image: 'postgres:16',
        imageId: `sha256:${'3'.repeat(64)}`,
        digest: `sha256:${'4'.repeat(64)}`,
        state: 'running',
      },
      {
        service: 'web',
        container: 'web',
        image: webImage,
        imageId: `sha256:${'5'.repeat(64)}`,
        digest: webDigest,
        state: 'running',
      },
    ],
    override: null,
  };
}

interface Fake {
  current: StackSnapshotData;
  outcome: 'applied' | 'rolled_back' | 'rollback_failed';
}

function replies(fake: Fake) {
  return (m: Received): Record<string, unknown> | null => {
    const ok = (data: unknown) => ({ type: 'rpc.result', id: m.id, ok: true, data });
    if (m.action === 'stack.snapshot') return ok(fake.current);
    if (m.action === 'stack.op') return ok({ containers: 2, via: 'host' });
    if (m.action === 'stack.apply') {
      const images = (m.params as { images: Record<string, string> }).images;
      if (fake.outcome === 'applied' && images.web) {
        fake.current = { ...snap(images.web, D_NEW), override: images };
      }
      return ok({
        outcome: fake.outcome,
        reason: fake.outcome === 'applied' ? null : 'web: health check failed',
        snapshot: fake.current,
      });
    }
    return null;
  };
}

async function setup(
  fake: Fake = { current: snap(), outcome: 'applied' },
  registryFetch?: (url: string, init: RequestInit) => Promise<Response>,
): Promise<AgentSetup & { fake: Fake }> {
  const s = await withAgent(clients, {
    containers: CONTAINERS,
    reply: replies(fake),
    ...(registryFetch ? { registryFetch } : {}),
  });
  t = s.t;
  return { ...s, fake };
}

const base = (s: AgentSetup, project = 'site') => `/api/servers/${s.serverId}/stacks/${project}`;
const post = (s: AgentSetup, url: string, payload: object = {}) =>
  s.t.app.inject({ method: 'POST', url, headers: authHeaders(s.cookie), payload });
const get = (s: AgentSetup, url: string) =>
  s.t.app.inject({ method: 'GET', url, headers: authHeaders(s.cookie) });
const applies = (s: AgentSetup) => s.rpcs.filter((r) => r.action === 'stack.apply');

/** A fake Docker Hub that lists `tags` (anonymous token first). */
function hubRegistry(tags: string[]) {
  return async (url: string): Promise<Response> => {
    if (url.includes('/token')) return new Response(JSON.stringify({ token: 't' }));
    return new Response(JSON.stringify({ tags }));
  };
}

async function revisions(s: AgentSetup) {
  const res = await get(s, `${base(s)}/revisions`);
  expect(res.statusCode).toBe(200);
  return stackRevisionsResponseSchema.parse(res.json());
}
async function waitJob(s: AgentSetup) {
  let last: Awaited<ReturnType<typeof revisions>> | undefined;
  await until(() => {
    void revisions(s).then((r) => (last = r));
    return last?.job !== null && last?.job !== undefined && last.job.status !== 'running';
  });
  return revisions(s);
}

describe('stack revisions: auth and guards', () => {
  it('every route is registered, not public, and 401 without a session', async () => {
    const s = await setup();
    const routes = s.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    expect(routes).toEqual(expect.arrayContaining(ROUTES));
    for (const r of ROUTES) {
      expect(PUBLIC_API_ROUTES).not.toContain(r.split(' ')[1]);
      const [method, path] = r.split(' ') as [string, string];
      const url = path
        .replace(':serverId', s.serverId)
        .replace(':project', 'site')
        .replace(':revisionId', 'a'.repeat(16));
      const res = await s.t.app.inject({
        method: method as 'GET',
        url: `${url}${method === 'GET' ? '?service=web' : ''}`,
        headers: SAME_ORIGIN,
        ...(method === 'POST' ? { payload: { images: { web: 'nginx:1' } } } : {}),
      });
      expect(res.statusCode, r).toBe(401);
    }
    expect(s.rpcs).toEqual([]);
  });

  it('protected projects 403, game projects 409, unknown 404: nothing reaches the agent', async () => {
    const s = await setup();
    for (const [project, status] of [
      ['hz', 403],
      ['mc', 409],
      ['nope', 404],
    ] as const) {
      for (const path of ['images', 'pin', 'unpin', 'revisions']) {
        const res = await post(s, `${base(s, project)}/${path}`, { images: { web: 'nginx:1' } });
        expect(res.statusCode, `${project} ${path}`).toBe(status);
      }
      expect((await get(s, `${base(s, project)}/revisions`)).statusCode).toBe(status);
    }
    expect(s.rpcs).toEqual([]);
  });

  it('rejects bad image refs and unknown services before any change', async () => {
    const s = await setup();
    for (const images of [{ web: '--privileged' }, { web: 'a b' }, { '../x': 'nginx' }, {}]) {
      const res = await post(s, `${base(s)}/images`, { images });
      expect(res.statusCode).toBe(400);
    }
    const res = await post(s, `${base(s)}/images`, { images: { cache: 'redis:7' } });
    expect(res.statusCode).toBe(400);
    expect(applies(s)).toEqual([]);
  });
});

describe('stack revisions: no secrets', () => {
  it('stored revisions carry no secret even when the agent sends one', async () => {
    const s = await setup();
    const res = await post(s, `${base(s)}/revisions`);
    expect(res.statusCode).toBe(201);
    const stored = JSON.stringify(
      s.t.db.sqlite
        .prepare("SELECT value_json FROM settings WHERE key LIKE 'stack.revisions.%'")
        .all(),
    );
    const listed = JSON.stringify(await revisions(s));
    for (const text of [stored, listed, res.body]) {
      expect(text).not.toContain(GH_TOKEN);
      expect(text).not.toContain(DB_PASSWORD);
      expect(text).toContain(STACK_SECRET_PLACEHOLDER);
      expect(text).toContain('Mein Blog');
    }
  });

  it('the template draft goes through the M21 check and turns secrets into parameters', async () => {
    const s = await setup();
    const res = await post(s, `${base(s)}/template-draft`);
    expect(res.statusCode).toBe(200);
    const draft = stackTemplateDraftResponseSchema.parse(res.json());
    expect(res.body).not.toContain(GH_TOKEN);
    expect(res.body).not.toContain(DB_PASSWORD);
    expect(draft.compose).toContain('${BIND}:${PORT_80}:80/tcp');
    expect(draft.compose).toContain('container_name: ${APP_ID}');
    expect(draft.compose).toContain('./data/html:/usr/share/nginx/html');
    expect(draft.meta.params).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'password', key: 'DB_PASSWORD' }),
        expect.objectContaining({ type: 'password', key: 'GIT' }),
        expect.objectContaining({ type: 'port', key: 'PORT_80', default: 8080, web: true }),
        expect.objectContaining({ type: 'string', key: 'SITE_NAME', default: 'Mein Blog' }),
      ]),
    );
    expect(draft.problems).toEqual([]);
    // problems empty = the M21 check (checkTemplate) accepts it; the web saves it
    // with POST /api/apps/templates, which runs the same check again.
  });
});

describe('stack revisions: switching with the health gate', () => {
  it('tag switch: preview diff, job, new revision; a M23 update stores one too', async () => {
    const s = await setup(undefined, hubRegistry(['1.27', '1.28']));
    // Only another tag of the same image that the registry lists; nothing else.
    for (const web of ['httpd:1.28', 'nginx:9.9', `nginx@sha256:${'7'.repeat(64)}`]) {
      const bad = await post(s, `${base(s)}/images/preview`, { images: { web } });
      expect(bad.statusCode, web).toBe(400);
    }
    const pv = await post(s, `${base(s)}/images/preview`, { images: { web: 'nginx:1.28' } });
    expect(pv.statusCode).toBe(200);
    expect(stackPreviewResponseSchema.parse(pv.json())).toMatchObject({
      changes: [{ service: 'web', from: 'nginx:1.27', to: 'nginx:1.28' }],
      diff: expect.arrayContaining([
        { op: 'del', text: 'web: nginx:1.27' },
        { op: 'add', text: 'web: nginx:1.28' },
      ]),
    });
    const res = await post(s, `${base(s)}/images`, { images: { web: 'nginx:1.28' } });
    expect(res.statusCode).toBe(202);
    const done = await waitJob(s);
    expect(done.job).toMatchObject({ kind: 'images', status: 'applied' });
    expect(applies(s).map((r) => r.params)).toEqual([
      { project: 'site', images: { web: 'nginx:1.28' }, rollback: null },
    ]);
    expect(done.revisions.map((r) => [r.reason, r.status])).toEqual([
      ['images', 'good'],
      ['manual', 'good'],
    ]);
    const upd = await post(s, `/api/servers/${s.serverId}/stacks/site/update`);
    expect(upd.statusCode).toBe(200);
    s.fake.current = snap('nginx:1.29', `sha256:${'6'.repeat(64)}`);
    await post(s, `/api/servers/${s.serverId}/stacks/site/update`);
    expect((await revisions(s)).revisions[0]?.reason).toBe('update');
  });

  it('a broken image falls back: job rolled_back, target marked failed, warn alert', async () => {
    const s = await setup();
    await post(s, `${base(s)}/revisions`);
    const old = (await revisions(s)).revisions[0];
    if (!old) throw new Error('no revision');
    s.fake.current = snap('nginx:9-broken', D_NEW);
    s.fake.outcome = 'rolled_back';
    const pv = await post(s, `${base(s)}/revisions/${old.id}/preview`);
    expect(stackPreviewResponseSchema.parse(pv.json()).changes).toContainEqual({
      service: 'web',
      from: 'nginx:9-broken',
      to: `nginx:1.27@${D_OLD}`,
    });
    const res = await post(s, `${base(s)}/revisions/${old.id}/switch`);
    expect(res.statusCode).toBe(202);
    const done = await waitJob(s);
    expect(done.job).toMatchObject({ kind: 'switch', status: 'rolled_back' });
    expect(done.revisions.find((r) => r.id === old.id)?.status).toBe('failed');
    // The switch pins every service on the digest it ran.
    expect(applies(s)[0]?.params).toMatchObject({
      images: { web: `nginx:1.27@${D_OLD}`, db: `postgres:16@sha256:${'4'.repeat(64)}` },
    });
    const alert = s.t.app.hzCore.alerts.active(`stack.${s.serverId}.site`);
    expect(alert?.level).toBe('warn');
  });

  it('one job per stack; pin uses the running digests', async () => {
    const s = await setup();
    const [a, b] = await Promise.all([post(s, `${base(s)}/pin`), post(s, `${base(s)}/unpin`)]);
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(409);
    expect(b.json()).toMatchObject({ error: 'busy' });
    await waitJob(s);
    expect(applies(s)[0]?.params).toMatchObject({
      images: { web: `nginx:1.27@${D_OLD}` },
    });
    const pinned = await get(s, '/api/stacks/pinned');
    expect(pinned.json()).toEqual({ stacks: [{ serverId: s.serverId, project: 'site' }] });
  });
});

describe('stack revisions: registry allowlist', () => {
  it('only allowed registries; other hosts are never asked', async () => {
    expect(parseImageRef('nginx:1.27')).toMatchObject({
      host: 'registry-1.docker.io',
      repository: 'library/nginx',
      tag: '1.27',
    });
    expect(parseImageRef('ghcr.io/home/app:2')?.host).toBe('ghcr.io');
    expect(parseImageRef('lscr.io/linuxserver/jellyfin')?.host).toBe('lscr.io');
    for (const ref of [
      'evil.example/x:1',
      'registry.gitlab.com/a/b:1',
      'localhost:5000/x',
      '10.0.0.1/x',
    ]) {
      expect(parseImageRef(ref), ref).toBeNull();
    }
    const calls: string[] = [];
    const s = await setup(
      { current: snap('evil.example/x:1'), outcome: 'applied' },
      async (url) => {
        calls.push(url);
        return new Response('{}');
      },
    );
    const res = await get(s, `${base(s)}/tags?service=web`);
    expect(res.statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('token realm on a foreign host is refused; no redirects; tags sorted', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const evil = new RegistryClient({
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer realm="https://evil.example/token",service=x' },
        });
      },
    });
    const ref = parseImageRef('nginx:1.27');
    if (!ref) throw new Error('ref');
    await expect(evil.tags(ref)).rejects.toMatchObject({ code: 'not_allowed' });
    expect(calls.map((c) => new URL(c.url).hostname)).toEqual(['registry-1.docker.io']);
    expect(calls[0]?.init.redirect).toBe('error');

    const seen: string[] = [];
    const good = new RegistryClient({
      fetch: async (url, init) => {
        seen.push(new URL(url).hostname);
        const auth = (init.headers as Record<string, string>).authorization;
        if (url.startsWith('https://auth.docker.io/')) {
          return new Response(JSON.stringify({ token: 'tok' }));
        }
        if (!auth) {
          return new Response('', {
            status: 401,
            headers: {
              'www-authenticate':
                'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"',
            },
          });
        }
        return new Response(JSON.stringify({ tags: ['1.9', '1.27', 'latest', '1.28', 'bad tag'] }));
      },
    });
    const r = await good.tags(ref);
    expect(r.tags).toEqual(['latest', '1.28', '1.27', '1.9']);
    expect(new Set(seen)).toEqual(new Set(['registry-1.docker.io', 'auth.docker.io']));
  });

  it('caps the answer size', async () => {
    const big = new RegistryClient({
      fetch: async () => new Response('x'.repeat(1024 * 1024 + 10)),
    });
    const ref = parseImageRef('ghcr.io/a/b:1');
    if (!ref) throw new Error('ref');
    await expect(big.tags(ref)).rejects.toMatchObject({ code: 'bad_answer' });
  });

  it('the tags route answers from an allowed registry', async () => {
    const s = await setup(undefined, async (url) => {
      if (url.includes('/token')) return new Response(JSON.stringify({ token: 't' }));
      return new Response(JSON.stringify({ tags: ['1.27', '1.28'] }));
    });
    const res = await get(s, `${base(s)}/tags?service=web`);
    expect(res.statusCode).toBe(200);
    expect(stackTagsResponseSchema.parse(res.json())).toMatchObject({
      registry: 'registry-1.docker.io',
      repository: 'library/nginx',
      tags: ['1.28', '1.27'],
    });
  });
});

describe('stack revisions: update advice hook', () => {
  it('404 without an advisor, answers once one is registered', async () => {
    const s = await setup();
    await post(s, `${base(s)}/revisions`);
    const body = { service: 'web', tag: '1.28' };
    expect((await post(s, `${base(s)}/update-advice`, body)).statusCode).toBe(404);
    s.t.app.hzCore.stacks.setAdvisor(async () => ({
      verdict: 'yes',
      summary: 'Sicherheitsupdate',
      sources: ['https://github.com/nginx/nginx/releases'],
    }));
    const res = await post(s, `${base(s)}/update-advice`, body);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ advice: { verdict: 'yes' } });
  });
});

describe('stack revisions: server deleted', () => {
  it('drops the revisions of that server only', async () => {
    const s = await setup();
    await post(s, `${base(s)}/revisions`);
    const store = s.t.app.hzCore.stacks.store;
    const other = 'other_server_0001';
    store.record(other, 'site', snap(), 'manual', 'good');
    const keys = () =>
      (
        s.t.db.sqlite
          .prepare("SELECT key FROM settings WHERE key LIKE 'stack.revisions.%'")
          .all() as { key: string }[]
      ).map((r) => r.key);
    expect(keys()).toHaveLength(2);
    expect(s.t.app.hzCore.servers.delete(s.serverId)).toBe(true);
    expect(keys()).toEqual([`stack.revisions.${other}.site`]);
  });
});

describe('stack revisions: module-free app', () => {
  it('registers without an agent', async () => {
    t = await makeApp();
    expect(t.app.hzRoutes.some((r) => r.url.endsWith('/stacks/:project/revisions'))).toBe(true);
  });
});

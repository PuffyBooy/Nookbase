import { afterEach, describe, expect, it } from 'vitest';
import { projectLogResponseSchema, projectSchema, type ProjectConfigInput } from '@hz/shared';
import { inventoryMsg, withStepUp, type WsClient } from './agent-helpers.js';
import type { TestApp } from './helpers.js';
import {
  NODE_APP,
  req,
  rpcsOf,
  sha,
  withProjects,
  type ProjectsSetup,
} from './projects-helpers.js';
import { redact, safeCut, StreamRedactor } from '../src/projects/redact.js';
import { githubFullName, type CiLookup } from '../src/projects/service.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withProjects>[1] = {}): Promise<ProjectsSetup> {
  const s = await withProjects(clients, opts);
  t = s.t;
  return s;
}

const web: ProjectConfigInput = { kind: 'node', worker: false, containerPort: 3000 };
const withDomain = (name: string, pub = false): ProjectConfigInput => ({
  ...web,
  domain: { name, public: pub },
});

const body = (s: ProjectsSetup, name: string, config: ProjectConfigInput) => ({
  name,
  serverId: s.serverId,
  repoUrl: 'https://github.com/admin/app',
  branch: 'main',
  config,
});

async function create(s: ProjectsSetup, name: string, config: ProjectConfigInput) {
  const res = await req(s, 'POST', '/api/projects', body(s, name, config));
  if (res.statusCode !== 202) throw new Error(`create ${res.statusCode} ${res.body}`);
  await s.idle();
  return projectSchema.parse(res.json());
}

const get = async (s: ProjectsSetup, id: string) =>
  projectSchema.parse((await req(s, 'GET', `/api/projects/${id}`)).json());

/** The core container shows up in the inventory of the project server. */
async function coreOnServer(s: ProjectsSetup): Promise<void> {
  const base = inventoryMsg();
  s.agent.send(
    inventoryMsg({
      containers: [
        ...base.containers,
        {
          dockerId: 'cccccc012345',
          name: 'homelab-core',
          image: 'ghcr.io/x/homelab-core:1',
          state: 'running',
          health: 'healthy',
          statusText: 'Up',
          ports: [],
          role: 'core',
        },
      ],
    }),
  );
  await s.idle();
}

describe('the core server keeps port 443 for tailscale serve', () => {
  it('refuses a project domain on the server of the core, not a project without one', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    await coreOnServer(s);
    const res = await req(
      s,
      'POST',
      '/api/projects',
      body(s, 'app', withDomain('app.example.com')),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/Server der Zentrale/);
    const p = await create(s, 'app', web);
    const cfg = await req(s, 'PUT', `/api/projects/${p.id}/config`, {
      config: withDomain('app.example.com'),
    });
    expect(cfg.statusCode).toBe(400);
    expect(
      rpcsOf(s, 'proxy.set').flatMap((r) => (r.params as { routes: unknown[] }).routes),
    ).toEqual([]);
  });

  it('a core that shows up later takes the route out of the proxy', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', withDomain('app.example.com'));
    const first = rpcsOf(s, 'proxy.set').at(-1)?.params as { routes: unknown[] };
    expect(first.routes).toHaveLength(1);
    await coreOnServer(s);
    await t?.app.hzCore.features.projects.service.tick();
    await s.idle();
    const last = rpcsOf(s, 'proxy.set').at(-1)?.params as { routes: unknown[] };
    expect(last.routes).toEqual([]);
    expect((await get(s, p.id)).domain?.lastError).toMatch(/Server der Zentrale/);
  });

  it('shows the agent refusal when port 443 is taken', async () => {
    const fresh = await setup();
    fresh.fake.commits.set(sha(1), NODE_APP);
    // Answers proxy.set first (the hub takes the first result for an id).
    fresh.agent.ws.prependListener('message', (data) => {
      const m = JSON.parse(String(data)) as { type: string; action?: string; id?: string };
      if (m.type === 'rpc' && m.action === 'proxy.set') {
        fresh.agent.send({
          type: 'rpc.result',
          id: m.id,
          ok: false,
          error: { code: 'busy', message: 'Port 443 auf diesem Server ist schon belegt' },
        });
      }
    });
    const p = await create(fresh, 'app', withDomain('app.example.com'));
    expect((await get(fresh, p.id)).domain?.lastError).toMatch(/Port 443/);
  });
});

describe('domains', () => {
  it('a domain belongs to one project only', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const a = await create(s, 'one', withDomain('app.example.com'));
    const dup = await req(
      s,
      'POST',
      '/api/projects',
      body(s, 'two', withDomain('app.example.com')),
    );
    expect(dup.statusCode).toBe(409);
    const b = await create(s, 'two', web);
    const cfg = await req(s, 'PUT', `/api/projects/${b.id}/config`, {
      config: withDomain('app.example.com'),
    });
    expect(cfg.statusCode).toBe(409);
    // The owner itself may keep (save) its domain.
    const same = await req(s, 'PUT', `/api/projects/${a.id}/config`, {
      config: withDomain('app.example.com'),
    });
    expect(same.statusCode).toBe(200);
  });

  it('pointing a public project at another name needs step-up', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const res = await withStepUp(s.t, () =>
      req(s, 'POST', '/api/projects', body(s, 'app', withDomain('app.example.com', true))),
    );
    expect(res.statusCode).toBe(202);
    await s.idle();
    const p = projectSchema.parse(res.json());
    const moved = await req(s, 'PUT', `/api/projects/${p.id}/config`, {
      config: withDomain('other.example.com', true),
    });
    expect(moved.statusCode).toBe(403);
    // Back to tailnet-only needs no code.
    const off = await req(s, 'PUT', `/api/projects/${p.id}/config`, {
      config: withDomain('app.example.com', false),
    });
    expect(off.statusCode).toBe(200);
  });
});

describe('CI gate (GitHub module)', () => {
  it('red CI never builds', async () => {
    const s = await setup({ ci: async () => 'crit' });
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', web);
    const after = await get(s, p.id);
    expect(after.status).toBe('failed');
    expect(after.lastError).toMatch(/CI ist rot/);
    expect(rpcsOf(s, 'project.build')).toHaveLength(0);
  });

  it('running CI is waited for, a repo without CI deploys as before', async () => {
    const asked: string[] = [];
    let n = 0;
    const ci: CiLookup = async (url, commit) => {
      asked.push(`${url}@${commit}`);
      n += 1;
      return n < 3 ? 'busy' : 'ok';
    };
    const s = await setup({ ci });
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', web);
    expect((await get(s, p.id)).status).toBe('running');
    expect(asked).toHaveLength(3);
    expect(asked[0]).toBe(`https://github.com/admin/app@${sha(1)}`);
    const log = projectLogResponseSchema.parse(
      (await req(s, 'GET', `/api/projects/${p.id}/log`)).json(),
    );
    expect(log.chunks.map((c) => c.text).join('')).toMatch(/Warte auf grüne CI/);

    const off = await setup({ ci: async () => null });
    off.fake.commits.set(sha(1), NODE_APP);
    const q = await create(off, 'app', web);
    expect((await get(off, q.id)).status).toBe('running');
  });

  it('reads owner/repo only from GitHub links', () => {
    expect(githubFullName('https://github.com/a/b')).toBe('a/b');
    expect(githubFullName('https://github.com/a/b.git')).toBe('a/b');
    expect(githubFullName('git@github.com:a/b.git')).toBe('a/b');
    expect(githubFullName('https://gitlab.com/a/b')).toBeNull();
  });
});

describe('secrets in logs', () => {
  it('redacts longest first and secrets split over chunks', () => {
    expect(redact('xabcdefghx', ['abcd', 'abcdefgh'])).toBe('x***x');
    const r = new StreamRedactor(['abcd', 'abcdefgh', 'q']);
    const out = [
      r.push('stdout', 'one abc'),
      r.push('stdout', 'defgh two ab'),
      r.push('stdout', 'cd three q'),
      r.flush('stdout'),
    ].join('');
    expect(out).toBe('one *** two *** three ***');
    expect(out).not.toMatch(/abc|efg|cd/);
    // A whole secret is never cut in two.
    expect(safeCut('xx abcd', ['abcd', 'abcdefgh'])).toBe(3);
    expect(safeCut('plain text', ['abcd'])).toBe(10);
  });

  it('refuses secrets shorter than 4 characters', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', web);
    const res = await withStepUp(s.t, () =>
      req(s, 'PUT', `/api/projects/${p.id}/env`, { vars: {}, secrets: { TOKEN: 'abc' } }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatch(/mindestens 4 Zeichen/);
  });

  it('a build that prints a secret in two chunks shows it nowhere', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', web);
    const secret = ['very', 'secret', 'value', '42'].join('-');
    await withStepUp(s.t, () =>
      req(s, 'PUT', `/api/projects/${p.id}/env`, { vars: {}, secrets: { TOKEN: secret } }),
    );
    s.fake.buildChunks = [`token=${secret.slice(0, 7)}`, `${secret.slice(7)} done\n`];
    s.fake.commits.set(sha(2), { ...NODE_APP, 'README.md': 'x' });
    s.fake.head = sha(2);
    await req(s, 'POST', `/api/projects/${p.id}/deploy`, {});
    await s.idle();
    const log = (await req(s, 'GET', `/api/projects/${p.id}/log`)).body;
    expect(log).not.toContain(secret.slice(0, 7) + secret.slice(7, 10));
    expect(log).not.toContain(secret);
    const text = projectLogResponseSchema
      .parse(JSON.parse(log))
      .chunks.map((c) => c.text)
      .join('');
    expect(text).toContain('token=*** done');
  });
});

describe('detect', () => {
  it('one detect per server at a time', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const one = {
      name: 'app',
      serverId: s.serverId,
      repoUrl: 'https://github.com/a/b',
      branch: 'main',
    };
    const [a, b] = await Promise.all([
      req(s, 'POST', '/api/projects/detect', one),
      req(s, 'POST', '/api/projects/detect', { ...one, name: 'other' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect((await req(s, 'POST', '/api/projects/detect', one)).statusCode).toBe(200);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import {
  projectDetectResponseSchema,
  projectLogResponseSchema,
  projectSchema,
  type ProjectConfigInput,
} from '@hz/shared';
import { withStepUp, type WsClient } from './agent-helpers.js';
import type { TestApp } from './helpers.js';
import {
  NODE_APP,
  PYTHON_BOT,
  STATIC_SITE,
  TS_IP,
  req,
  rpcsOf,
  sha,
  withProjects,
  type ProjectsSetup,
} from './projects-helpers.js';
import { detectProject } from '../src/projects/detect.js';
import { inspectData } from './projects-helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(): Promise<ProjectsSetup> {
  const s = await withProjects(clients);
  t = s.t;
  return s;
}

async function detect(s: ProjectsSetup, name: string) {
  const res = await req(s, 'POST', '/api/projects/detect', {
    name,
    serverId: s.serverId,
    repoUrl: 'https://github.com/admin/app',
    branch: 'main',
  });
  expect(res.statusCode).toBe(200);
  return projectDetectResponseSchema.parse(res.json());
}

async function create(s: ProjectsSetup, name: string, config: ProjectConfigInput) {
  const res = await req(s, 'POST', '/api/projects', {
    name,
    serverId: s.serverId,
    repoUrl: 'https://github.com/admin/app',
    branch: 'main',
    config,
  });
  if (res.statusCode !== 202) throw new Error(`create ${res.statusCode} ${res.body}`);
  await s.idle();
  return projectSchema.parse(res.json());
}

async function get(s: ProjectsSetup, id: string) {
  return projectSchema.parse((await req(s, 'GET', `/api/projects/${id}`)).json());
}

describe('M28 acceptance', () => {
  it('a Node app runs after pasting the link and gets app.test.local in the tailnet', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const d = await detect(s, 'app');
    expect(d.problems).toEqual([]);
    expect(d.detection?.kind).toBe('node');
    expect(d.detection?.containerPort).toBe(3000);
    expect(d.detection?.start).toBe('npm run start');
    expect(d.problems).toEqual([]);

    const p = await create(s, 'app', {
      kind: 'node',
      worker: false,
      containerPort: 3000,
      domain: { name: 'app.test.local', public: false },
    });
    const live = await get(s, p.id);
    expect(live.status).toBe('running');
    expect(live.liveSha).toBe(sha(1));
    expect(live.tailnetUrl?.startsWith(`http://${TS_IP}:`)).toBe(true);
    expect(live.tailnetUrl?.slice(`http://${TS_IP}:`.length)).toMatch(/^21\d{3}$/);

    // Built with the node template, no repo command in the build parameters.
    const build = rpcsOf(s, 'project.build')[0]?.params as {
      dockerfile: { source: string; content: string };
      memoryMb: number;
    };
    expect(build.dockerfile.source).toBe('generated');
    expect(build.dockerfile.content).toContain('FROM node:22');
    expect(build.dockerfile.content).toContain('CMD ["npm","run","start"]');
    expect(build.dockerfile.content).toContain('RUN ["npm","ci"]');
    expect(build.memoryMb).toBe(1024);

    // HTTP gate on the Tailscale IP, then the proxy routes the domain to the live port.
    const check = rpcsOf(s, 'check.http')[0]?.params as { url: string };
    expect(check.url).toBe(`${live.tailnetUrl}/`);
    const proxy = rpcsOf(s, 'proxy.set').at(-1)?.params as {
      bindIp: string;
      routes: { host: string; upstream: { ip: string; port: number }; public: boolean }[];
    };
    expect(proxy.bindIp).toBe(TS_IP);
    expect(proxy.routes).toEqual([
      expect.objectContaining({
        host: 'app.test.local',
        upstream: { ip: TS_IP, port: Number(new URL(live.tailnetUrl ?? '').port) },
        public: false,
        certName: 'project-app',
      }),
    ]);
    expect(live.domain?.url).toBe('https://app.test.local');
  });

  it('a Python Discord bot runs as a worker without port and domain', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), PYTHON_BOT);
    const d = await detect(s, 'bot');
    expect(d.detection).toMatchObject({ kind: 'python', worker: true, framework: 'discord' });
    const p = await create(s, 'bot', { kind: 'python', worker: true, containerPort: null });
    const live = await get(s, p.id);
    expect(live.status).toBe('running');
    expect(live.tailnetUrl).toBeNull();
    const write = rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> };
    expect(write.files['compose.yml']).not.toContain('ports:');
    expect(rpcsOf(s, 'check.http')).toHaveLength(0);
    const df = (rpcsOf(s, 'project.build')[0]?.params as { dockerfile: { content: string } })
      .dockerfile.content;
    expect(df).toContain('CMD ["python","bot.py"]');
    expect(df).toContain('USER app');
  });

  it('a static site is served by a pinned Caddy', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), STATIC_SITE);
    const d = await detect(s, 'site');
    expect(d.detection).toMatchObject({ kind: 'static', containerPort: 8080 });
    const p = await create(s, 'site', { kind: 'static', worker: false, containerPort: 8080 });
    expect((await get(s, p.id)).status).toBe('running');
    const df = (rpcsOf(s, 'project.build')[0]?.params as { dockerfile: { content: string } })
      .dockerfile.content;
    expect(df).toMatch(/FROM caddy:2\.\d+\.\d+-alpine/);
    const compose = (rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> })
      .files['compose.yml'];
    expect(compose).toContain('read_only: true');
  });

  it('a broken commit never goes live and the old revision keeps running', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', { kind: 'node', worker: false, containerPort: 3000 });
    const first = await get(s, p.id);
    const oldPort = Number(new URL(first.tailnetUrl ?? '').port);
    const newPort = oldPort === 21000 ? 21001 : 21000;

    // New commit whose health check fails.
    s.fake.commits.set(sha(2), NODE_APP);
    s.fake.head = sha(2);
    s.fake.failingPorts.add(newPort);
    const res = await req(s, 'POST', `/api/projects/${p.id}/deploy`, {});
    expect(res.statusCode).toBe(202);
    await s.idle();

    const after = await get(s, p.id);
    expect(after.status).toBe('running');
    expect(after.liveSha).toBe(sha(1));
    expect(after.tailnetUrl).toBe(first.tailnetUrl);
    expect(after.revisions[0]).toMatchObject({ sha: sha(2), status: 'failed' });
    expect(after.revisions[0]?.summary).toMatch(/Health-Check/);
    expect(after.revisions.find((r) => r.sha === sha(1))?.status).toBe('live');
    // The last compose file only has the old slot again.
    expect([...s.fake.running.keys()]).toEqual([oldPort === 21000 ? 'app-a' : 'app-b']);
    const alerts = s.t.db.sqlite
      .prepare("SELECT title, body FROM alerts WHERE key LIKE 'project:%'")
      .all() as { title: string; body: string }[];
    expect(alerts[0]?.title).toContain('Deploy fehlgeschlagen');
    expect(alerts[0]?.body).toContain('alte Revision läuft weiter');

    // Rollback by button to the live revision is allowed, unknown ones are not.
    expect(
      (await req(s, 'POST', `/api/projects/${p.id}/rollback`, { sha: sha(9) })).statusCode,
    ).toBe(404);
  });

  it('a secret is available to the app but in no log or response', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', { kind: 'node', worker: false, containerPort: 3000 });
    const value = ['geheim', 'Wert', '4711'].join('-');
    s.fake.buildOutput = `printing ${value} by accident\n`;
    s.fake.runtimeLog = `token=${value}\n`;
    const res = await withStepUp(s.t, () =>
      req(s, 'PUT', `/api/projects/${p.id}/env`, {
        vars: { NODE_ENV_NAME: 'prod' },
        secrets: { API_TOKEN: value },
        restart: false,
      }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(value);
    // A new commit whose build prints the secret.
    s.fake.commits.set(sha(2), NODE_APP);
    s.fake.head = sha(2);
    expect((await req(s, 'POST', `/api/projects/${p.id}/deploy`, {})).statusCode).toBe(202);
    await s.idle();

    // The .env of the compose folder has it (mode 0600 is the agent's job).
    const env = (rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> })
      .files['.env'];
    expect(env).toContain(`='${value}'`);
    const compose = (rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> })
      .files['compose.yml'];
    expect(compose).toContain('API_TOKEN: ${S_');
    expect(compose).not.toContain(value);

    const project = await get(s, p.id);
    expect(project.secretKeys).toEqual(['API_TOKEN']);
    expect(JSON.stringify(project)).not.toContain(value);
    const log = projectLogResponseSchema.parse(
      (await req(s, 'GET', `/api/projects/${p.id}/log`)).json(),
    );
    expect(JSON.stringify(log)).not.toContain(value);
    expect(JSON.stringify(log)).toContain('***');
    const runtime = await req(s, 'GET', `/api/projects/${p.id}/runtime-log`);
    expect(runtime.statusCode).toBe(200);
    expect(runtime.body).not.toContain(value);
    const audit = s.t.db.sqlite.prepare('SELECT details_json AS d FROM audit_log').all() as {
      d: string | null;
    }[];
    expect(audit.some((a) => (a.d ?? '').includes(value))).toBe(false);
    const settings = s.t.db.sqlite.prepare('SELECT value_json AS v FROM settings').all() as {
      v: string;
    }[];
    expect(settings.some((r) => r.v.includes(value))).toBe(false);
  });

  it('polls the branch and deploys a new commit automatically', async () => {
    const s = await setup();
    s.fake.commits.set(sha(1), NODE_APP);
    const p = await create(s, 'app', { kind: 'node', worker: false, containerPort: 3000 });
    s.fake.commits.set(sha(2), NODE_APP);
    s.fake.head = sha(2);
    await s.t.app.hzCore.features.projects.service.poll();
    await s.idle();
    const after = await get(s, p.id);
    expect(after.liveSha).toBe(sha(2));
    expect(after.revisions[0]).toMatchObject({ sha: sha(2), status: 'live', trigger: 'push' });
    expect(after.revisions[1]).toMatchObject({ sha: sha(1), status: 'previous' });
  });
});

describe('detection rules', () => {
  const d = (files: Record<string, string | null>) => detectProject(inspectData(sha(1), files));

  it('follows the order compose, Dockerfile, Node, Python, static', () => {
    expect(
      d({ 'compose.yml': 'services: {}', Dockerfile: 'FROM x', 'package.json': '{}' }).detection
        .kind,
    ).toBe('compose');
    expect(d({ Dockerfile: 'FROM x\nEXPOSE 5000', 'package.json': '{}' }).detection).toMatchObject({
      kind: 'dockerfile',
      containerPort: 5000,
    });
    expect(
      d({ 'package.json': '{"scripts":{"start":"x"}}', 'pnpm-lock.yaml': '' }).detection,
    ).toMatchObject({ kind: 'node', packageManager: 'pnpm', start: 'pnpm run start' });
    expect(
      d({ 'requirements.txt': 'fastapi\nuvicorn', 'main.py': 'app = FastAPI()' }).detection,
    ).toMatchObject({ kind: 'python', framework: 'fastapi', containerPort: 8000, worker: false });
    expect(d({ 'public/index.html': '<p>' }).detection).toMatchObject({ kind: 'static' });
  });

  it('a Vite app without start script becomes a static site built with Node', () => {
    const r = d({ 'package.json': '{"scripts":{"build":"vite build"}}', 'yarn.lock': '' });
    expect(r.detection).toMatchObject({ kind: 'static', build: true, packageManager: 'yarn' });
    expect(r.staticDir).toBe('dist');
  });

  it('a Node Discord bot is a worker', () => {
    expect(
      d({
        'package.json': '{"scripts":{"start":"node bot.js"},"dependencies":{"discord.js":"14"}}',
      }).detection.worker,
    ).toBe(true);
  });

  it('explains when nothing fits', () => {
    expect(d({ 'README.md': '# x' }).problems[0]).toMatch(/Keine Projektart/);
  });
});

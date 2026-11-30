import { PROJECT_INSPECT_FILES, type Modules, type ProjectInspectData } from '@hz/shared';
import {
  enrollAgent,
  inventoryMsg,
  listen,
  metricsMsg,
  until,
  type Received,
  type WsClient,
} from './agent-helpers.js';
import { authHeaders, completeSetup, makeApp, type TestApp } from './helpers.js';
import type { CiLookup } from '../src/projects/service.js';

export const TS_IP = '100.64.0.5';

/** A commit of the fake repository: top-level files (name -> content; null = folder). */
export type FakeCommit = Record<string, string | null>;

export interface ProjectAgent {
  /** sha -> files. */
  commits: Map<string, FakeCommit>;
  head: string;
  /** Host ports whose HTTP check fails. */
  failingPorts: Set<number>;
  /** Exit code of the next builds (default 0). */
  buildCode: number;
  /** Text the fake build prints (e.g. a secret to check redaction). */
  buildOutput: string;
  /** Several output chunks instead of buildOutput (secrets split over chunks). */
  buildChunks?: string[];
  /** Compose service -> running. */
  running: Map<string, { startedAt: string; restartCount: number }>;
  images: Set<string>;
  /** Runtime log text (container.logs). */
  runtimeLog: string;
}

export interface ProjectsSetup {
  t: TestApp;
  cookie: string;
  secret: string;
  agent: WsClient;
  serverId: string;
  rpcs: Received[];
  fake: ProjectAgent;
  headers: Record<string, string>;
  idle: () => Promise<void>;
}

export function sha(n: number): string {
  return n.toString(16).repeat(40).slice(0, 40);
}

export function inspectData(commitSha: string, files: FakeCommit): ProjectInspectData {
  const entries = Object.entries(files).map(([name, v]) => ({
    name: name.split('/')[0] ?? name,
    type: v === null || name.includes('/') ? ('dir' as const) : ('file' as const),
  }));
  const uniq = [...new Map(entries.map((e) => [e.name, e])).values()];
  const content: ProjectInspectData['files'] = {};
  for (const [k, v] of Object.entries(files)) {
    if (v !== null && (PROJECT_INSPECT_FILES as readonly string[]).includes(k))
      (content as Record<string, string>)[k] = v;
  }
  const sub = (dir: string) =>
    Object.keys(files)
      .filter((k) => k.startsWith(`${dir}/`))
      .map((k) => k.slice(dir.length + 1));
  return {
    sha: commitSha,
    entries: uniq,
    sub: { public: sub('public'), dist: sub('dist') },
    files: content,
    tooLarge: [],
  };
}

/** Core with module `projects` on, an admin and a fake agent that behaves like project.ts. */
export async function withProjects(
  clients: WsClient[],
  opts: { modules?: Partial<Modules>; stubDomains?: boolean; ci?: CiLookup } = {},
): Promise<ProjectsSetup> {
  const t = await makeApp({
    modules: { projects: true, ...opts.modules },
    features: {
      projects: {
        gateTickMs: 20_000,
        workerGateMs: 30_000,
        sleep: async () => undefined,
        ...(opts.ci ? { ci: opts.ci } : {}),
      },
    },
  });
  const admin = await completeSetup(t);
  const url = await listen(t);
  const e = await enrollAgent(t, url, admin.cookie);
  clients.push(e.agent);
  const rpcs: Received[] = [];
  const fake: ProjectAgent = {
    commits: new Map(),
    head: sha(1),
    failingPorts: new Set(),
    buildCode: 0,
    buildOutput: 'Step 1/5 : FROM node\n',
    running: new Map(),
    images: new Set(),
    runtimeLog: '',
  };
  let seq = 0;
  const pongs = { n: 0 };
  e.agent.ws.on('message', (data) => {
    const m = JSON.parse(String(data)) as Received;
    if (m.type === 'pong') pongs.n += 1;
    if (m.type === 'ping') e.agent.send({ type: 'pong', ts: m.ts });
    if (m.type !== 'rpc') return;
    rpcs.push(m);
    const id = m.id as string;
    const params = m.params as Record<string, unknown>;
    const ok = (d: unknown) => e.agent.send({ type: 'rpc.result', id, ok: true, data: d });
    const fail = (code: string, message: string) =>
      e.agent.send({ type: 'rpc.result', id, ok: false, error: { code, message } });
    switch (m.action as string) {
      case 'project.inspect': {
        const want = (params.sha as string | undefined) ?? fake.head;
        const files = fake.commits.get(want);
        if (!files) return fail('not_found', 'commit not found');
        return ok(inspectData(want, files));
      }
      case 'project.build': {
        ok({ streamId: id });
        for (const chunk of fake.buildChunks ?? [fake.buildOutput])
          e.agent.send({ type: 'stream.data', streamId: id, channel: 'stdout', chunk });
        if (fake.buildCode === 0)
          fake.images.add(`hz-project-${String(params.name)}:${String(params.sha).slice(0, 12)}`);
        e.agent.send({ type: 'stream.end', streamId: id, code: fake.buildCode });
        return;
      }
      case 'project.status':
        return ok({
          containers: [...fake.running.entries()].map(([service, c]) => ({
            name: `hzp-${String(params.name)}-${service.replace('app-', '')}`,
            service,
            state: 'running',
            running: true,
            startedAt: c.startedAt,
            restartCount: c.restartCount,
          })),
          images: [...fake.images],
        });
      case 'project.cleanup':
        return ok({ removed: 0 });
      case 'project.remove':
        return ok({ removed: true });
      case 'compose.write': {
        const files = params.files as Record<string, string>;
        const compose = files['compose.yml'] ?? '';
        const services = [...compose.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((x) => x[1] ?? '');
        (fake as ProjectAgent & { pending?: string[] }).pending = services;
        return ok({ dir: params.dir, files: Object.keys(files) });
      }
      case 'compose.up': {
        const services = (fake as ProjectAgent & { pending?: string[] }).pending ?? [];
        for (const s of [...fake.running.keys()]) if (!services.includes(s)) fake.running.delete(s);
        for (const s of services)
          if (!fake.running.has(s))
            fake.running.set(s, {
              startedAt: `2026-11-30T00:00:${String(seq++ % 60).padStart(2, '0')}Z`,
              restartCount: 0,
            });
        return ok({ output: '' });
      }
      case 'compose.down':
        fake.running.clear();
        return ok({ output: '' });
      case 'check.http': {
        const port = Number(new URL(String(params.url)).port);
        return ok(
          fake.failingPorts.has(port)
            ? { ok: false, ms: null, status: 502 }
            : { ok: true, ms: 3, status: 200 },
        );
      }
      case 'proxy.set': {
        const routes = params.routes as { host: string }[];
        return ok({
          routes: routes.map((r) => ({ host: r.host, status: 'waiting_cert' })),
          running: routes.length > 0,
        });
      }
      case 'deploy.key':
        return ok({ publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample project' });
      case 'container.logs': {
        ok({ streamId: id });
        e.agent.send({
          type: 'stream.data',
          streamId: id,
          channel: 'stdout',
          chunk: fake.runtimeLog,
        });
        e.agent.send({ type: 'stream.end', streamId: id, code: 0 });
        return;
      }
      default:
        return fail('not_allowed', 'unexpected');
    }
  });
  const sync = async (): Promise<void> => {
    const before = pongs.n;
    e.agent.send({ type: 'ping', ts: new Date(t.clock.t).toISOString() });
    await until(() => pongs.n > before);
  };
  e.agent.send(metricsMsg({ ramPct: 40 }));
  e.agent.send(inventoryMsg());
  await sync();
  const svc = t.app.hzCore.features.projects.service;
  if (opts.stubDomains !== false) stubDomains(t);
  return {
    t,
    ...admin,
    agent: e.agent,
    serverId: e.serverId,
    rpcs,
    fake,
    headers: authHeaders(admin.cookie),
    idle: async () => {
      await sync();
      await svc.idle();
      await sync();
      await svc.idle();
    },
  };
}

export function rpcsOf(s: ProjectsSetup, action: string): Received[] {
  return s.rpcs.filter((r) => r.action === action);
}

export function req(
  s: ProjectsSetup,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  return s.t.app.inject({ method, url, headers: s.headers, ...(payload ? { payload } : {}) });
}

export const NODE_APP: FakeCommit = {
  'package.json': JSON.stringify({
    name: 'app',
    scripts: { start: 'node server.js', build: 'tsc' },
    dependencies: { express: '4.21.0' },
  }),
  'package-lock.json': '{}',
  'server.js': 'require("express")().listen(process.env.PORT)',
};

export const PYTHON_BOT: FakeCommit = {
  'requirements.txt': 'discord.py==2.4.0\n',
  'bot.py': 'import discord\nclient = discord.Client(intents=None)\n',
};

export const STATIC_SITE: FakeCommit = {
  'index.html': '<!doctype html><title>x</title>',
  'style.css': 'body{}',
};

/** Records created by the stubbed domains module (ownerRef -> name). */
export interface DomainStub {
  records: Map<string, string>;
  certs: Set<string>;
}

/**
 * The M20 domains module with a provider for every name: records and certificates are
 * only remembered (the real provider/ACME flow has its own tests in domains.test.ts).
 */
export function stubDomains(t: TestApp): DomainStub {
  const d = t.app.hzCore.features.domains.service;
  const stub: DomainStub = { records: new Map(), certs: new Set() };
  let n = 0;
  Object.assign(d, {
    isEnabled: () => true,
    providerForName: () => 'prov1',
    ensureRecord: async (r: { ownerRef: string; name: string }) => {
      stub.records.set(r.ownerRef, r.name);
    },
    removeRecord: async (ownerRef: string) => {
      stub.records.delete(ownerRef);
    },
    relayRecord: (ownerRef: string) =>
      stub.records.has(ownerRef) ? { status: 'ok', lastError: null } : undefined,
    createCertificate: () => {
      n += 1;
      stub.certs.add(`cert${n}`);
      return { id: `cert${n}` };
    },
    deleteCertificate: async (id: string) => {
      stub.certs.delete(id);
    },
    certificate: () => ({ status: 'valid', lastError: null }),
  });
  return stub;
}

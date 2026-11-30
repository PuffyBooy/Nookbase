import type { ContainerInfo, Inventory } from '@hz/shared';
import type { AiProviderClient, AiRequest, ProviderConfig } from '../src/ai/providers.js';
import type { AiFetch, AiFetchInit } from '../src/ai/providers.js';
import {
  enrollAgent,
  inventoryMsg,
  listen,
  until,
  type Received,
  type WsClient,
} from './agent-helpers.js';
import { info } from './container-helpers.js';
import { authHeaders, completeSetup, makeApp, type TestApp } from './helpers.js';

/** A fake model: answers with `answer` (string or JSON value), records every request. */
export interface FakeModel {
  requests: (AiRequest & { cfg: ProviderConfig })[];
  answer: unknown;
  fail: Error | null;
  usage: { inputTokens: number; outputTokens: number };
  provider: (cfg: ProviderConfig) => AiProviderClient;
}

export function fakeModel(answer: unknown = { text: 'Alles ruhig.', suggestions: [] }): FakeModel {
  const m: FakeModel = {
    requests: [],
    answer,
    fail: null,
    usage: { inputTokens: 1000, outputTokens: 200 },
    provider: (cfg) => ({
      complete: async (req) => {
        m.requests.push({ ...req, cfg });
        if (m.fail) throw m.fail;
        return {
          json: typeof m.answer === 'string' ? m.answer : JSON.stringify(m.answer),
          ...m.usage,
        };
      },
    }),
  };
  return m;
}

/** A fake HTTP transport for the real provider clients. Never touches the network. */
export interface FakeFetch {
  calls: { url: string; init: AiFetchInit }[];
  status: number;
  body: string;
  fetch: AiFetch;
}

export function fakeFetch(body: unknown, status = 200): FakeFetch {
  const f: FakeFetch = {
    calls: [],
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    fetch: async (url, init) => {
      f.calls.push({ url, init });
      return { status: f.status, text: async () => f.body };
    },
  };
  return f;
}

export interface AiSetup {
  t: TestApp;
  cookie: string;
  secret: string;
  agent: WsClient;
  serverId: string;
  rpcs: Received[];
}

export const webapp = (over: Partial<ContainerInfo> = {}): ContainerInfo =>
  info('webapp', {
    image: 'webapp:latest',
    health: 'healthy',
    cpuLimit: null,
    ports: [{ privatePort: 3000, publicPort: 3000, ip: '0.0.0.0', proto: 'tcp' }],
    ...over,
  });

export async function withAi(
  clients: WsClient[],
  opts: {
    model?: FakeModel;
    fetch?: AiFetch;
    containers?: ContainerInfo[];
    inventory?: Partial<Inventory>;
    ai?: boolean;
    captureLogs?: boolean;
  } = {},
): Promise<AiSetup> {
  const t = await makeApp({
    modules: { ai: opts.ai ?? true },
    ...(opts.model ? { aiProvider: opts.model.provider } : {}),
    ...(opts.fetch ? { aiFetch: opts.fetch } : {}),
    ...(opts.captureLogs ? { captureLogs: true } : {}),
  });
  const admin = await completeSetup(t);
  const url = await listen(t);
  const e = await enrollAgent(t, url, admin.cookie);
  clients.push(e.agent);
  const rpcs: Received[] = [];
  e.agent.ws.on('message', (data) => {
    const m = JSON.parse(String(data)) as Received;
    if (m.type !== 'rpc') return;
    rpcs.push(m);
    const p = m.params as { cpus?: number };
    e.agent.send({
      type: 'rpc.result',
      id: m.id,
      ok: true,
      data: m.action === 'container.limit' ? { cpus: p.cpus } : null,
    });
  });
  const list = opts.containers ?? [webapp()];
  e.agent.send(inventoryMsg({ containers: list, ...opts.inventory }));
  await until(() => t.app.hzCore.containers.list().length === list.length);
  t.app.hzCore.advisor.evaluate();
  return { t, ...admin, agent: e.agent, serverId: e.serverId, rpcs };
}

export function req(
  s: AiSetup,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
) {
  return s.t.app.inject({
    method,
    url,
    headers: authHeaders(s.cookie),
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  });
}

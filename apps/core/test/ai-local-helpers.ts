import type { SystemInfo } from '@hz/shared';
import { fileURLToPath } from 'node:url';
import type { LocalFetch, LocalFetchInit } from '../src/ai/local/ollama.js';
import { stepUp, until, type WsClient } from './agent-helpers.js';
import { fakeModel, type FakeModel } from './ai-helpers.js';
import { withApps, type AppsSetup } from './apps-helpers.js';

/** The real built-in templates (with templates/apps/ollama). */
export const REPO_APPS = fileURLToPath(new URL('../../../templates/apps', import.meta.url));

/** A fake Ollama: answers the allowed paths, records every call, never hits the network. */
export interface FakeOllama {
  calls: { url: string; init: LocalFetchInit }[];
  models: { name: string; size: number }[];
  /** Override per path ("/api/pull"): status and body. */
  override: Map<string, { status: number; body: string }>;
  evalCount: number;
  evalNs: number;
  fetch: LocalFetch;
}

export function fakeOllama(): FakeOllama {
  const f: FakeOllama = {
    calls: [],
    models: [],
    override: new Map(),
    evalCount: 64,
    evalNs: 8e9,
    fetch: async (url, init) => {
      f.calls.push({ url, init });
      const path = new URL(url).pathname;
      const o = f.override.get(path);
      const send = (status: number, body: string) => ({
        status,
        text: async (max: number) => body.slice(0, max + 1),
      });
      if (o) return send(o.status, o.body);
      const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      switch (path) {
        case '/api/tags':
          return send(
            200,
            JSON.stringify({ models: f.models.map((m) => ({ ...m, model: m.name })) }),
          );
        case '/api/pull': {
          const name = String(body.model);
          if (!f.models.some((m) => m.name === name)) f.models.push({ name, size: 1_000_000_000 });
          return send(200, JSON.stringify({ status: 'success' }));
        }
        case '/api/generate':
          return send(
            200,
            JSON.stringify({
              response: 'Ein Heimserver.',
              eval_count: f.evalCount,
              eval_duration: f.evalNs,
              prompt_eval_count: 20,
              prompt_eval_duration: 1e9,
              load_duration: 2e9,
            }),
          );
        default:
          return send(404, '{}');
      }
    },
  };
  return f;
}

export interface LocalSetup extends AppsSetup {
  ollama: FakeOllama;
  model: FakeModel;
}

/** App-Store test agent with 4 cores, AVX2, 16 GB (40 % used) and a fake Ollama. */
export async function withLocalAi(
  clients: WsClient[],
  opts: {
    system?: Partial<SystemInfo>;
    ramPct?: number;
    ai?: boolean;
    model?: FakeModel;
    noTailscaleIp?: boolean;
    arch?: string;
  } = {},
): Promise<LocalSetup> {
  const ollama = fakeOllama();
  const model = opts.model ?? fakeModel();
  const s = await withApps(clients, {
    templatesDir: REPO_APPS,
    modules: { ai: opts.ai ?? true },
    system: { cpuCores: 4, cpuAvx2: true, cpuModel: 'Intel Core i5-6500T', ...opts.system },
    ...(opts.ramPct !== undefined ? { ramPct: opts.ramPct } : {}),
    ...(opts.noTailscaleIp ? { noTailscaleIp: true } : {}),
    ...(opts.arch ? { arch: opts.arch } : {}),
    app: {
      aiLocalFetch: (url, init) => ollama.fetch(url, init),
      aiLocalSleep: () => new Promise((r) => setTimeout(r, 5)),
      // Late bound: a test may wrap model.provider after the start.
      aiProvider: (cfg) => model.provider(cfg),
    },
  });
  return { ...s, ollama, model };
}

/** Installs the local AI (with step-up) and waits until it is ready or failed. */
export async function installLocal(
  s: LocalSetup,
  model = 'qwen2.5:3b-instruct-q4_K_M',
): Promise<void> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await s.t.app.inject({
    method: 'POST',
    url: '/api/ai/local/install',
    headers: s.headers,
    payload: { serverId: s.serverId, model },
  });
  if (res.statusCode !== 202) throw new Error(`install ${res.statusCode} ${res.body}`);
  const local = s.t.app.hzCore.localAi;
  await until(() => ['ready', 'error'].includes(local.stateOf()), 5000);
  await local.idle();
}

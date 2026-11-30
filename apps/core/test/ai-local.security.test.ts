import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { appTemplateMetaSchema, LOCAL_AI_MODELS, OLLAMA_PATHS } from '@hz/shared';
import {
  defaultLocalFetch,
  ollamaBase,
  ollamaCall,
  OllamaError,
  type LocalFetch,
} from '../src/ai/local/ollama.js';
import { stepUp, until, type WsClient } from './agent-helpers.js';
import { appRequest, rpcsOf } from './apps-helpers.js';
import { installLocal, withLocalAi, type LocalSetup } from './ai-local-helpers.js';
import { makeApp, SAME_ORIGIN, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
const servers: http.Server[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  for (const s of servers.splice(0)) s.close();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withLocalAi>[1] = {}): Promise<LocalSetup> {
  const s = await withLocalAi(clients, opts);
  t = s.t;
  return s;
}

// Fake secret, split so no scanner takes it for a real one.
const GH_TOKEN = 'ghp_' + 'Q7w8'.repeat(9);

const LOCAL_ROUTES = [
  ['GET', '/api/ai/local'],
  ['POST', '/api/ai/local/check'],
  ['POST', '/api/ai/local/install'],
  ['POST', '/api/ai/local/model'],
  ['POST', '/api/ai/local/benchmark'],
  ['PUT', '/api/ai/local/routing'],
  ['DELETE', '/api/ai/local'],
] as const;

describe('M36 security: module, session, step-up, input', () => {
  it('module ai off: every /api/ai/local route answers 404 module_disabled', async () => {
    const s = await setup({ ai: false });
    for (const [method, url] of LOCAL_ROUTES) {
      const res = await appRequest(s, method, url, method === 'GET' ? undefined : {});
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.json()).toMatchObject({ error: 'module_disabled' });
    }
  });

  it('no route works without a session', async () => {
    t = await makeApp({ modules: { ai: true } });
    const routes = t.app.hzRoutes.filter(
      (r) => r.url.startsWith('/api/ai/local') && r.method !== 'HEAD',
    );
    expect(routes.length).toBe(LOCAL_ROUTES.length);
    for (const r of routes) {
      const res = await t.app.inject({
        method: r.method as 'GET',
        url: r.url,
        headers: SAME_ORIGIN,
        ...(r.method === 'GET' ? {} : { payload: {} }),
      });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it('install, routing and remove need step-up', async () => {
    const s = await setup();
    const install = await appRequest(s, 'POST', '/api/ai/local/install', {
      serverId: s.serverId,
      model: 'qwen2.5:3b-instruct-q4_K_M',
    });
    expect(install.statusCode).toBe(403);
    expect(install.json()).toMatchObject({ error: 'step_up_required' });
    expect(rpcsOf(s, 'compose.write')).toHaveLength(0);
    const routing = await appRequest(s, 'PUT', '/api/ai/local/routing', { routing: 'cloud_only' });
    expect(routing.statusCode).toBe(403);
    const del = await appRequest(s, 'DELETE', '/api/ai/local', { confirmName: 'ki-ollama' });
    expect(del.statusCode).toBe(403);
  });

  it('a model outside the list is refused (400) on install and switch', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    for (const model of ['llama3.1:70b', 'qwen2.5:3b', 'evil/model:latest', '../x']) {
      const r = await appRequest(s, 'POST', '/api/ai/local/install', {
        serverId: s.serverId,
        model,
      });
      expect(r.statusCode, model).toBe(400);
      const m = await appRequest(s, 'POST', '/api/ai/local/model', { model });
      expect(m.statusCode, model).toBe(400);
    }
    const extra = await appRequest(s, 'POST', '/api/ai/local/install', {
      serverId: s.serverId,
      model: 'qwen2.5:3b-instruct-q4_K_M',
      bind: 'all',
    });
    expect(extra.statusCode).toBe(400);
    expect(rpcsOf(s, 'compose.write')).toHaveLength(0);
  });

  it('a too weak server is refused before anything is written', async () => {
    const s = await setup({ system: { cpuCores: 1 } });
    await stepUp(s.t, s.secret, s.cookie);
    const r = await appRequest(s, 'POST', '/api/ai/local/install', {
      serverId: s.serverId,
      model: 'qwen2.5:1.5b-instruct-q4_K_M',
    });
    expect(r.statusCode).toBe(409);
    expect(rpcsOf(s, 'compose.write')).toHaveLength(0);
  });

  it('x86 without AVX2 is refused', async () => {
    const s = await setup({ system: { cpuAvx2: false } });
    const c = await appRequest(s, 'POST', '/api/ai/local/check', { serverId: s.serverId });
    expect(c.json()).toMatchObject({ verdict: 'too_weak', recommended: null });
  });

  it('the 3B model is refused where only the small one fits', async () => {
    const s = await setup({ system: { cpuCores: 2 } });
    await stepUp(s.t, s.secret, s.cookie);
    const r = await appRequest(s, 'POST', '/api/ai/local/install', {
      serverId: s.serverId,
      model: 'llama3.2:3b-instruct-q4_K_M',
    });
    expect(r.statusCode).toBe(409);
  });
});

describe('M36 security: bind never 0.0.0.0', () => {
  it('the template only allows tailnet', async () => {
    const s = await setup();
    const tpl = await appRequest(s, 'GET', '/api/apps/templates/ollama');
    const meta = appTemplateMetaSchema.parse((tpl.json() as { meta: unknown }).meta);
    expect(meta.binds).toEqual(['tailnet']);
  });

  it.each(['all', 'localhost'])('App-Store install of ollama with bind %s: 400', async (bind) => {
    const s = await setup();
    const body = {
      templateId: 'ollama',
      serverId: s.serverId,
      appId: 'mein-ollama',
      name: 'Ollama',
      bind,
    };
    const preview = await appRequest(s, 'POST', '/api/apps/templates/ollama/preview', body);
    expect((preview.json() as { problems: string[] }).problems).toContain(
      'Diese Bind-Adresse ist für die Vorlage nicht erlaubt',
    );
    const r = await appRequest(s, 'POST', '/api/apps', body);
    expect(r.statusCode).toBe(400);
    expect(rpcsOf(s, 'compose.write')).toHaveLength(0);
  });

  it('port 11434 is fixed: not at install, not later through "Werte ändern"', async () => {
    const s = await setup();
    const body = {
      templateId: 'ollama',
      serverId: s.serverId,
      appId: 'mein-ollama',
      name: 'Ollama',
      bind: 'tailnet',
      params: { API_PORT: 12000 },
    };
    const r = await appRequest(s, 'POST', '/api/apps', body);
    expect(r.statusCode).toBe(400);
    await installLocal(s);
    const appId = s.t.app.hzCore.features.apps.service.list()[0]?.id ?? '';
    await stepUp(s.t, s.secret, s.cookie);
    const upd = await appRequest(s, 'PUT', `/api/apps/${appId}/params`, {
      params: { API_PORT: 12000 },
    });
    expect(upd.statusCode).toBe(400);
    const same = await appRequest(s, 'PUT', `/api/apps/${appId}/params`, {
      params: { CPUS: 2 },
    });
    expect(same.statusCode).toBe(202);
    await s.idle();
    const env = (rpcsOf(s, 'compose.write').at(-1)?.params as { files: Record<string, string> })
      .files['.env'];
    expect(env).toContain("API_PORT='11434'");
  });

  it('without a Tailscale IP there is no install (no fallback to another bind)', async () => {
    const s = await setup({ noTailscaleIp: true });
    const c = await appRequest(s, 'POST', '/api/ai/local/check', { serverId: s.serverId });
    expect(c.json()).toMatchObject({ verdict: 'too_weak', hasTailscaleIp: false });
    await stepUp(s.t, s.secret, s.cookie);
    const r = await appRequest(s, 'POST', '/api/ai/local/install', {
      serverId: s.serverId,
      model: 'qwen2.5:1.5b-instruct-q4_K_M',
    });
    expect(r.statusCode).toBe(409);
    expect(rpcsOf(s, 'compose.write')).toHaveLength(0);
  });
});

describe('M36 security: the Ollama client', () => {
  it('only a Tailscale IPv4 as host, fixed port', () => {
    expect(ollamaBase('100.64.0.5')).toBe('http://100.64.0.5:11434');
    expect(ollamaBase('100.127.255.1')).toBe('http://100.127.255.1:11434');
    for (const bad of [
      null,
      '0.0.0.0',
      '127.0.0.1',
      '10.0.0.5',
      '192.168.1.2',
      '100.63.0.1',
      '100.128.0.1',
      '8.8.8.8',
      'heimserver.tail1234.ts.net',
      'fd7a:115c:a1e0::1',
      '100.64.0.5:80',
      '100.64.0.5/evil',
    ]) {
      expect(() => ollamaBase(bad), String(bad)).toThrow(OllamaError);
    }
  });

  it('only the allowlisted methods and paths, without query strings', async () => {
    const seen: string[] = [];
    const f: LocalFetch = async (url, init) => {
      seen.push(`${init.method} ${url}`);
      expect(init.redirect).toBe('error');
      return { status: 200, text: async () => '{}' };
    };
    for (const call of Object.keys(OLLAMA_PATHS) as (keyof typeof OLLAMA_PATHS)[]) {
      await ollamaCall(f, '100.64.0.5', call, {}, 1000);
    }
    expect(seen.sort()).toEqual(
      [
        'GET http://100.64.0.5:11434/api/tags',
        'POST http://100.64.0.5:11434/api/chat',
        'POST http://100.64.0.5:11434/api/generate',
        'POST http://100.64.0.5:11434/api/pull',
        'POST http://100.64.0.5:11434/api/show',
      ].sort(),
    );
    expect(Object.values(OLLAMA_PATHS).map((p) => p.path)).not.toContain('/api/delete');
  });

  it('3xx, errors, oversize and broken answers become fixed texts without the body', async () => {
    const answer =
      (status: number, body: string): LocalFetch =>
      async () => ({
        status,
        text: async (max) => body.slice(0, max + 1),
      });
    const kinds: [LocalFetch, string][] = [
      [answer(302, 'Location: http://evil'), 'bad_status'],
      [answer(500, GH_TOKEN), 'bad_status'],
      [answer(200, 'x'.repeat(1024 * 1024 + 10)), 'bad_answer'],
      [answer(200, `not json ${GH_TOKEN}`), 'bad_answer'],
      [
        async () => {
          throw Object.assign(new Error('t'), { name: 'TimeoutError' });
        },
        'timeout',
      ],
      [
        async () => {
          throw new Error(`connect ECONNREFUSED ${GH_TOKEN}`);
        },
        'unreachable',
      ],
    ];
    for (const [f, kind] of kinds) {
      const err = await ollamaCall(f, '100.64.0.5', 'tags', null, 1000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(OllamaError);
      expect((err as OllamaError).kind).toBe(kind);
      expect((err as OllamaError).message).not.toContain(GH_TOKEN);
    }
  });

  it('default transport: never follows redirects and caps the body', async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits += 1;
      if (req.url === '/api/tags') {
        res.writeHead(302, { location: '/elsewhere' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('y'.repeat(3 * 1024 * 1024));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    const init = {
      method: 'GET' as const,
      headers: {},
      signal: AbortSignal.timeout(5000),
      redirect: 'error' as const,
    };
    await expect(defaultLocalFetch(`http://127.0.0.1:${port}/api/tags`, init)).rejects.toThrow();
    expect(hits).toBe(1);
    const big = await defaultLocalFetch(`http://127.0.0.1:${port}/api/show`, init);
    const text = await big.text(1024 * 1024);
    expect(text.length).toBeLessThan(1024 * 1024 + 128 * 1024);
  });

  it('a pulled model larger than listed is not used', async () => {
    const s = await setup();
    const small = LOCAL_AI_MODELS.find((m) => m.id === 'qwen2.5:3b-instruct-q4_K_M');
    s.ollama.override.set('/api/tags', {
      status: 200,
      body: JSON.stringify({
        models: [{ name: 'qwen2.5:3b-instruct-q4_K_M', size: (small?.sizeBytes ?? 0) * 2 }],
      }),
    });
    await installLocal(s);
    expect(s.t.app.hzCore.localAi.stateOf()).toBe('error');
    expect(s.t.app.hzCore.localAi.target()).toBeNull();
  });

  it('the pull asks for exactly the listed model name', async () => {
    const s = await setup();
    await installLocal(s);
    const pulls = s.ollama.calls.filter((c) => c.url.endsWith('/api/pull'));
    expect(pulls).toHaveLength(1);
    expect(JSON.parse(pulls[0]?.init.body ?? '{}')).toEqual({
      model: 'qwen2.5:3b-instruct-q4_K_M',
      stream: false,
    });
  });
});

describe('M36 security: data and load', () => {
  it('local requests go through the same redactor', async () => {
    const s = await setup();
    await installLocal(s);
    const r = await appRequest(s, 'POST', '/api/ai/ask', {
      question: `Ist ${GH_TOKEN} sicher?`,
    });
    expect(r.statusCode).toBe(200);
    const req = s.model.requests.at(-1);
    expect(req?.cfg.provider).toBe('ollama');
    expect(req?.input).not.toContain(GH_TOKEN);
    const preview = await appRequest(s, 'POST', '/api/ai/preview', {
      question: `Ist ${GH_TOKEN} sicher?`,
    });
    const p = preview.json() as { input: string; redactions: number; scope: string };
    expect(p.input).not.toContain(GH_TOKEN);
    expect(p.redactions).toBeGreaterThan(0);
    expect(p.scope).toBe('home');
  });

  it('local_only never reaches the cloud, even with a key and the local model down', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/key', { key: 'sk-test-' + 'x'.repeat(20) });
    await installLocal(s);
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/local/routing', { routing: 'local_only' });
    const p = await appRequest(s, 'POST', '/api/ai/preview', {});
    expect(p.json()).toMatchObject({ scope: 'home', fallback: null });
    s.model.fail = new Error('down');
    await appRequest(s, 'POST', '/api/ai/ask', { question: 'Hallo?' });
    expect(s.model.requests.every((x) => x.cfg.provider === 'ollama')).toBe(true);
  });

  it('concurrency 1: a second local request while one runs gets 409 busy (local_only)', async () => {
    const s = await setup();
    await installLocal(s);
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/local/routing', { routing: 'local_only' });
    let open: (() => void) | null = null;
    const inner = s.model.provider;
    s.model.provider = (cfg) => ({
      complete: async (req) => {
        await new Promise<void>((r) => {
          open = r;
        });
        return inner(cfg).complete(req);
      },
    });
    const first = appRequest(s, 'POST', '/api/ai/ask', { question: 'Erste Frage?' });
    await until(() => open !== null);
    const second = await appRequest(s, 'POST', '/api/ai/ask', { question: 'Zweite Frage?' });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: 'busy' });
    const bench = await appRequest(s, 'POST', '/api/ai/local/benchmark', {});
    expect(bench.statusCode).toBe(409);
    (open as unknown as () => void)();
    expect((await first).statusCode).toBe(200);
  });

  it('busy local model with a cloud key: local_then_cloud goes to the cloud', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/key', { key: 'sk-test-' + 'x'.repeat(20) });
    await installLocal(s);
    const release = s.t.app.hzCore.localAi.acquire();
    expect(release).not.toBeNull();
    await appRequest(s, 'POST', '/api/ai/ask', { question: 'Cloud bitte?' });
    expect(s.model.requests.at(-1)?.cfg.provider).toBe('anthropic');
    release?.();
  });

  it('status never echoes the request body and holds no secrets', async () => {
    const s = await setup();
    await installLocal(s);
    await stepUp(s.t, s.secret, s.cookie);
    const r = await appRequest(s, 'PUT', '/api/ai/local/routing', {
      routing: 'local_only',
      note: GH_TOKEN,
    });
    expect(r.statusCode).toBe(400);
    const st = await appRequest(s, 'GET', '/api/ai/local');
    expect(st.body).not.toContain(GH_TOKEN);
  });
});

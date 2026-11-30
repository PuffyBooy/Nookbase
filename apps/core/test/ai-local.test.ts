import { afterEach, describe, expect, it } from 'vitest';
import {
  aiPreviewSchema,
  localAiCheckSchema,
  localAiStatusSchema,
  type LocalAiCheck,
} from '@hz/shared';
import { assessServer, freeDiskMbFor } from '../src/ai/local/check.js';
import { AiError } from '../src/ai/providers.js';
import { writeSetting } from '../src/db/settings.js';
import { stepUp, until, type WsClient } from './agent-helpers.js';
import { appRequest, rpcsOf } from './apps-helpers.js';
import { installLocal, withLocalAi, type LocalSetup } from './ai-local-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withLocalAi>[1] = {}): Promise<LocalSetup> {
  const s = await withLocalAi(clients, opts);
  t = s.t;
  return s;
}

const base = {
  serverId: 'srv-aaaaaaaaaaaa',
  serverName: 'thinkcentre',
  online: true,
  hasTailscaleIp: true,
  arch: 'amd64',
  cores: 4,
  cpuModel: 'Intel Core i5-6500T',
  avx2: true,
  freeRamMb: 6144,
  totalRamMb: 16384,
  freeDiskMb: 100_000,
};

describe('M36 performance check (pure)', () => {
  it('4 cores, AVX2, 6 GB free: ok, recommends 3B', () => {
    const c = assessServer(base);
    expect(c.verdict).toBe('ok');
    expect(c.recommended).toBe('qwen2.5:3b-instruct-q4_K_M');
    expect(c.fits).toContain('qwen2.5:1.5b-instruct-q4_K_M');
    expect(localAiCheckSchema.parse(c)).toEqual(c);
  });

  it('2 cores and 3 GB: weak, recommends 1.5B', () => {
    const c = assessServer({ ...base, cores: 2, freeRamMb: 3000 });
    expect(c.verdict).toBe('weak');
    expect(c.recommended).toBe('qwen2.5:1.5b-instruct-q4_K_M');
    expect(c.fits).not.toContain('qwen2.5:3b-instruct-q4_K_M');
  });

  it.each<[string, Partial<LocalAiCheck>]>([
    ['1 core', { cores: 1 }],
    ['no AVX2', { avx2: false }],
    ['1 GB RAM', { freeRamMb: 1024 }],
    ['2 GB disk', { freeDiskMb: 2048 }],
    ['offline', { online: false }],
    ['no tailnet IP', { hasTailscaleIp: false }],
    ['armhf', { arch: 'armhf' }],
  ])('refuses: %s', (_name, over) => {
    const c = assessServer({ ...base, ...over } as typeof base);
    expect(c.verdict).toBe('too_weak');
    expect(c.recommended).toBeNull();
    expect(c.fits).toEqual([]);
    expect(c.reasons.length).toBeGreaterThan(0);
  });

  it('unknown AVX2 (old agent): weak, the small model', () => {
    const c = assessServer({ ...base, avx2: null });
    expect(c.verdict).toBe('weak');
    expect(c.recommended).toBe('qwen2.5:1.5b-instruct-q4_K_M');
  });

  it('arm64 does not need AVX2', () => {
    expect(assessServer({ ...base, arch: 'arm64', avx2: null }).verdict).toBe('ok');
  });

  it('disk of the app folder: longest mount prefix', () => {
    const MIB = 1024 * 1024;
    const disks = [
      { mount: '/', usedBytes: 90 * 1024 * MIB, totalBytes: 100 * 1024 * MIB },
      { mount: '/opt', usedBytes: 0, totalBytes: 50 * 1024 * MIB },
      { mount: '/opt/homelab-x', usedBytes: 0, totalBytes: 1 * MIB },
    ];
    expect(freeDiskMbFor(disks, '/opt/homelab/apps/ki-ollama')).toBe(50 * 1024);
    expect(freeDiskMbFor([], '/opt')).toBeNull();
  });
});

describe('M36 local AI end to end (fake agent, fake Ollama)', () => {
  it('check on the server: ok with 3B; install, pull, benchmark, ready', async () => {
    const s = await setup();
    const check = await appRequest(s, 'POST', '/api/ai/local/check', { serverId: s.serverId });
    expect(check.statusCode).toBe(200);
    expect(check.json()).toMatchObject({
      verdict: 'ok',
      recommended: 'qwen2.5:3b-instruct-q4_K_M',
      avx2: true,
      cores: 4,
    });

    await installLocal(s);
    const st = localAiStatusSchema.parse((await appRequest(s, 'GET', '/api/ai/local')).json());
    expect(st.state).toBe('ready');
    expect(st.model).toBe('qwen2.5:3b-instruct-q4_K_M');
    expect(st.pulled).toEqual(['qwen2.5:3b-instruct-q4_K_M']);
    expect(st.routing).toBe('local_then_cloud');
    expect(st.host).toBe('100.64.0.5:11434');
    expect(st.benchmark?.tokensPerSec).toBe(8);
    expect(st.benchmark?.verdict).toBe('ok');
    expect(st.benchmark?.text).toContain('8 Tokens/s');

    // The app went through the App-Store path: compose.write with the template.
    const write = rpcsOf(s, 'compose.write')[0];
    expect(write?.params).toMatchObject({ dir: '/opt/homelab/apps/ki-ollama' });
    const files = (write?.params as { files: Record<string, string> }).files;
    expect(files['compose.yml']).toContain('image: ollama/ollama:0.40.19');
    expect(files['compose.yml']).toContain("'${BIND}:${API_PORT}:11434'");
    expect(files['.env']).toContain("BIND='100.64.0.5'");
    expect(files['.env']).toContain("CPUS='3'");
    expect(files['.env']).toContain("MEM_LIMIT_MB='4608'");
    expect(files['.env']).not.toContain('0.0.0.0');

    // Only allowlisted calls, all to the tailnet IP and the fixed port.
    for (const c of s.ollama.calls) {
      expect(c.url.startsWith('http://100.64.0.5:11434/api/')).toBe(true);
      expect(c.init.redirect).toBe('error');
    }
    const paths = new Set(s.ollama.calls.map((c) => new URL(c.url).pathname));
    expect([...paths].every((p) => ['/api/tags', '/api/pull', '/api/generate'].includes(p))).toBe(
      true,
    );
  });

  it('the install job sets priority niedrig (no GET needed)', async () => {
    const s = await setup();
    await installLocal(s);
    const row = s.t.app.hzCore.containers
      .list()
      .find((c) => c.serverId === s.serverId && c.name === 'ki-ollama');
    expect(row).toBeDefined();
    await until(
      () => s.t.app.hzCore.throttle.containerPriority(row?.id ?? '').priority === 'niedrig',
    );
  });

  it('routing local_then_cloud: local first, cloud on timeout; local_only never the cloud', async () => {
    const s = await setup();
    // A cloud key, so the fallback exists.
    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await appRequest(s, 'PUT', '/api/ai/key', { key: 'sk-test-' + 'x'.repeat(20) })).statusCode,
    ).toBe(200);
    await installLocal(s);

    let localFails = true;
    const providers: string[] = [];
    const inner = s.model.provider;
    s.model.provider = (cfg) => {
      const c = inner(cfg);
      return {
        complete: async (req) => {
          providers.push(cfg.provider);
          if (cfg.provider === 'ollama' && localFails) throw new AiError('timeout');
          return c.complete(req);
        },
      };
    };
    const ask = await appRequest(s, 'POST', '/api/ai/ask', { question: 'Wie geht es dem Server?' });
    expect(ask.statusCode).toBe(200);
    expect(providers).toEqual(['ollama', 'anthropic']);
    // Same text to both (the redacted snapshot).
    const reqs = s.model.requests;
    expect(reqs.at(-1)?.cfg.provider).toBe('anthropic');

    localFails = false;
    providers.length = 0;
    await appRequest(s, 'POST', '/api/ai/ask', { question: 'Und jetzt?' });
    expect(providers).toEqual(['ollama']);
    const localReq = s.model.requests.at(-1);
    expect(localReq?.cfg).toMatchObject({
      provider: 'ollama',
      ollamaUrl: 'http://100.64.0.5:11434',
      numCtx: 8192,
    });
    expect(localReq?.maxTokens).toBeLessThanOrEqual(800);

    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await appRequest(s, 'PUT', '/api/ai/local/routing', { routing: 'local_only' })).statusCode,
    ).toBe(200);
    localFails = true;
    providers.length = 0;
    const r = await appRequest(s, 'POST', '/api/ai/ask', { question: 'Nochmal?' });
    expect(r.statusCode).toBe(502);
    expect(providers).toEqual(['ollama']);

    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/local/routing', { routing: 'cloud_only' });
    providers.length = 0;
    await appRequest(s, 'POST', '/api/ai/ask', { question: 'Cloud?' });
    expect(providers).toEqual(['anthropic']);
  });

  it('"Was geht raus?": same redacted text, labelled home, with the fallback', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/key', { key: 'sk-test-' + 'x'.repeat(20) });
    const cloud = aiPreviewSchema.parse(
      (await appRequest(s, 'POST', '/api/ai/preview', {})).json(),
    );
    expect(cloud.scope).toBe('cloud');
    await installLocal(s);
    const p = aiPreviewSchema.parse((await appRequest(s, 'POST', '/api/ai/preview', {})).json());
    expect(p).toMatchObject({
      provider: 'ollama',
      model: 'qwen2.5:3b-instruct-q4_K_M',
      host: '100.64.0.5:11434',
      scope: 'home',
      fallback: { provider: 'anthropic', host: 'api.anthropic.com' },
    });
    expect(p.pseudonymized).toBe(true);
  });

  it('local requests cost nothing and still work with the budget used up', async () => {
    const s = await setup();
    await installLocal(s);
    writeSetting(
      s.t.db.db,
      'ai.usage',
      {
        month: new Date(s.t.clock.t).toISOString().slice(0, 7),
        costEur: 999,
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        recent: [],
      },
      s.t.clock.t,
    );
    const r = await appRequest(s, 'POST', '/api/ai/ask', { question: 'Budget?' });
    expect(r.statusCode).toBe(200);
    expect((r.json() as { usage: { costEur: number } }).usage.costEur).toBe(999);
  });

  it('another listed model: pull and new benchmark', async () => {
    const s = await setup();
    await installLocal(s);
    const r = await appRequest(s, 'POST', '/api/ai/local/model', {
      model: 'qwen2.5:1.5b-instruct-q4_K_M',
    });
    expect(r.statusCode).toBe(202);
    await until(() => s.t.app.hzCore.localAi.stateOf() === 'ready');
    await s.t.app.hzCore.localAi.idle();
    const st = localAiStatusSchema.parse((await appRequest(s, 'GET', '/api/ai/local')).json());
    expect(st.model).toBe('qwen2.5:1.5b-instruct-q4_K_M');
    expect(st.pulled.sort()).toEqual([
      'qwen2.5:1.5b-instruct-q4_K_M',
      'qwen2.5:3b-instruct-q4_K_M',
    ]);
    expect(st.benchmark?.model).toBe('qwen2.5:1.5b-instruct-q4_K_M');
  });

  it('slow benchmark says so', async () => {
    const s = await setup();
    s.ollama.evalNs = 64e9; // 1 token/s
    await installLocal(s);
    const st = localAiStatusSchema.parse((await appRequest(s, 'GET', '/api/ai/local')).json());
    expect(st.benchmark?.verdict).toBe('too_slow');
  });

  it('a failing pull leaves state error with a fixed text', async () => {
    const s = await setup();
    s.ollama.override.set('/api/pull', { status: 500, body: 'secret internals' });
    await installLocal(s);
    const st = localAiStatusSchema.parse((await appRequest(s, 'GET', '/api/ai/local')).json());
    expect(st.state).toBe('error');
    expect(st.lastError).toBe('Modell laden: Ollama hat mit einem Fehler geantwortet.');
  });

  it('uninstall: step-up, name, app.remove with deleteData, state none', async () => {
    const s = await setup();
    await installLocal(s);
    await stepUp(s.t, s.secret, s.cookie);
    const bad = await appRequest(s, 'DELETE', '/api/ai/local', { confirmName: 'falsch' });
    expect(bad.statusCode).toBe(400);
    const r = await appRequest(s, 'DELETE', '/api/ai/local', { confirmName: 'ki-ollama' });
    expect(r.statusCode).toBe(202);
    await until(() => s.t.app.hzCore.localAi.stateOf() === 'none');
    expect(rpcsOf(s, 'app.remove')[0]?.params).toEqual({ appId: 'ki-ollama', deleteData: true });
    const st = localAiStatusSchema.parse((await appRequest(s, 'GET', '/api/ai/local')).json());
    expect(st).toMatchObject({ state: 'none', serverId: null, model: null, host: null });
    // Back to M24: the configured provider.
    const p = aiPreviewSchema.parse((await appRequest(s, 'POST', '/api/ai/preview', {})).json());
    expect(p.provider).toBe('anthropic');
  });

  it('GET status writes nothing (no side effects)', async () => {
    const s = await setup();
    await installLocal(s);
    const before = s.t.db.sqlite
      .prepare("SELECT updated_at FROM settings WHERE key = 'ai.local'")
      .get() as { updated_at: number };
    s.t.clock.advance(60_000);
    await appRequest(s, 'GET', '/api/ai/local');
    const after = s.t.db.sqlite
      .prepare("SELECT updated_at FROM settings WHERE key = 'ai.local'")
      .get() as { updated_at: number };
    expect(after.updated_at).toBe(before.updated_at);
  });

  it('a failed model switch keeps the old model ready', async () => {
    const s = await setup();
    await installLocal(s);
    s.ollama.override.set('/api/pull', { status: 500, body: '{}' });
    const r = await appRequest(s, 'POST', '/api/ai/local/model', {
      model: 'qwen2.5:1.5b-instruct-q4_K_M',
    });
    expect(r.statusCode).toBe(202);
    await s.t.app.hzCore.localAi.idle();
    const st = localAiStatusSchema.parse((await appRequest(s, 'GET', '/api/ai/local')).json());
    expect(st.state).toBe('ready');
    expect(st.model).toBe('qwen2.5:3b-instruct-q4_K_M');
    expect(st.lastError).toContain('Modell laden');
    expect(s.t.app.hzCore.localAi.target()?.model).toBe('qwen2.5:3b-instruct-q4_K_M');
  });

  it('remove is refused (409) while installing or pulling', async () => {
    const s = await setup();
    // The pull never answers until released: the job stays in "pulling".
    let release: (() => void) | null = null;
    const inner = s.ollama.fetch;
    s.ollama.fetch = async (url, init) => {
      if (url.endsWith('/api/pull')) {
        await new Promise<void>((r) => {
          release = r;
        });
      }
      return inner(url, init);
    };
    await stepUp(s.t, s.secret, s.cookie);
    const res = await appRequest(s, 'POST', '/api/ai/local/install', {
      serverId: s.serverId,
      model: 'qwen2.5:3b-instruct-q4_K_M',
    });
    expect(res.statusCode).toBe(202);
    const del = await appRequest(s, 'DELETE', '/api/ai/local', { confirmName: 'ki-ollama' });
    expect(del.statusCode).toBe(409);
    await until(() => release !== null);
    expect(s.t.app.hzCore.localAi.stateOf()).toBe('pulling');
    const del2 = await appRequest(s, 'DELETE', '/api/ai/local', { confirmName: 'ki-ollama' });
    expect(del2.statusCode).toBe(409);
    expect(rpcsOf(s, 'app.remove')).toHaveLength(0);
    (release as unknown as () => void)();
    await s.t.app.hzCore.localAi.idle();
    expect(s.t.app.hzCore.localAi.stateOf()).toBe('ready');
  });

  it('local_only while not ready: "noch nicht bereit", not the budget text', async () => {
    const s = await setup();
    s.ollama.override.set('/api/pull', { status: 500, body: '{}' });
    await installLocal(s);
    await stepUp(s.t, s.secret, s.cookie);
    await appRequest(s, 'PUT', '/api/ai/local/routing', { routing: 'local_only' });
    const r = await appRequest(s, 'POST', '/api/ai/ask', { question: 'Hallo?' });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({
      error: 'conflict',
      message: 'Die lokale KI ist noch nicht bereit.',
    });
  });
});

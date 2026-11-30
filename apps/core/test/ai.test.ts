import { afterEach, describe, expect, it } from 'vitest';
import {
  aiAnalyzeResponseSchema,
  aiAskResponseSchema,
  aiPreviewSchema,
  aiSettingsSchema,
  aiUsageSchema,
  suggestionListResponseSchema,
} from '@hz/shared';
import { writeSetting } from '../src/db/settings.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { fakeModel, req, withAi, type AiSetup } from './ai-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(
  model = fakeModel(),
  opts: Parameters<typeof withAi>[1] = {},
): Promise<AiSetup> {
  const s = await withAi(clients, { model, ...opts });
  t = s.t;
  return s;
}

/** Refs of the snapshot: the only server and container are server-1 / container-1. */
const suggestion = (over: Record<string, unknown> = {}) => ({
  area: 'docker',
  severity: 'warn',
  title: 'container-1 auf server-1 begrenzen',
  why: 'container-1 nimmt sich alle Kerne von server-1.',
  evidence: ['CPU 90 %'],
  targetRef: 'container-1',
  action: {
    type: 'container.setCpuLimit',
    paramsJson: JSON.stringify({ containerId: 'container-1', cpus: 1.5 }),
  },
  ...over,
});

describe('M24 AI core with a fake model', () => {
  it('settings default to the assumptions: Anthropic, 5 €, pseudonymize on, auto-analysis off', async () => {
    const s = await setup();
    const res = await req(s, 'GET', '/api/ai/settings');
    expect(aiSettingsSchema.parse(res.json())).toMatchObject({
      provider: 'anthropic',
      keySet: false,
      budgetEur: 5,
      pseudonymize: true,
      autoAnalysis: { enabled: false },
    });
    expect(s.t.app.hzCore.scheduler.has('ai.autoAnalysis')).toBe(false);
  });

  it('analyze returns sorted suggestions with real names and ids, applicable like rule ones', async () => {
    const model = fakeModel({
      text: 'server-1 ist ruhig, container-1 sollte begrenzt werden.',
      suggestions: [
        suggestion({
          severity: 'info',
          title: 'Info zu server-1',
          action: null,
          targetRef: 'server-1',
        }),
        suggestion(),
      ],
    });
    const s = await setup(model);
    const res = await req(s, 'POST', '/api/ai/analyze', {});
    expect(res.statusCode, res.body).toBe(200);
    const body = aiAnalyzeResponseSchema.parse(res.json());
    expect(body.cached).toBe(false);
    expect(body.discarded).toBe(0);
    expect(body.summary).toBe('heimserver ist ruhig, webapp sollte begrenzt werden.');
    const limit = body.suggestions.find((x) => x.action !== null);
    const cid = s.t.app.hzCore.containers.list()[0]?.id;
    expect(limit?.action).toEqual({
      type: 'container.setCpuLimit',
      params: { containerId: cid, cpus: 1.5 },
    });
    expect(limit?.title).toBe('webapp auf heimserver begrenzen');
    expect(limit?.serverId).toBe(s.serverId);

    // In the list, sorted by severity, next to the rule suggestions.
    const list = suggestionListResponseSchema.parse(
      (await req(s, 'GET', '/api/suggestions')).json(),
    );
    const ai = list.suggestions.filter((x) => x.source === 'ai');
    expect(ai.map((x) => x.severity)).toEqual(['warn', 'info']);

    const apply = await req(s, 'POST', `/api/suggestions/${limit?.id}/apply`, {});
    expect(apply.statusCode, apply.body).toBe(200);
    expect(s.rpcs.filter((r) => r.action === 'container.limit')).toHaveLength(1);
  });

  it('pseudonymizes names by default and sends real names when switched off', async () => {
    const model = fakeModel();
    const s = await setup(model);
    const on = aiPreviewSchema.parse((await req(s, 'POST', '/api/ai/preview', {})).json());
    expect(on.pseudonymized).toBe(true);
    expect(on.input).not.toContain('webapp"');
    expect(on.input).not.toContain('heimserver');
    expect(on.input).toContain('container-1');
    expect(on.host).toBe('api.anthropic.com');

    await req(s, 'PUT', '/api/ai/settings', { pseudonymize: false });
    const off = aiPreviewSchema.parse((await req(s, 'POST', '/api/ai/preview', {})).json());
    expect(off.input).toContain('"name":"heimserver"');

    // The preview is exactly what is sent.
    await req(s, 'POST', '/api/ai/analyze', {});
    expect(model.requests[0]?.input).toBe(off.input);
    expect(model.requests[0]?.system).toBe(off.system);
  });

  it('the same snapshot is answered from the cache, without a new request or cost', async () => {
    const model = fakeModel();
    const s = await setup(model);
    await req(s, 'POST', '/api/ai/analyze', {});
    const again = aiAnalyzeResponseSchema.parse(
      (await req(s, 'POST', '/api/ai/analyze', {})).json(),
    );
    expect(again.cached).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect(again.usage.requests).toBe(1);
  });

  it('a wrong schema or no JSON is discarded (502 ai_error) and logged in the history', async () => {
    const model = fakeModel('das ist kein JSON');
    const s = await setup(model);
    const res = await req(s, 'POST', '/api/ai/analyze', {});
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: 'ai_error' });
    model.answer = { text: 'x', suggestions: [], extra: 'nope' };
    const res2 = await req(s, 'POST', '/api/ai/ask', { question: 'Andere Frage?' });
    expect(res2.statusCode).toBe(502);
    const hist = (await req(s, 'GET', '/api/ai/history')).json<{
      entries: { outcome: string }[];
    }>();
    expect(hist.entries.map((e) => e.outcome)).toEqual(['discarded', 'discarded']);
  });

  it('ask answers a free question with text and optional suggestions', async () => {
    const model = fakeModel({
      text: 'Auf server-1 läuft container-1 ohne Limit.',
      suggestions: [suggestion()],
    });
    const s = await setup(model);
    const res = await req(s, 'POST', '/api/ai/ask', { question: 'Warum ist heimserver langsam?' });
    const body = aiAskResponseSchema.parse(res.json());
    expect(body.answer).toBe('Auf heimserver läuft webapp ohne Limit.');
    expect(body.suggestions).toHaveLength(1);
    // The question went out pseudonymized too.
    expect(model.requests[0]?.input).toContain('Warum ist server-1 langsam?');
  });

  it('budget: 80 % is warn, 100 % switches to stage 1 only (409 over_budget)', async () => {
    const s = await setup();
    const month = new Date(s.t.clock.t).toISOString().slice(0, 7);
    writeSetting(
      s.t.db.db,
      'ai.usage',
      { month, costEur: 4.2, inputTokens: 0, outputTokens: 0, requests: 3, recent: [] },
      s.t.clock.t,
    );
    expect(aiUsageSchema.parse((await req(s, 'GET', '/api/ai/usage')).json()).state).toBe('warn');
    writeSetting(
      s.t.db.db,
      'ai.usage',
      { month, costEur: 5, inputTokens: 0, outputTokens: 0, requests: 3, recent: [] },
      s.t.clock.t,
    );
    const res = await req(s, 'POST', '/api/ai/analyze', {});
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'over_budget' });
    // Stage 1 keeps working.
    const list = suggestionListResponseSchema.parse(
      (await req(s, 'GET', '/api/suggestions')).json(),
    );
    expect(list.suggestions.length).toBeGreaterThan(0);
  });

  it('counts cost per model from the price list', async () => {
    const model = fakeModel();
    model.usage = { inputTokens: 1_000_000, outputTokens: 100_000 };
    const s = await setup(model);
    const body = aiAnalyzeResponseSchema.parse(
      (await req(s, 'POST', '/api/ai/analyze', {})).json(),
    );
    // claude-sonnet-5-5: 1,90 € in + 0,95 € out.
    expect(body.usage.costEur).toBeCloseTo(2.85, 2);
    expect(body.usage.state).toBe('ok');
  });

  it('at most 30 requests per hour (429 rate_limited)', async () => {
    const s = await setup();
    for (let i = 0; i < 30; i++) {
      const r = await req(s, 'POST', '/api/ai/ask', { question: `Frage ${i}` });
      expect(r.statusCode, r.body).toBe(200);
    }
    const res = await req(s, 'POST', '/api/ai/ask', { question: 'Frage 31' });
    expect(res.statusCode).toBe(429);
    s.t.clock.advance(3_600_000);
    expect((await req(s, 'POST', '/api/ai/ask', { question: 'Frage 32' })).statusCode).toBe(200);
  });

  it('auto-analysis registers a daily job only when switched on', async () => {
    const s = await setup();
    await req(s, 'PUT', '/api/ai/settings', { autoAnalysis: { enabled: true, time: '04:15' } });
    expect(s.t.app.hzCore.scheduler.has('ai.autoAnalysis')).toBe(true);
    await req(s, 'PUT', '/api/ai/settings', { autoAnalysis: { enabled: false, time: '04:15' } });
    expect(s.t.app.hzCore.scheduler.has('ai.autoAnalysis')).toBe(false);
  });

  it('"Verbindung testen" answers ok/false with a fixed text', async () => {
    const model = fakeModel();
    const s = await setup(model);
    expect((await req(s, 'POST', '/api/ai/test', {})).json()).toEqual({
      ok: true,
      message: 'Verbindung ok.',
    });
    model.fail = new Error('boom');
    expect((await req(s, 'POST', '/api/ai/test', {})).json()).toEqual({
      ok: false,
      message: 'Anfrage fehlgeschlagen.',
    });
  });

  it('switching the provider needs step-up and sets its default model', async () => {
    const s = await setup();
    const res = await req(s, 'PUT', '/api/ai/settings', { provider: 'openai' });
    expect(res.statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    const ok = aiSettingsSchema.parse(
      (await req(s, 'PUT', '/api/ai/settings', { provider: 'openai' })).json(),
    );
    expect(ok).toMatchObject({ provider: 'openai', model: 'gpt-4.1-mini', keySet: false });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  aiExplainResponseSchema,
  aiPreviewSchema,
  alertExplainResponseSchema,
  suggestionListResponseSchema,
  type Alert,
} from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { fakeModel, req, webapp, withAi, type AiSetup } from './ai-helpers.js';
import { event, info, insertServer, inventory } from './container-helpers.js';
import { gameRequest, readyGame, REPO_TEMPLATES, withGames } from './games-helpers.js';
import { authHeaders, completeSetup, makeApp, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const die = (name: string, exitCode: number) => ({
  kind: 'container' as const,
  action: 'die' as const,
  dockerId: info(name).dockerId,
  name,
  exitCode,
});

function oom(tt: TestApp, serverId: string, name: string, over = {}): Alert {
  event(tt, serverId, { kind: 'oom', dockerId: info(name).dockerId, name });
  event(tt, serverId, die(name, 137));
  inventory(tt, serverId, [info(name, { state: 'exited', exitCode: 137, ...over })]);
  const a = tt.app.hzCore.alerts
    .list({ state: 'active', limit: 50 })
    .find((x) => x.key.endsWith(`:${name}`));
  if (!a) throw new Error('no alert');
  return a;
}

describe('"Warum?" stage 1 (no key)', () => {
  it('acceptance: an OOM alert of a sim container names OOM and suggests a higher limit', async () => {
    t = await makeApp();
    const admin = await completeSetup(t);
    const serverId = insertServer(t);
    inventory(t, serverId, [info('webapp')]);
    const a = oom(t, serverId, 'webapp');
    expect(a.level).toBe('crit');
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/alerts/${a.id}/explain`,
      headers: authHeaders(admin.cookie),
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = alertExplainResponseSchema.parse(res.json());
    expect(body.hints[0]).toMatchObject({
      cause: 'Zu wenig Speicher (OOM-Kill)',
      certainty: 'sicher',
    });
    expect(body.nextStep).toMatch(/Höheres Speicherlimit/);
    expect(body.ai).toBe(false);
    // No AI module: the AI routes answer 404.
    const ai = await t.app.inject({
      method: 'POST',
      url: `/api/ai/explain/${a.id}`,
      headers: authHeaders(admin.cookie),
      payload: {},
    });
    expect(ai.statusCode).toBe(404);
  });

  it('exit code, healthcheck and info alerts', async () => {
    t = await makeApp();
    const admin = await completeSetup(t);
    const serverId = insertServer(t);
    inventory(t, serverId, [info('a'), info('b')]);
    event(t, serverId, die('a', 139));
    inventory(t, serverId, [
      info('a', { state: 'exited', exitCode: 139 }),
      info('b', { health: 'unhealthy' }),
    ]);
    const tt = t;
    const get = async (name: string) => {
      const al = tt.app.hzCore.alerts
        .list({ state: 'active', limit: 50 })
        .find((x) => x.key.endsWith(`:${name}`));
      const res = await tt.app.inject({
        method: 'GET',
        url: `/api/alerts/${al?.id ?? 'x'}/explain`,
        headers: authHeaders(admin.cookie),
      });
      return res;
    };
    const a = alertExplainResponseSchema.parse((await get('a')).json());
    expect(a.hints[0]?.cause).toBe('Speicherzugriffsfehler (Exit-Code 139)');
    expect(a.suggestion?.action?.type).toBe('container.restart');
    const b = alertExplainResponseSchema.parse((await get('b')).json());
    expect(b.hints[0]).toMatchObject({ cause: 'Healthcheck schlägt fehl', certainty: 'sicher' });
    // The next step is a normal suggestion: listed and applicable through /api/suggestions.
    const list = suggestionListResponseSchema.parse(
      (
        await t.app.inject({
          method: 'GET',
          url: '/api/suggestions',
          headers: authHeaders(admin.cookie),
        })
      ).json(),
    ).suggestions;
    expect(list.map((s) => s.id)).toContain(b.suggestion?.id);
    // Info alerts have no "Warum?".
    t.app.hzCore.alerts.raise('test:x', 'info', 'Nur Info', 'x', null, 'system');
    const infoAlert = t.app.hzCore.alerts
      .list({ state: 'active', limit: 50 })
      .find((x) => x.key === 'test:x');
    const res = await t.app.inject({
      method: 'GET',
      url: `/api/alerts/${infoAlert?.id ?? 'x'}/explain`,
      headers: authHeaders(admin.cookie),
    });
    expect(res.statusCode).toBe(409);
  });

  it('OOM of a game container suggests game.setRam with 2 GB more', async () => {
    const s = await withGames(clients, { templatesDir: REPO_TEMPLATES });
    t = s.t;
    const g = await readyGame(s, { values: { MEMORY: '4G' } });
    const c = s.t.app.hzCore.containers.list().find((x) => x.gameId === g.id);
    if (!c) throw new Error('no game container');
    event(s.t, s.serverId, { kind: 'oom', dockerId: c.dockerId ?? '', name: c.name });
    event(s.t, s.serverId, {
      kind: 'container',
      action: 'die',
      dockerId: c.dockerId ?? '',
      name: c.name,
      exitCode: 137,
    });
    const a = s.t.app.hzCore.alerts
      .list({ state: 'active', limit: 50 })
      .find((x) => x.key.endsWith(`:${c.name}`));
    expect(a).toBeDefined();
    const res = await gameRequest(s, 'GET', `/api/alerts/${a?.id ?? ''}/explain`);
    const body = alertExplainResponseSchema.parse(res.json());
    expect(body.hints[0]?.cause).toMatch(/OOM/);
    expect(body.suggestion?.action).toEqual({
      type: 'game.setRam',
      params: { gameId: g.id, memory: '6G' },
    });
    expect(body.nextStep).toMatch(/von 4 auf 6 GB/);
    const prev = await gameRequest(
      s,
      'GET',
      `/api/suggestions/${body.suggestion?.id ?? ''}/preview`,
    );
    expect(prev.statusCode, prev.body).toBe(200);
  });
});

describe('"Warum?" with the AI (fake model)', () => {
  async function setup(answer: unknown): Promise<AiSetup & { alert: Alert }> {
    const model = fakeModel(answer);
    const s = await withAi(clients, { model, containers: [webapp()] });
    t = s.t;
    s.t.app.hzCore.ai.setKey('test-key-' + 'k'.repeat(12));
    event(s.t, s.serverId, { kind: 'oom', dockerId: webapp().dockerId, name: 'webapp' });
    event(s.t, s.serverId, die('webapp', 137));
    const alert = s.t.app.hzCore.alerts
      .list({ state: 'active', limit: 50 })
      .find((x) => x.key.endsWith(':webapp'));
    if (!alert) throw new Error('no alert');
    vi.spyOn(s.t.app.hzCore.logs, 'tail').mockResolvedValue([
      'starting webapp',
      `token=${'ghp_' + 'a'.repeat(36)}`,
      'java.lang.OutOfMemoryError: Java heap space',
    ]);
    return { ...s, alert };
  }

  it('the preview shows exactly what goes out: alert, metrics, state, redacted logs', async () => {
    const s = await setup({ cause: 'x', certainty: 'sicher', text: 'y', action: null });
    const res = await req(s, 'POST', `/api/ai/explain/${s.alert.id}/preview`, {});
    expect(res.statusCode, res.body).toBe(200);
    const p = aiPreviewSchema.parse(res.json());
    expect(p.input).toContain('OutOfMemoryError');
    expect(p.input).toContain('"oomKilled":true');
    expect(p.input).toContain('metricsHourBefore');
    expect(p.input).not.toContain('ghp_');
    expect(p.redactions).toBeGreaterThan(0);
    // Pseudonymized: the container is container-1, never its name.
    expect(p.input).not.toContain('webapp');
    const model = s.t.app.hzCore.ai;
    void model;
    const out = await req(s, 'POST', `/api/ai/explain/${s.alert.id}`, {});
    expect(out.statusCode, out.body).toBe(200);
  });

  it('answer: cause, certainty and a checked action with the real id', async () => {
    const s = await setup({
      cause: 'container-1 hatte zu wenig Speicher',
      certainty: 'sicher',
      text: 'Der Heap von container-1 war voll. Neu starten hilft kurz.',
      action: {
        type: 'container.restart',
        paramsJson: JSON.stringify({ containerId: 'container-1' }),
      },
    });
    const res = await req(s, 'POST', `/api/ai/explain/${s.alert.id}`, {});
    expect(res.statusCode, res.body).toBe(200);
    const body = aiExplainResponseSchema.parse(res.json());
    expect(body.cause).toBe('webapp hatte zu wenig Speicher');
    expect(body.certainty).toBe('sicher');
    const id = s.t.app.hzCore.containers.list().find((c) => c.name === 'webapp')?.id;
    expect(body.suggestion?.action).toEqual({
      type: 'container.restart',
      params: { containerId: id },
    });
    // Nothing ran: no container.restart RPC without "Anwenden".
    expect(s.rpcs.filter((r) => r.action === 'container.restart')).toHaveLength(0);
    const preview = await req(s, 'GET', `/api/suggestions/${body.suggestion?.id ?? ''}/preview`);
    expect(preview.statusCode, preview.body).toBe(200);
  });

  it('an action outside the list or with a guessed id is dropped, a bad answer is 502', async () => {
    const s = await setup({
      cause: 'x',
      certainty: 'vermutlich',
      text: 'y',
      action: { type: 'stack.pinImage', paramsJson: '{}' },
    });
    const body = aiExplainResponseSchema.parse(
      (await req(s, 'POST', `/api/ai/explain/${s.alert.id}`, {})).json(),
    );
    expect(body.suggestion).toBeNull();
  });

  it('a wrong schema is discarded (502)', async () => {
    const s = await setup({ cause: 'x', certainty: 'ganz sicher', text: 'y', action: null });
    const res = await req(s, 'POST', `/api/ai/explain/${s.alert.id}`, {});
    expect(res.statusCode).toBe(502);
  });
});

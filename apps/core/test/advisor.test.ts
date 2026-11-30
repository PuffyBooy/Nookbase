import { afterEach, describe, expect, it } from 'vitest';
import {
  suggestionListResponseSchema,
  suggestionPreviewSchema,
  type ContainerInfo,
  type Suggestion,
} from '@hz/shared';
import { inventoryMsg, stepUp, type Received, type WsClient } from './agent-helpers.js';
import { containerByName, info, withAgent, type AgentSetup } from './container-helpers.js';
import { authHeaders, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const reply = (m: Received) =>
  m.action === 'container.limit'
    ? {
        type: 'rpc.result',
        id: m.id,
        ok: true,
        data: { cpus: (m.params as { cpus: number }).cpus },
      }
    : m.action === 'system.reboot'
      ? { type: 'rpc.result', id: m.id, ok: true, data: null }
      : null;

/** The sim server of the acceptance: no limit, :latest, port on 0.0.0.0. */
const webapp = (over: Partial<ContainerInfo> = {}): ContainerInfo =>
  info('webapp', {
    image: 'webapp:latest',
    health: 'healthy',
    cpuLimit: null,
    ports: [{ privatePort: 3000, publicPort: 3000, ip: '0.0.0.0', proto: 'tcp' }],
    ...over,
  });

async function setup(list: ContainerInfo[] = [webapp()]): Promise<AgentSetup> {
  const s = await withAgent(clients, { containers: list, reply });
  t = s.t;
  return s;
}

async function list(s: AgentSetup, query = ''): Promise<Suggestion[]> {
  const res = await s.t.app.inject({
    method: 'GET',
    url: `/api/suggestions${query}`,
    headers: authHeaders(s.cookie),
  });
  expect(res.statusCode, res.body).toBe(200);
  return suggestionListResponseSchema.parse(res.json()).suggestions;
}

function post(s: AgentSetup, url: string, payload: Record<string, unknown> = {}) {
  return s.t.app.inject({ method: 'POST', url, headers: authHeaders(s.cookie), payload });
}

function newInventory(s: AgentSetup, containers: ContainerInfo[], over = {}): void {
  s.t.app.hzCore.servers.ingestInventory(s.serverId, inventoryMsg({ containers, ...over }));
}

const byRule = (all: Suggestion[], ruleId: string) => all.find((x) => x.ruleId === ruleId);

describe('M24 acceptance without a key', () => {
  it('a sim server with no limit, :latest and 0.0.0.0 gets exactly three suggestions', async () => {
    const s = await setup();
    const all = (await list(s)).filter((x) => x.target?.name === 'webapp');
    expect(all.map((x) => x.ruleId).sort()).toEqual([
      'docker.latest',
      'docker.no-limit',
      'security.port-public',
    ]);
    for (const x of all) {
      expect(x.source).toBe('rule');
      expect(x.why.length).toBeGreaterThan(20);
    }
  });

  it('"Limit setzen" goes through the throttle route and the suggestion goes away after the fix', async () => {
    const s = await setup();
    const limit = byRule(await list(s), 'docker.no-limit');
    expect(limit?.action?.type).toBe('container.setCpuLimit');

    const prev = await s.t.app.inject({
      method: 'GET',
      url: `/api/suggestions/${limit?.id}/preview`,
      headers: authHeaders(s.cookie),
    });
    const preview = suggestionPreviewSchema.parse(prev.json());
    expect(preview.changes[0]).toMatchObject({ before: 'kein Limit' });
    // The manual action (POST /containers/:id/throttle) needs no step-up, so neither does this.
    expect(preview.stepUp).toBe(false);
    expect(preview.path).toBe(`/api/containers/${containerByName(s.t, 'webapp')?.id}/throttle`);

    const res = await post(s, `/api/suggestions/${limit?.id}/apply`);
    expect(res.statusCode, res.body).toBe(200);
    expect(s.rpcs.filter((r) => r.action === 'container.limit')).toHaveLength(1);

    // The agent reports the new limit with the next inventory: the cause is gone.
    newInventory(s, [webapp({ cpuLimit: 2 })]);
    s.t.app.hzCore.advisor.evaluate();
    expect(byRule(await list(s), 'docker.no-limit')).toBeUndefined();
    expect(byRule(await list(s), 'docker.latest')).toBeDefined();
  });

  it('"Anwenden" of a reboot needs the same step-up and name as by hand', async () => {
    const s = await setup();
    newInventory(s, [webapp()], { rebootRequired: true });
    s.t.app.hzCore.advisor.evaluate();
    const reboot = byRule(await list(s), 'security.reboot-required');
    expect(reboot?.action?.type).toBe('server.reboot');

    const noStepUp = await post(s, `/api/suggestions/${reboot?.id}/apply`, {
      confirmName: 'heimserver',
    });
    expect(noStepUp.statusCode).toBe(403);
    expect(noStepUp.json()).toMatchObject({ error: 'step_up_required' });

    await stepUp(s.t, s.secret, s.cookie);
    const wrong = await post(s, `/api/suggestions/${reboot?.id}/apply`, { confirmName: 'raspi' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({ error: 'confirm_mismatch' });
    expect(s.rpcs.filter((r) => r.action === 'system.reboot')).toHaveLength(0);

    const ok = await post(s, `/api/suggestions/${reboot?.id}/apply`, { confirmName: 'heimserver' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(s.rpcs.filter((r) => r.action === 'system.reboot')).toHaveLength(1);
  });

  it('dismiss hides while the cause stays, snooze for 7 days, restore brings it back', async () => {
    const s = await setup();
    const latest = byRule(await list(s), 'docker.latest');
    const port = byRule(await list(s), 'security.port-public');

    expect((await post(s, `/api/suggestions/${latest?.id}/dismiss`)).statusCode).toBe(200);
    expect(byRule(await list(s), 'docker.latest')).toBeUndefined();
    expect(byRule(await list(s, '?all=1'), 'docker.latest')?.state).toBe('dismissed');

    expect((await post(s, `/api/suggestions/${port?.id}/snooze`)).statusCode).toBe(200);
    expect(byRule(await list(s), 'security.port-public')).toBeUndefined();
    s.t.clock.advance(7 * 86_400_000 + 1000);
    expect(byRule(await list(s), 'security.port-public')?.state).toBe('open');

    expect((await post(s, `/api/suggestions/${latest?.id}/restore`)).statusCode).toBe(200);
    expect(byRule(await list(s), 'docker.latest')?.state).toBe('open');
  });

  it('the same cause keeps one id across inventories; filter by server', async () => {
    const s = await setup();
    const a = (await list(s)).map((x) => x.id).sort();
    newInventory(s, [webapp()]);
    s.t.app.hzCore.advisor.evaluate();
    const b = (await list(s)).map((x) => x.id).sort();
    expect(b).toEqual(a);
    expect(new Set(a).size).toBe(a.length);
    expect(await list(s, `?serverId=${s.serverId}`)).toHaveLength(a.length);
    expect(await list(s, '?serverId=AAAAAAAAAAAAAAAA')).toHaveLength(0);
  });

  it('updates show only after 14 days open', async () => {
    const s = await setup();
    newInventory(s, [webapp()], { updates: { total: 4, security: 1 } });
    s.t.app.hzCore.advisor.evaluate();
    expect(byRule(await list(s), 'security.updates-pending')).toBeUndefined();
    s.t.clock.advance(15 * 86_400_000);
    newInventory(s, [webapp()], { updates: { total: 4, security: 1 } });
    s.t.app.hzCore.advisor.evaluate();
    expect(byRule(await list(s), 'security.updates-pending')?.action?.type).toBe('update.applyNow');
  });

  it('unknown suggestion ids are 404', async () => {
    const s = await setup();
    expect((await post(s, '/api/suggestions/AAAAAAAAAAAAAAAAAAAAAAAA/apply')).statusCode).toBe(404);
    expect((await post(s, '/api/suggestions/AAAAAAAAAAAAAAAAAAAAAAAA/dismiss')).statusCode).toBe(
      404,
    );
  });
});

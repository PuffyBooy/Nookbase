import { afterEach, describe, expect, it } from 'vitest';
import { problemsResponseSchema, tidyRunResponseSchema } from '@hz/shared';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { writeAudit } from '../src/db/audit.js';
import { until, withStepUp, type WsClient } from './agent-helpers.js';
import { fakeModel, req, withAi } from './ai-helpers.js';
import { AGENT_TEXT, IMG_FREE, IMG_USED, TIDY_CONTAINERS, tidyReplies } from './comfort-helpers.js';
import { containerByName, info, withAgent, type AgentSetup } from './container-helpers.js';
import { authHeaders, completeSetup, makeApp, SAME_ORIGIN, type TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const ROUTES = [
  'GET /api/problems',
  'GET /api/devices/new',
  'POST /api/devices/new/:id/dismiss',
  'POST /api/tidy/:serverId/preview',
  'POST /api/tidy/:serverId',
];

const CHANGES = ['image.remove', 'volume.remove', 'container.remove', 'system.cleanup'];
const changes = (s: AgentSetup) => s.rpcs.filter((r) => CHANGES.includes(r.action as string));

function concrete(route: string, serverId: string): [string, string] {
  const [method, path] = route.split(' ') as [string, string];
  return [method, path.replace(':serverId', serverId).replace(':id', 'a'.repeat(16))];
}

async function agentSetup(over: Parameters<typeof tidyReplies>[0] = {}): Promise<AgentSetup> {
  const s = await withAgent(clients, { containers: TIDY_CONTAINERS, reply: tidyReplies(over) });
  t = s.t;
  return s;
}

const run = (s: AgentSetup, payload: object) =>
  s.t.app.inject({
    method: 'POST',
    url: `/api/tidy/${s.serverId}`,
    headers: authHeaders(s.cookie),
    payload,
  });

describe('M39 comfort routes: session', () => {
  it('are registered and not public', async () => {
    t = await makeApp();
    const routes = t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    expect(routes).toEqual(expect.arrayContaining(ROUTES));
    for (const r of ROUTES) expect(PUBLIC_API_ROUTES).not.toContain(r.split(' ')[1]);
  });

  it('401 without a session or with a forged cookie; nothing reaches the agent', async () => {
    const s = await agentSetup();
    for (const cookie of [undefined, `hz_session=${'A'.repeat(43)}`]) {
      for (const r of ROUTES) {
        const [method, url] = concrete(r, s.serverId);
        const res = await s.t.app.inject({
          method: method as 'GET',
          url,
          headers: { ...SAME_ORIGIN, ...(cookie ? { cookie } : {}) },
          ...(method === 'POST' ? { payload: { images: [IMG_FREE] } } : {}),
        });
        expect(res.statusCode, r).toBe(401);
      }
    }
    expect(s.rpcs).toEqual([]);
  });
});

describe('M39 Aufräumen: step-up and selection', () => {
  it('403 step_up_required without step-up; nothing is removed', async () => {
    const s = await agentSetup();
    const res = await run(s, { images: [IMG_FREE], volumes: ['old_data'] });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'step_up_required' });
    expect(changes(s)).toEqual([]);
  });

  it('rejects an empty selection, unknown fields, duplicates and bad names', async () => {
    const s = await agentSetup();
    for (const payload of [
      {},
      { images: [] },
      { images: [IMG_FREE], force: true },
      { volumes: ['old_data', 'old_data'] },
      { volumes: ['../etc'] },
      { images: ['nginx:latest'] },
      { system: ['docker-images'] },
      { containers: ['x'] },
    ]) {
      const res = await withStepUp(s.t, () => run(s, payload));
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(changes(s)).toEqual([]);
  });

  it('never removes a volume or an image that is in use (checked again right before)', async () => {
    let users: string[] = [];
    let imageUsers = 0;
    const s = await agentSetup({ volumeUsers: () => users, imageUsers: () => imageUsers });
    // Free in the preview ...
    const preview = await s.t.app.inject({
      method: 'POST',
      url: `/api/tidy/${s.serverId}/preview`,
      headers: authHeaders(s.cookie),
      payload: {},
    });
    expect(preview.json()).toMatchObject({ volumes: [{ name: 'old_data' }] });
    // ... and used by the time of the click.
    users = ['new-app'];
    imageUsers = 1;
    const res = await withStepUp(s.t, () =>
      run(s, { images: [IMG_FREE, IMG_USED], volumes: ['old_data', 'nc_data'] }),
    );
    expect(res.statusCode).toBe(200);
    const r = tidyRunResponseSchema.parse(res.json());
    expect(r.results.map((x) => x.outcome)).toEqual(['in_use', 'in_use', 'in_use', 'in_use']);
    expect(r.freedBytes).toBe(0);
    expect(changes(s)).toEqual([]);
  });

  it('refuses protected, game and running containers and containers of another server', async () => {
    const s = await agentSetup();
    const ids = ['hz-updater', 'mc', 'nextcloud'].map((n) => containerByName(s.t, n)?.id);
    const res = await withStepUp(s.t, () => run(s, { containers: [...ids, 'unknownid12345'] }));
    expect(res.statusCode).toBe(200);
    const r = tidyRunResponseSchema.parse(res.json());
    expect(r.results.map((x) => x.outcome)).toEqual(['protected', 'protected', 'running', 'gone']);
    expect(changes(s)).toEqual([]);
  });

  it('removes a container without its volumes', async () => {
    const s = await agentSetup();
    const old = containerByName(s.t, 'old');
    await withStepUp(s.t, () => run(s, { containers: [old?.id] }));
    expect(changes(s).map((r) => r.params)).toEqual([{ id: old?.dockerId, removeVolumes: false }]);
  });
});

describe('M39 neue Geräte: never enrolls', () => {
  it('reading and dismissing create no enrollment or onboarding code', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    const count = () =>
      [
        t?.db.sqlite.prepare('SELECT count(*) AS n FROM enroll_tokens').get(),
        t?.db.sqlite.prepare('SELECT count(*) AS n FROM onboarding_codes').get(),
      ].map((r) => (r as { n: number }).n);
    const before = count();
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices/new',
      headers: authHeaders(cookie),
    });
    expect(res.statusCode).toBe(200);
    const dismiss = await t.app.inject({
      method: 'POST',
      url: `/api/devices/new/${'a'.repeat(16)}/dismiss`,
      headers: authHeaders(cookie),
      payload: {},
    });
    expect(dismiss.statusCode).toBe(404);
    const bad = await t.app.inject({
      method: 'POST',
      url: '/api/devices/new/..%2F..%2Fx/dismiss',
      headers: authHeaders(cookie),
      payload: {},
    });
    expect(bad.statusCode).toBe(400);
    expect(count()).toEqual(before);
    const actions = t.db.sqlite.prepare('SELECT action FROM audit_log').all() as {
      action: string;
    }[];
    expect(actions.some((a) => /enroll|onboarding/.test(a.action))).toBe(false);
  });

  it('switched-off modules are no source', async () => {
    t = await makeApp({ modules: { fritzbox: false, homeassistant: false } });
    const { cookie } = await completeSetup(t);
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/devices/new',
      headers: authHeaders(cookie),
    });
    expect(res.json()).toEqual({ devices: [], sources: [], skipped: ['tailscale'] });
  });
});

describe('M39 "Was ist kaputt?": no AI, module gates, strict answer', () => {
  it('never calls the AI, also with module ai on', async () => {
    const model = fakeModel();
    const s = await withAi(clients, {
      model,
      containers: [info('webapp', { health: 'unhealthy' })],
    });
    t = s.t;
    const res = await req(s, 'GET', '/api/problems');
    expect(res.statusCode).toBe(200);
    const body = problemsResponseSchema.parse(res.json());
    expect(body.ai).toBe(true);
    expect(body.problems.map((p) => p.kind)).toContain('container_unhealthy');
    expect(model.requests).toEqual([]);
  });

  it('module games off: no backup entries; a foreign field in the query is 400', async () => {
    t = await makeApp({ modules: { games: false, ai: false } });
    const { cookie } = await completeSetup(t);
    writeAudit(t.db.db, t.clock.t, {
      actor: 'system',
      action: 'game.backup_failed',
      target: 'mc-aaaaaaaa',
      details: { secret: 'never-shown' },
    });
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/problems',
      headers: authHeaders(cookie),
    });
    const body = problemsResponseSchema.parse(res.json());
    expect(body.problems).toEqual([]);
    expect(body.ai).toBe(false);
    expect(res.body).not.toContain('never-shown');
    const bad = await t.app.inject({
      method: 'GET',
      url: '/api/problems?serverId=x&debug=1',
      headers: authHeaders(cookie),
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('M39 "Was ist kaputt?": alerts of switched-off modules', () => {
  it('github and Home Assistant alerts disappear while their module is off', async () => {
    t = await makeApp({ modules: { github: false, homeassistant: false } });
    const { cookie } = await completeSetup(t);
    const a = t.app.hzCore.alerts;
    a.raise('deploy:t1:failed', 'crit', 'Deploy fehlgeschlagen', 'x', null, 'github');
    a.raise('ha:unreachable', 'warn', 'Home Assistant nicht erreichbar', 'x', null, 'ha');
    a.raise('backup:nas', 'warn', 'Backup-Ziel nicht erreichbar', 'x', null, 'system');
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/problems',
      headers: authHeaders(cookie),
    });
    expect(problemsResponseSchema.parse(res.json()).problems.map((p) => p.id)).toEqual([
      'backup:nas',
    ]);
  });
});

describe('M39: no tokens, URLs or agent texts in the answers', () => {
  it('problems, new devices and the tidy preview carry none', async () => {
    const s = await withAgent(clients, {
      containers: [
        ...TIDY_CONTAINERS,
        info('sick', { health: 'unhealthy', statusText: AGENT_TEXT }),
      ],
      reply: tidyReplies(),
    });
    t = s.t;
    s.t.app.hzCore.checks.create({
      kind: 'http',
      name: 'blog',
      url: 'http://127.0.0.1:1/geheim-pfad',
      runFrom: 'core',
      intervalS: 60,
      enabled: true,
      expectStatusMin: 200,
      expectStatusMax: 399,
      certCheck: false,
      serverId: null,
    });
    const get = (method: 'GET' | 'POST', url: string) =>
      s.t.app.inject({
        method,
        url,
        headers: authHeaders(s.cookie),
        ...(method === 'POST' ? { payload: {} } : {}),
      });
    const bodies = [
      (await get('GET', '/api/problems')).body,
      (await get('GET', '/api/devices/new')).body,
      (await get('POST', `/api/tidy/${s.serverId}/preview`)).body,
    ];
    expect(bodies[0]).toContain('sick ungesund');
    expect(bodies[2]).toContain('"old"');
    for (const body of bodies) {
      for (const needle of [
        AGENT_TEXT,
        'http:',
        'https:',
        'geheim-pfad',
        'tskey',
        'token',
        s.secret,
      ]) {
        expect(body, needle).not.toContain(needle);
      }
      expect(body).not.toMatch(/"(statusText|detail|url|secret|password)"/);
    }
  });
});

describe('M39 Aufräumen: same rule as the preview, one at a time', () => {
  it('a crashed container (exit 1) is not removed: not offered by the preview', async () => {
    const s = await agentSetup();
    const crashed = containerByName(s.t, 'crashed');
    const res = await withStepUp(s.t, () => run(s, { containers: [crashed?.id] }));
    expect(tidyRunResponseSchema.parse(res.json()).results).toEqual([
      { kind: 'container', ref: crashed?.id, outcome: 'not_offered' },
    ]);
    expect(changes(s)).toEqual([]);
  });

  it('409 busy while a preview of the same server runs', async () => {
    const s = await agentSetup({ silentImages: () => true });
    const url = `/api/tidy/${s.serverId}/preview`;
    const first = s.t.app
      .inject({ method: 'POST', url, headers: authHeaders(s.cookie), payload: {} })
      .catch(() => null);
    await until(() => s.rpcs.some((r) => r.action === 'docker.images'));
    const second = await s.t.app.inject({
      method: 'POST',
      url,
      headers: authHeaders(s.cookie),
      payload: {},
    });
    expect(second.statusCode).toBe(409);
    const busyRun = await withStepUp(s.t, () => run(s, { system: ['apt-cache'] }));
    expect(busyRun.statusCode).toBe(409);
    expect(changes(s)).toEqual([]);
    s.agent.ws.terminate();
    await first;
  });
});

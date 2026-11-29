import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { mapResponseSchema } from '@hz/shared';
import { servers } from '../src/db/schema.js';
import { info, insertServer, inventory } from './container-helpers.js';
import { authHeaders, completeSetup, makeApp, type TestApp } from './helpers.js';
import { SENTINEL, withIntegrations, type IntegrationSetup } from './integrations-helpers.js';

let t: TestApp | undefined;
let s: IntegrationSetup | undefined;
afterEach(async () => {
  await t?.app.close();
  await s?.t.app.close();
  t = undefined;
  s = undefined;
});

const NODE_KEYS = ['href', 'id', 'kind', 'label', 'parent', 'status', 'statusText', 'sub'];
const EDGE_KEYS = ['from', 'id', 'kind', 'label', 'to', 'up'];

describe('GET /api/map (security)', () => {
  it('needs an admin session and offers no write method', async () => {
    t = await makeApp();
    const { cookie } = await completeSetup(t);
    expect((await t.app.inject({ method: 'GET', url: '/api/map' })).statusCode).toBe(401);
    const junk = await t.app.inject({
      method: 'GET',
      url: '/api/map',
      headers: { cookie: 'hz_session=not-a-session' },
    });
    expect(junk.statusCode).toBe(401);
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
      const res = await t.app.inject({
        method,
        url: '/api/map',
        headers: authHeaders(cookie),
        payload: {},
      });
      expect(res.statusCode, method).toBe(404);
    }
  });

  it('never carries addresses, URLs, tokens or secret fields', async () => {
    s = await withIntegrations();
    // Only loopback targets on a closed port: nothing in this test may wait for a
    // network timeout (saving the settings and creating the check both probe once).
    const put = await s.configure('proxmox', {
      url: 'http://127.0.0.1:1',
      username: 'hz@pve!zentrale',
      secret: SENTINEL,
    });
    expect(put.statusCode).toBe(200);
    const id = insertServer(s.t, 'heimserver');
    s.t.db.db
      .update(servers)
      .set({ tailscaleIp: '100.64.0.7', publicIp: '203.0.113.5' })
      .where(eq(servers.id, id))
      .run();
    inventory(s.t, id, [
      info('db', {
        composeProject: 'nextcloud',
        ports: [{ privatePort: 5432, publicPort: 5432, ip: '100.64.0.7', proto: 'tcp' }],
      }),
      info('app', { composeProject: 'nextcloud' }),
      info('pihole'),
      info('registry', { image: '100.64.0.7:5000/x' }),
    ]);
    s.t.app.hzCore.checks.create({
      kind: 'http',
      name: 'https://intern.example.lan/admin',
      url: 'http://127.0.0.1:1/admin',
      runFrom: 'core',
      intervalS: 60,
      enabled: true,
      expectStatusMin: 200,
      expectStatusMax: 399,
      certCheck: false,
      serverId: null,
    });
    const res = await s.req('GET', '/api/map');
    expect(res.statusCode).toBe(200);
    const body = res.body;
    for (const needle of [
      SENTINEL,
      '100.64.0.7',
      '203.0.113.5',
      '127.0.0.1',
      'http:',
      'hz@pve',
      'intern.example.lan',
      ':5000',
    ]) {
      expect(body, needle).not.toContain(needle);
    }
    expect(body).not.toMatch(/"(secret|token|password|url|ip|tailscaleIp|publicIp|address)"/i);
    const map = mapResponseSchema.parse(res.json());
    for (const n of map.nodes) expect(Object.keys(n).sort()).toEqual(NODE_KEYS);
    for (const e of map.edges) expect(Object.keys(e).sort()).toEqual(EDGE_KEYS);
    // The data is there, just without the sensitive parts.
    const ids = map.nodes.map((n) => n.id);
    expect(ids).toContain('core:zentrale');
    expect(ids).toContain(`server:${id}`);
    expect(ids).toContain('integration:proxmox');
    expect(ids.some((n) => n.startsWith('stack:'))).toBe(true);
    const proxmox = map.nodes.find((n) => n.id === 'integration:proxmox');
    expect(proxmox).toMatchObject({ label: 'Proxmox', href: '/vms', sub: null });
  });

  it('switched-off modules leave no nodes', async () => {
    t = await makeApp({ modules: { proxmox: false, fritzbox: false, games: false } });
    const { cookie } = await completeSetup(t);
    const res = await t.app.inject({
      method: 'GET',
      url: '/api/map',
      headers: authHeaders(cookie),
    });
    const map = mapResponseSchema.parse(res.json());
    expect(map.nodes.some((n) => n.kind === 'integration' || n.kind === 'game')).toBe(false);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findRoute } from '../src/proxy.js';
import { freshIp, raw, shareHeaders, startHarness } from './helpers.js';
import type { Harness } from './helpers.js';

/*
 * M26b "Freunde dürfen Server erstellen" through the public gateway: GET/POST
 * friend/create, friend level (no game key), strict request (only ids and numbers from
 * lists) and strict answer (no server name, id or address can slip through).
 */

const info = {
  quota: { maxServers: 1, maxRamGb: 4, usedServers: 0, usedRamGb: 0, approval: 'confirm' },
  templates: [{ id: 'minecraft-java', name: 'Minecraft Java', ramGb: 4 }],
  requests: [
    {
      id: 'Req_0000001',
      templateName: 'Minecraft Java',
      name: 'maxwelt',
      memoryGb: 4,
      state: 'pending',
      createdAt: '2026-11-30T10:00:00.000Z',
      reason: null,
    },
  ],
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => {
  h.setCore(() => ({ body: info }));
});

const ip = () => ({ 'x-forwarded-for': freshIp() });
const post = (body: unknown, extra: Record<string, string> = {}) =>
  raw(h.url, '/s/api/friend/create', {
    method: 'POST',
    headers: shareHeaders({ ...ip(), 'content-type': 'application/json', ...extra }),
    body: JSON.stringify(body),
  });

describe('friend/create on the gateway', () => {
  it('GET and POST, friend level, forwarded to /api/share-gateway/friend/create', async () => {
    expect(findRoute('GET', '/s/api/friend/create')?.friend).toBe(true);
    expect(findRoute('POST', '/s/api/friend/create')?.friend).toBe(true);
    const g = await raw(h.url, '/s/api/friend/create', { headers: shareHeaders(ip()) });
    expect(g.status).toBe(200);
    expect(JSON.parse(g.body)).toEqual(info);
    expect(h.coreRequests.at(-1)?.url).toBe('/api/share-gateway/friend/create');
    const p = await post({ templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 4 });
    expect(p.status).toBe(200);
    expect(h.coreRequests.at(-1)?.url).toBe('/api/share-gateway/friend/create');
    expect(h.coreRequests.at(-1)?.headers['x-share-game']).toBeUndefined();
  });

  it.each([
    ['a server id', { templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 4, serverId: 'x' }],
    ['compose', { templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 4, compose: 'x' }],
    ['a bad template id', { templateId: '../etc', name: 'maxwelt', memoryGb: 4 }],
    ['a bad name', { templateId: 'minecraft-java', name: 'Max Welt', memoryGb: 4 }],
    ['too much RAM', { templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 65 }],
    ['fractional RAM', { templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 1.5 }],
  ])('%s in the request is refused before the core', async (_what, body) => {
    const before = h.coreRequests.length;
    expect((await post(body)).status).toBe(400);
    expect(h.coreRequests.length).toBe(before);
  });

  it('a game key is refused before the core', async () => {
    const before = h.coreRequests.length;
    const r = await post(
      { templateId: 'minecraft-java', name: 'maxwelt', memoryGb: 4 },
      { 'x-share-game': 'Grant_key-0001' },
    );
    expect(r.status).toBe(400);
    expect(h.coreRequests.length).toBe(before);
  });

  it.each([
    ['an extra field', { ...info, serverName: 'heimserver' }],
    ['a server id in a request', { ...info, requests: [{ ...info.requests[0], serverId: 'abc' }] }],
    [
      'a tailnet address in a reason',
      {
        ...info,
        requests: [{ ...info.requests[0], reason: 'läuft auf 100.64.1.2' }],
      },
    ],
  ])('%s in the answer is refused (502)', async (_what, body) => {
    h.setCore(() => ({ body }));
    const r = await raw(h.url, '/s/api/friend/create', { headers: shareHeaders(ip()) });
    expect(r.status).toBe(502);
    expect(r.body).not.toContain('heimserver');
    expect(r.body).not.toContain('100.64');
  });
});

import { describe, expect, it } from 'vitest';
import { demoFetch, lookup, shiftTimes } from './static.js';
import type { DemoSnapshot } from './types.js';

const snapshot: DemoSnapshot = {
  capturedAt: '2026-12-01T10:00:00.000Z',
  responses: {
    '/api/servers': { status: 200, body: [{ id: 'a', lastSeen: '2026-12-01T09:58:00.000Z' }] },
    '/api/servers/a/history?range=24h': { status: 200, body: { points: [] } },
    '/api/servers/a/services': { status: 409, body: { error: 'agent_offline' } },
  },
  live: { snapshots: {}, updates: [] },
};

describe('static demo', () => {
  it('moves ISO timestamps by the age of the recording, nothing else', () => {
    const day = 24 * 3600_000;
    expect(
      shiftTimes({ at: '2026-12-01T09:58:00.000Z', name: '2026-12-01', n: 3, list: ['x'] }, day),
    ).toEqual({ at: '2026-12-02T09:58:00.000Z', name: '2026-12-01', n: 3, list: ['x'] });
  });

  it('finds a recording by path and query, else by path', () => {
    expect(lookup(snapshot, '/api/servers')?.status).toBe(200);
    expect(lookup(snapshot, '/api/servers/a/history?range=7d')?.body).toEqual({ points: [] });
    expect(lookup(snapshot, '/api/nothing')).toBeUndefined();
  });

  it('answers GET from the recording and refuses every change', async () => {
    const answer = demoFetch(snapshot, () => 0);
    const ok = await answer('/api/servers', 'GET');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(snapshot.responses['/api/servers']?.body);
    expect((await answer('/api/servers/a/services', 'GET')).status).toBe(409);
    expect((await answer('/api/unknown', 'GET')).status).toBe(404);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await answer('/api/servers', method);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('forbidden');
    }
  });
});

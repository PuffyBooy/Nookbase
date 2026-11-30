import { afterEach, describe, expect, it } from 'vitest';
import { briefingReadRequestSchema, type BriefingResponse } from '@hz/shared';
import { DEVICE_API_ROUTES, PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import { readSetting } from '../src/db/settings.js';
import { briefingUserKey } from '../src/briefing/service.js';
import { stepUp } from './agent-helpers.js';
import {
  AUDIT_SECRET,
  HOUR,
  briefingApp,
  getBriefing,
  seedEvents,
  type BriefingEnv,
} from './briefing-helpers.js';
import { SAME_ORIGIN, authHeaders } from './helpers.js';

let e: BriefingEnv | undefined;

afterEach(async () => {
  await e?.t.app.close();
  e = undefined;
});

function post(env: BriefingEnv, payload: unknown, headers = authHeaders(env.cookie)) {
  return env.t.app.inject({
    method: 'POST',
    url: '/api/briefing/read',
    headers,
    payload: payload as object,
  });
}

describe('briefing security (M35)', () => {
  it('both routes need the admin session and are not public or device routes', async () => {
    e = await briefingApp();
    expect(PUBLIC_API_ROUTES).not.toContain('/api/briefing');
    expect(DEVICE_API_ROUTES).not.toContain('/api/briefing');
    const get = await e.t.app.inject({ method: 'GET', url: '/api/briefing', headers: SAME_ORIGIN });
    expect(get.statusCode).toBe(401);
    const read = await post(e, { at: new Date().toISOString() }, { ...SAME_ORIGIN });
    expect(read.statusCode).toBe(401);
    const bad = await e.t.app.inject({
      method: 'GET',
      url: '/api/briefing',
      headers: { ...SAME_ORIGIN, cookie: 'hz_session=' + 'x'.repeat(43) },
    });
    expect(bad.statusCode).toBe(401);
  });

  it('a wall device cookie gets nothing from /api/briefing', async () => {
    e = await briefingApp();
    await stepUp(e.t, e.secret, e.cookie);
    const created = await e.t.app.inject({
      method: 'POST',
      url: '/api/settings/wall-devices',
      headers: authHeaders(e.cookie),
      payload: { name: 'Tablet Flur' },
    });
    expect(created.statusCode).toBe(200);
    const token = new URL(created.json<{ url: string }>().url).searchParams.get('t') ?? '';
    const paired = await e.t.app.inject({
      method: 'POST',
      url: '/api/wall/session',
      headers: SAME_ORIGIN,
      payload: { token },
    });
    const wallCookie = paired.cookies.find((c) => c.name === 'hz_wall')?.value ?? '';
    expect(wallCookie).not.toBe('');
    const headers = { ...SAME_ORIGIN, cookie: `hz_wall=${wallCookie}` };
    expect(
      (await e.t.app.inject({ method: 'GET', url: '/api/briefing', headers })).statusCode,
    ).toBe(401);
    expect((await post(e, { at: new Date().toISOString() }, headers)).statusCode).toBe(401);
    // The wall itself still works with the device cookie and carries only the compact line.
    const wall = await e.t.app.inject({ method: 'GET', url: '/api/wall/state', headers });
    expect(wall.statusCode).toBe(200);
    expect(Object.keys(wall.json<{ briefing: object }>().briefing ?? {}).sort()).toEqual([
      'label',
      'sentence',
      'tone',
    ]);
  });

  it('a cross-site POST is refused', async () => {
    e = await briefingApp();
    const res = await post(
      e,
      { at: new Date().toISOString() },
      { ...authHeaders(e.cookie), origin: 'https://evil.example' },
    );
    expect(res.statusCode).toBe(403);
  });

  it('the read body is strict: extra fields and bad dates are 400', async () => {
    e = await briefingApp();
    for (const body of [
      {},
      { at: 'gestern' },
      { at: 12345 },
      { at: new Date().toISOString(), userId: 99 },
      { at: new Date().toISOString(), readAt: 0 },
    ]) {
      const res = await post(e, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(
      briefingReadRequestSchema.safeParse({ at: '2026-11-25T12:00:00.000Z', x: 1 }).success,
    ).toBe(false);
  });

  it('"read" in the future is capped at now, so later events are never hidden', async () => {
    e = await briefingApp();
    const future = new Date(e.t.clock.t + 365 * 24 * HOUR).toISOString();
    const res = await post(e, { at: future });
    expect(res.statusCode).toBe(200);
    const b = res.json<BriefingResponse>();
    expect(Date.parse(b.readAt ?? '')).toBe(e.t.clock.t);
    const st = readSetting(e.t.db.db, briefingUserKey(1)) as { readAt: number };
    expect(st.readAt).toBe(e.t.clock.t);
    e.t.clock.advance(60_000);
    seedEvents(e.t, e.t.clock.t - 1000);
    expect((await getBriefing(e)).unread).toBe(true);
  });

  it('never leaks audit details, run output, deploy logs or check errors', async () => {
    e = await briefingApp({}, { captureLogs: true });
    seedEvents(e.t);
    const body = JSON.stringify(await getBriefing(e));
    expect(body).not.toContain(AUDIT_SECRET);
    const read = await post(e, { at: new Date(e.t.clock.t).toISOString() });
    expect(read.body).not.toContain(AUDIT_SECRET);
    const wall = await e.t.app.inject({
      method: 'GET',
      url: '/api/wall/state',
      headers: authHeaders(e.cookie),
    });
    expect(wall.body).not.toContain(AUDIT_SECRET);
    expect(e.t.logs.join('')).not.toContain(AUDIT_SECRET);
  });

  it('only in-app paths are linked', async () => {
    e = await briefingApp();
    seedEvents(e.t);
    const b = await getBriefing(e);
    for (const r of [...b.items, ...b.todos]) {
      if (r.href !== null) expect(r.href).toMatch(/^\/[a-z]/);
    }
  });
});

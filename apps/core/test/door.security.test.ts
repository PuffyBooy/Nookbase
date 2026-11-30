import { afterEach, describe, expect, it } from 'vitest';
import {
  MODULES_ENABLE_STEP_UP,
  TASK_KINDS,
  doorSettingsSchema,
  pushPayloadSchema,
  voiceSwitchEntitySchema,
} from '@hz/shared';
import { stepUp } from './agent-helpers.js';
import {
  CAMERA,
  FULL_SETTINGS,
  closeDoor,
  freshCode,
  openCalls,
  ring,
  wallDevice,
  wallOpen,
  withDoor,
  type DoorSetup,
} from './door-helpers.js';
import { HA_TOKEN } from './ha-helpers.js';
import { SAME_ORIGIN } from './helpers.js';

let s: DoorSetup | undefined;
afterEach(async () => {
  await closeDoor(s);
  s = undefined;
});

const ADMIN_ROUTES: ['GET' | 'PUT' | 'POST', string][] = [
  ['GET', '/api/door'],
  ['GET', '/api/door/events'],
  ['GET', '/api/door/settings'],
  ['PUT', '/api/door/settings'],
  ['POST', '/api/door/open'],
  ['GET', '/api/door/camera'],
  ['GET', '/api/door/images/1764072000000-AAAAAAAAAAAAAAAA'],
];

describe('door: access', () => {
  it('every door route needs the admin session; the wall cookie reaches only the wall routes', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    for (const [method, url] of ADMIN_ROUTES) {
      const anon = await s.t.app.inject({
        method,
        url,
        headers: SAME_ORIGIN,
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(anon.statusCode, `${method} ${url}`).toBe(401);
      const dev = await s.t.app.inject({
        method,
        url,
        headers: wall.cookie,
        ...(method === 'GET' ? {} : { payload: {} }),
      });
      expect(dev.statusCode, `${method} ${url} (wall)`).toBe(401);
    }
    for (const url of ['/api/wall/door', '/api/wall/door/image']) {
      const anon = await s.t.app.inject({ method: 'GET', url, headers: SAME_ORIGIN });
      expect(anon.statusCode, url).toBe(401);
    }
    const anonOpen = await wallOpen(s, SAME_ORIGIN, freshCode(s));
    expect(anonOpen.statusCode).toBe(401);
    // The admin session does not open through the wall route (no step-up there).
    await ring(s);
    const admin = await s.req('POST', '/api/wall/door/open', { confirm: true, code: '000000' });
    expect(admin.statusCode).toBe(403);
    expect(openCalls(s)).toHaveLength(0);
  });

  it('open without step-up is 403, without confirm 400, and nothing reaches HA', async () => {
    s = await withDoor();
    s.t.clock.advance(16 * 60_000);
    expect((await s.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(403);
    expect((await s.req('POST', '/api/door/open', {})).statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    expect((await s.req('POST', '/api/door/open', {})).statusCode).toBe(400);
    expect((await s.req('POST', '/api/door/open', { confirm: 'yes' })).statusCode).toBe(400);
    expect(openCalls(s)).toHaveLength(0);
  });

  it('module off: every door route (also the wall ones) is 404; enabling needs step-up', async () => {
    s = await withDoor({ modules: { door: false }, configure: false });
    const wall = await wallDevice(s);
    for (const [method, url] of ADMIN_ROUTES) {
      const res = await s.req(method, url, method === 'GET' ? undefined : {});
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.json()).toMatchObject({ error: 'module_disabled' });
    }
    const w = await s.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: wall.cookie });
    expect(w.statusCode).toBe(404);
    expect(MODULES_ENABLE_STEP_UP).toContain('door');
    s.t.clock.advance(16 * 60_000);
    const on = await s.req('PUT', '/api/settings/modules', { door: true });
    expect(on.statusCode).toBe(403);
  });

  it('a switched-off module ignores rings', async () => {
    s = await withDoor();
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/settings/modules', { door: false });
    s.ha.put('event.intercom_doorbell', new Date(s.t.clock.t).toISOString());
    await new Promise((r) => setTimeout(r, 80));
    await s.t.app.hzCore.door.idle();
    expect(s.push.hits).toHaveLength(0);
  });
});

describe('door: settings', () => {
  it('opener, camera and a new wall permission need step-up; wrong domains are 400', async () => {
    s = await withDoor({ configure: false });
    const wall = await wallDevice(s);
    s.t.clock.advance(16 * 60_000);
    const base = { ...FULL_SETTINGS, openerEntity: null, cameraEntity: null };
    // Without opener and camera: no step-up.
    expect((await s.req('PUT', '/api/door/settings', base)).statusCode).toBe(200);
    for (const patch of [
      { openerEntity: 'lock.front_door' },
      { cameraEntity: CAMERA },
      { wallOpenDevices: [wall.id] },
    ]) {
      const res = await s.req('PUT', '/api/door/settings', { ...base, ...patch });
      expect(res.statusCode, JSON.stringify(patch)).toBe(403);
    }
    for (const bad of [
      { openerEntity: 'light.kitchen' },
      { openerEntity: 'lock.front_door; rm' },
      { cameraEntity: 'sensor.x' },
      { cameraEntity: '../camera.x' },
      { ringEntity: 'switch.x' },
      { announceEntity: 'lock.front_door' },
      { arrivalEntity: 'sensor.gps' },
      { retentionDays: 0 },
      { retentionDays: 31 },
      { extra: true },
    ]) {
      expect(doorSettingsSchema.safeParse({ ...base, ...bad }).success, JSON.stringify(bad)).toBe(
        false,
      );
      const res = await s.req('PUT', '/api/door/settings', { ...base, ...bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    await stepUp(s.t, s.secret, s.cookie);
    const unknown = await s.req('PUT', '/api/door/settings', {
      ...base,
      wallOpenDevices: ['AAAAAAAAAAAAAAAAAAAAAA'],
    });
    expect(unknown.statusCode).toBe(400);
  });

  it('removing a wall permission or the device takes it away at once', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/door/settings', { ...FULL_SETTINGS, wallOpenDevices: [wall.id] });
    await ring(s);
    const del = await s.req('DELETE', `/api/settings/wall-devices/${wall.id}`);
    expect(del.statusCode).toBe(200);
    expect((await wallOpen(s, wall.cookie, freshCode(s))).statusCode).toBe(401);
    expect(openCalls(s)).toHaveLength(0);
  });
});

describe('door: wall open', () => {
  it('wrong codes are refused and block the device; a code is never accepted twice', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/door/settings', { ...FULL_SETTINGS, wallOpenDevices: [wall.id] });
    await ring(s);
    for (let i = 0; i < 3; i += 1) {
      const res = await wallOpen(s, wall.cookie, '000000');
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'invalid_credentials' });
    }
    // Blocked now, even with the right code.
    const blocked = await wallOpen(s, wall.cookie, freshCode(s));
    expect(blocked.statusCode).toBe(429);
    expect(openCalls(s)).toHaveLength(0);
  });

  it('a used code (replay) is refused', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/door/settings', { ...FULL_SETTINGS, wallOpenDevices: [wall.id] });
    await ring(s);
    const code = freshCode(s);
    expect((await wallOpen(s, wall.cookie, code)).statusCode).toBe(200);
    s.t.clock.advance(11_000);
    await ring(s);
    expect((await wallOpen(s, wall.cookie, code)).statusCode).toBe(403);
    expect(openCalls(s)).toHaveLength(1);
  });

  it('attempts per device are limited', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    await ring(s);
    // Not allowed: 403 each time, then 429 after 5 attempts in 5 min.
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1)
      codes.push((await wallOpen(s, wall.cookie, '123456')).statusCode);
    expect(codes).toEqual([403, 403, 403, 403, 403, 429]);
  });

  it('the wall cookie with a wrong Origin is refused', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    const res = await wallOpen(s, { ...wall.cookie, origin: 'https://evil.example' }, '123456');
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: 'bad_origin' });
  });
});

describe('door: review fixes', () => {
  it('"Neuer Link" for a wall device removes its door permission', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/door/settings', { ...FULL_SETTINGS, wallOpenDevices: [wall.id] });
    await stepUp(s.t, s.secret, s.cookie);
    const relink = await s.req('POST', `/api/settings/wall-devices/${wall.id}/link`, {});
    expect(relink.statusCode).toBe(200);
    const settings = await s.req('GET', '/api/door/settings');
    expect(settings.json()).toMatchObject({ wallOpenDevices: [] });
    const revoked = s.t.db.sqlite
      .prepare("SELECT target, details_json AS d FROM audit_log WHERE action = 'door.wall_revoked'")
      .all() as { target: string; d: string }[];
    expect(revoked).toEqual([{ target: wall.id, d: expect.stringContaining('relink') as string }]);
    // Paired again with the new link: ring tile without button and without image.
    const token = new URL(relink.json<{ url: string }>().url).searchParams.get('t') ?? '';
    const paired = await s.t.app.inject({
      method: 'POST',
      url: '/api/wall/session',
      headers: SAME_ORIGIN,
      payload: { token },
    });
    const c = paired.cookies.find((x) => x.name === 'hz_wall');
    const cookie = { ...SAME_ORIGIN, cookie: `hz_wall=${c?.value ?? ''}` };
    await ring(s);
    const st = await s.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: cookie });
    expect(st.json()).toMatchObject({ canOpen: false, ring: { image: false } });
    expect((await wallOpen(s, cookie, freshCode(s))).statusCode).toBe(403);
    expect(openCalls(s)).toHaveLength(0);
  });

  it('a failed HA call gives the 10 s open slot back', async () => {
    s = await withDoor();
    await stepUp(s.t, s.secret, s.cookie);
    s.ha.failing.add('lock.open');
    const failed = await s.req('POST', '/api/door/open', { confirm: true });
    expect(failed.statusCode).toBe(502);
    s.ha.failing.delete('lock.open');
    const ok = await s.req('POST', '/api/door/open', { confirm: true });
    expect(ok.statusCode).toBe(200);
    expect((await s.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(429);
  });

  it('10 wrong codes over all wall devices block every wall open and tell the admin', async () => {
    s = await withDoor();
    const walls = [];
    for (let i = 0; i < 5; i += 1) walls.push(await wallDevice(s, `Tablet ${i}`));
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/door/settings', {
      ...FULL_SETTINGS,
      wallOpenDevices: walls.map((w) => w.id),
    });
    await ring(s);
    const before = s.push.hits.length;
    let wrong = 0;
    for (const w of walls.slice(0, 4)) {
      for (let i = 0; i < 3 && wrong < 10; i += 1) {
        expect((await wallOpen(s, w.cookie, '000000')).statusCode).toBe(403);
        wrong += 1;
      }
    }
    expect(wrong).toBe(10);
    await s.t.app.hzCore.door.idle();
    await s.t.app.hzCore.push.idle();
    const last = walls[4];
    if (!last) throw new Error('no wall');
    const blocked = await wallOpen(s, last.cookie, freshCode(s));
    expect(blocked.statusCode).toBe(429);
    expect(openCalls(s)).toHaveLength(0);
    expect(s.push.hits.length).toBe(before + 1);
    const p = s.phone.decrypt(s.push.hits.at(-1)?.body ?? Buffer.alloc(0));
    expect(p).toMatchObject({ title: 'Tür: zu viele falsche Codes', level: 'crit' });
    // The phone still opens (step-up).
    await stepUp(s.t, s.secret, s.cookie);
    expect((await s.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(200);
  });
});

describe('door: nobody else can open', () => {
  it('no friend, gateway, voice, automation or agent path leads to a door action', async () => {
    s = await withDoor();
    const routes = s.t.app.hzRoutes;
    const doorRoutes = routes.filter((r) => /door/i.test(r.url));
    expect(doorRoutes.length).toBeGreaterThan(0);
    // The only exception (M39 Teil 2): the guest door link's state and open calls, which
    // take a guest door token only (door-guest.security.test.ts).
    const guestOnly = new Set([
      '/s/api/door',
      '/s/api/door/open',
      '/api/share-gateway/door',
      '/api/share-gateway/door/open',
    ]);
    for (const r of doorRoutes) {
      if (guestOnly.has(r.url)) continue;
      expect(r.url.startsWith('/api/door') || r.url.startsWith('/api/wall/door'), r.url).toBe(true);
    }
    // Share gateway and friend pages: no door route without a guest door token.
    const gw = await s.t.app.inject({
      method: 'POST',
      url: '/api/share-gateway/door/open',
      headers: { host: 'hz.test', authorization: 'Bearer x', 'x-share-token': 'x' },
      payload: {},
    });
    expect([401, 404]).toContain(gw.statusCode);
    const friend = await s.t.app.inject({ method: 'GET', url: '/s/x/door' });
    expect(friend.statusCode).not.toBe(200);
    // A share token is no session.
    const viaShare = await s.t.app.inject({
      method: 'POST',
      url: '/api/door/open',
      headers: { ...SAME_ORIGIN, 'x-share-token': 'x' },
      payload: { confirm: true },
    });
    expect(viaShare.statusCode).toBe(401);
    // Voice switches are input_boolean only; automation has no door kind.
    expect(voiceSwitchEntitySchema.safeParse('lock.front_door').success).toBe(false);
    expect(voiceSwitchEntitySchema.safeParse('button.intercom').success).toBe(false);
    expect(TASK_KINDS.some((k) => /door|open|lock/.test(k))).toBe(false);
    // The helper path (voice, announcement) refuses anything but helpers.
    await expect(s.t.app.hzCore.ha.setHelper('lock.front_door', true)).rejects.toThrow();
    expect(openCalls(s)).toHaveLength(0);
  });
});

describe('door: images and the HA token', () => {
  it('the image proxy fetches only the configured camera, no redirects, only images', async () => {
    s = await withDoor({ captureLogs: true });
    const cam = await s.req('GET', '/api/door/camera?entity=camera.other');
    expect(cam.statusCode).toBe(200);
    expect(cam.headers['content-security-policy']).toContain('sandbox');
    expect(cam.headers['cache-control']).toBe('private, no-store');
    expect(s.ha.httpRequests.map((r) => r.url)).toEqual([`/api/camera_proxy/${CAMERA}`]);
    expect(s.ha.httpRequests[0]?.authorization).toBe(`Bearer ${HA_TOKEN}`);

    // A redirect is not followed.
    s.ha.cameras.set(CAMERA, {
      body: Buffer.alloc(0),
      status: 302,
      location: 'http://169.254.169.254/latest/meta-data',
    });
    expect((await s.req('GET', '/api/door/camera')).statusCode).toBe(502);
    // HTML or SVG is no image.
    s.ha.cameras.set(CAMERA, {
      body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>'),
      contentType: 'image/svg+xml',
    });
    expect((await s.req('GET', '/api/door/camera')).statusCode).toBe(502);
    // Too big.
    s.ha.cameras.set(CAMERA, {
      body: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(3 * 1024 * 1024)]),
    });
    expect((await s.req('GET', '/api/door/camera')).statusCode).toBe(502);
    // HA refuses the token.
    s.ha.tokens.clear();
    const refused = await s.req('GET', '/api/door/camera');
    expect(refused.statusCode).toBe(502);
    expect(s.ha.httpRequests.every((r) => r.url === `/api/camera_proxy/${CAMERA}`)).toBe(true);

    for (const body of [refused.body, (await s.req('GET', '/api/door/settings')).body]) {
      expect(body).not.toContain(HA_TOKEN);
      expect(body).not.toContain(s.ha.url);
    }
    expect(s.t.logs.join('')).not.toContain(HA_TOKEN);
  });

  it('image ids are checked, images need the session and never appear in the gateway', async () => {
    s = await withDoor();
    await ring(s);
    for (const id of ['..%2F..%2Fetc%2Fpasswd', '1764072000000-AAAA', 'x'.repeat(40), '%00']) {
      const res = await s.req('GET', `/api/door/images/${id}`);
      expect(res.statusCode, id).toBe(400);
    }
    const missing = await s.req('GET', '/api/door/images/1764072000000-AAAAAAAAAAAAAAAA');
    expect(missing.statusCode).toBe(404);
    // The push image is a path inside the app, nothing else.
    expect(
      pushPayloadSchema.safeParse({
        title: 'x',
        body: 'x',
        level: 'warn',
        url: '/door',
        tag: 'x',
        image: 'https://evil.example/x.png',
      }).success,
    ).toBe(false);
    const gw = await s.t.app.inject({
      method: 'GET',
      url: '/api/share-gateway/door/images/1764072000000-AAAAAAAAAAAAAAAA',
      headers: { host: 'hz.test' },
    });
    expect(gw.statusCode).not.toBe(200);
  });
});

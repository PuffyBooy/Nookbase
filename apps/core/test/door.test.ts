import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOOR_RING_WINDOW_MS,
  doorEventsResponseSchema,
  doorStateSchema,
  wallDoorStateSchema,
} from '@hz/shared';
import { fromLocal } from '../src/calendar.js';
import { stepUp, until } from './agent-helpers.js';
import {
  ANNOUNCE,
  CAMERA,
  FULL_SETTINGS,
  JPEG,
  OPENER,
  PERSON,
  RING,
  audit,
  closeDoor,
  freshCode,
  openCalls,
  pushes,
  ring,
  wallDevice,
  wallOpen,
  withDoor,
  type DoorSetup,
} from './door-helpers.js';

let s: DoorSetup | undefined;
afterEach(async () => {
  await closeDoor(s);
  s = undefined;
});

const DAY = 24 * 60 * 60_000;

describe('ring', () => {
  it('sends a push with the image within 2 s, the Echo announcement and the wall tile', async () => {
    s = await withDoor();
    const started = Date.now();
    s.ha.put(RING, new Date(s.t.clock.t).toISOString(), { event_type: 'doorbell' });
    await until(() => s?.push.hits.length === 1, 2_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    await s.t.app.hzCore.door.idle();

    const [p] = pushes(s);
    expect(p).toMatchObject({
      title: 'Es klingelt an der Haustür',
      url: '/door',
      tag: 'door:ring',
    });
    expect(String(p?.body)).toMatch(/^\d{2}:\d{2} · /);
    expect(String(p?.image)).toMatch(/^\/api\/door\/images\/\d{13}-[A-Za-z0-9_-]{16}$/);
    // The phone wakes up at once.
    expect(s.push.hits[0]?.headers.urgency).toBe('high');

    // The image behind the push is the snapshot, with the session only.
    const img = await s.req('GET', String(p?.image));
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
    expect(img.rawPayload.equals(JPEG)).toBe(true);

    // Echo: the HA helper got the text (an HA automation reads it out).
    const announce = s.ha.calls.find((c) => c.domain === 'input_text');
    expect(announce).toMatchObject({ service: 'set_value', target: { entity_id: ANNOUNCE } });
    expect(String((announce?.serviceData as { value: string }).value)).toMatch(
      /^Es klingelt an der Haustür \(\d{2}:\d{2}\)$/,
    );

    const state = doorStateSchema.parse((await s.req('GET', '/api/door')).json());
    expect(state.status).toBe('ready');
    expect(state.ring?.imageId).toBe(String(p?.image).split('/').pop());
    expect(state.camera).toBe(true);
    expect(state.opener).toMatchObject({ entityId: OPENER, label: 'Haustür', available: true });

    const wall = await wallDevice(s);
    const ws = wallDoorStateSchema.parse(
      (await s.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: wall.cookie })).json(),
    );
    // Not allowed to open: the ring tile, but never the snapshot.
    expect(ws.ring?.image).toBe(false);
    const hidden = await s.t.app.inject({
      method: 'GET',
      url: '/api/wall/door/image',
      headers: wall.cookie,
    });
    expect(hidden.statusCode).toBe(404);
    // The tile goes away after the window.
    s.t.clock.advance(DOOR_RING_WINDOW_MS + 1);
    const later = wallDoorStateSchema.parse(
      (await s.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: wall.cookie })).json(),
    );
    expect(later.ring).toBeNull();

    const rings = audit(s, 'door.ring');
    expect(rings).toHaveLength(1);
    expect(rings[0]).toMatchObject({ actor: 'ha', pushed: 1 });
    // Nothing opened by itself.
    expect(openCalls(s)).toHaveLength(0);
  });

  it('counts one press once, ignores a restored old event and works without camera', async () => {
    s = await withDoor();
    await ring(s);
    // Second press within the cooldown: no second push.
    s.t.clock.advance(5_000);
    s.ha.put(RING, new Date(s.t.clock.t).toISOString());
    await new Promise((r) => setTimeout(r, 80));
    await s.t.app.hzCore.door.idle();
    expect(s.push.hits).toHaveLength(1);
    // HA restart: the entity comes back with its old time. No ring.
    s.t.clock.advance(5 * 60_000);
    s.ha.put(RING, 'unavailable');
    s.ha.put(RING, new Date(s.t.clock.t - 4 * 60_000).toISOString());
    await new Promise((r) => setTimeout(r, 80));
    await s.t.app.hzCore.door.idle();
    expect(s.push.hits).toHaveLength(1);

    // Camera down: the push goes out anyway, without image.
    s.ha.cameras.delete(CAMERA);
    await ring(s);
    const last = pushes(s).at(-1);
    expect(last?.title).toBe('Es klingelt an der Haustür');
    expect(last?.image).toBeUndefined();
    expect(audit(s, 'door.ring').at(-1)?.imageId).toBeNull();
  });

  it('a Shelly input (binary_sensor off -> on) rings too', async () => {
    s = await withDoor();
    s.ha.put('binary_sensor.klingel', 'off');
    await stepUp(s.t, s.secret, s.cookie);
    const res = await s.req('PUT', '/api/door/settings', {
      ...FULL_SETTINGS,
      ringEntity: 'binary_sensor.klingel',
      cameraEntity: null,
    });
    expect(res.statusCode).toBe(200);
    s.ha.put('binary_sensor.klingel', 'on');
    await until(() => s?.push.hits.length === 1, 2_000);
    s.t.clock.advance(20_000);
    s.ha.put('binary_sensor.klingel', 'off');
    await new Promise((r) => setTimeout(r, 50));
    expect(s.push.hits).toHaveLength(1);
  });

  it('respects the quiet hours only when asked to', async () => {
    s = await withDoor();
    s.t.clock.t = fromLocal(2026, 11, 26, 23, 30);
    await ring(s);
    expect(s.push.hits).toHaveLength(1);

    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/door/settings', { ...FULL_SETTINGS, ringIgnoresQuietHours: false });
    s.t.clock.advance(60_000);
    await ring(s);
    expect(s.push.hits).toHaveLength(1);
    expect(audit(s, 'door.ring').at(-1)).toMatchObject({ quiet: true, pushed: 0 });
  });
});

describe('open', () => {
  it('needs step-up; a second open in short order is slowed', async () => {
    s = await withDoor();
    s.t.clock.advance(16 * 60_000); // the step-up of the setup has run out
    const denied = await s.req('POST', '/api/door/open', { confirm: true });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: 'step_up_required' });
    expect(openCalls(s)).toHaveLength(0);

    await stepUp(s.t, s.secret, s.cookie);
    const ok = await s.req('POST', '/api/door/open', { confirm: true });
    expect(ok.statusCode).toBe(200);
    expect(openCalls(s)).toEqual([
      expect.objectContaining({ domain: 'lock', service: 'open', target: { entity_id: OPENER } }),
    ]);

    const again = await s.req('POST', '/api/door/open', { confirm: true });
    expect(again.statusCode).toBe(429);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(0);
    expect(openCalls(s)).toHaveLength(1);

    const opens = audit(s, 'door.open');
    expect(opens).toEqual([expect.objectContaining({ actor: 'admin', source: 'phone' })]);
    expect(audit(s, 'door.open_failed').at(-1)).toMatchObject({
      reason: 'Zu schnell hintereinander',
    });
  });

  it('wall device: no button without permission, with permission only in the window and with code', async () => {
    s = await withDoor();
    const wall = await wallDevice(s);
    await ring(s);
    const before = wallDoorStateSchema.parse(
      (await s.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: wall.cookie })).json(),
    );
    expect(before.canOpen).toBe(false);
    const refused = await wallOpen(s, wall.cookie, freshCode(s));
    expect(refused.statusCode).toBe(403);
    expect(openCalls(s)).toHaveLength(0);

    await stepUp(s.t, s.secret, s.cookie);
    const allow = await s.req('PUT', '/api/door/settings', {
      ...FULL_SETTINGS,
      wallOpenDevices: [wall.id],
    });
    expect(allow.statusCode).toBe(200);
    s.t.clock.advance(DOOR_RING_WINDOW_MS); // window over
    const late = await wallOpen(s, wall.cookie, freshCode(s));
    expect(late.statusCode).toBe(409);

    await ring(s);
    const st = wallDoorStateSchema.parse(
      (await s.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: wall.cookie })).json(),
    );
    expect(st.canOpen).toBe(true);
    const img = await s.t.app.inject({
      method: 'GET',
      url: '/api/wall/door/image',
      headers: wall.cookie,
    });
    expect(img.statusCode).toBe(200);
    const ok = await wallOpen(s, wall.cookie, freshCode(s));
    expect(ok.statusCode).toBe(200);
    expect(openCalls(s)).toHaveLength(1);
    expect(audit(s, 'door.open').at(-1)).toMatchObject({
      actor: `wall:${wall.id}`,
      source: 'wall',
      device: 'Tablet Flur',
    });
  });

  it('arrival only asks "Tür öffnen?" and never opens', async () => {
    s = await withDoor();
    s.ha.put(PERSON, 'home');
    await until(() => s?.push.hits.length === 1, 2_000);
    expect(pushes(s)[0]).toMatchObject({ title: 'Tür öffnen?', url: '/door?open=1' });
    await new Promise((r) => setTimeout(r, 50));
    expect(openCalls(s)).toHaveLength(0);
    expect(audit(s, 'door.arrival')).toHaveLength(1);
    // Leaving and coming back within 10 min: no second push.
    s.ha.put(PERSON, 'not_home');
    s.ha.put(PERSON, 'home');
    await new Promise((r) => setTimeout(r, 50));
    expect(s.push.hits).toHaveLength(1);
  });
});

describe('history and snapshots', () => {
  it('lists rings, opens and failures with images, newest first', async () => {
    s = await withDoor();
    await ring(s);
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('POST', '/api/door/open', { confirm: true });
    await s.req('POST', '/api/door/open', { confirm: true });
    const { events } = doorEventsResponseSchema.parse(
      (await s.req('GET', '/api/door/events')).json(),
    );
    expect(events.map((e) => e.kind)).toEqual(['open_failed', 'open', 'ring']);
    expect(events[2]?.imageId).toMatch(/^\d{13}-/);
    expect(events[1]).toMatchObject({ source: 'phone', device: null });
  });

  it('deletes snapshots after the retention period', async () => {
    s = await withDoor();
    await ring(s);
    const dir = join(s.dataDir, 'door');
    expect(readdirSync(dir)).toHaveLength(1);
    const id = String(pushes(s)[0]?.image).split('/').pop() ?? '';
    s.t.clock.advance(6 * DAY);
    expect(await s.t.app.hzCore.door.service.prune()).toBe(0);
    s.t.clock.advance(DAY + 1);
    expect(await s.t.app.hzCore.door.service.prune()).toBe(1);
    expect(readdirSync(dir)).toHaveLength(0);
    expect((await s.req('GET', `/api/door/images/${id}`)).statusCode).toBe(404);
    // The ring itself stays in the history (without image).
    expect(audit(s, 'door.ring')).toHaveLength(1);
  });
});

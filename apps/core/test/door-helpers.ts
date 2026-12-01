import type { LightMyRequestResponse } from 'fastify';
import type { DoorSettings, Modules } from '@hz/shared';
import { DOOR_SETTINGS_DEFAULTS } from '@hz/shared';
import { stepUp, until } from './agent-helpers.js';
import { FAST_HA, FakeHa, HA_TOKEN } from './ha-helpers.js';
import {
  SAME_ORIGIN,
  authHeaders,
  completeSetup,
  emptyDir,
  makeApp,
  totpCode,
  type TestApp,
} from './helpers.js';
import { MockPushService, makeDevice, type TestDevice } from './push-helpers.js';

export const RING = 'event.intercom_doorbell';
export const OPENER = 'lock.front_door';
export const CAMERA = 'camera.intercom';
export const ANNOUNCE = 'input_text.door_announce';
export const PERSON = 'person.admin';

/** Smallest JPEG-looking body (magic bytes are all the core checks). */
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);

export interface DoorSetup {
  t: TestApp;
  ha: FakeHa;
  push: MockPushService;
  phone: TestDevice;
  cookie: string;
  secret: string;
  dataDir: string;
  req(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    url: string,
    payload?: unknown,
  ): Promise<LightMyRequestResponse>;
}

export const FULL_SETTINGS: DoorSettings = {
  ...DOOR_SETTINGS_DEFAULTS,
  ringEntity: RING,
  openerEntity: OPENER,
  cameraEntity: CAMERA,
  announceEntity: ANNOUNCE,
  arrivalEntity: PERSON,
};

/**
 * App with module door on, a fake Home Assistant (BTicino Intercom-like entities:
 * an event entity for the bell, the lock with OPEN, a camera) and a mock push
 * service with one registered phone. `configure: false` leaves the door settings empty.
 */
export async function withDoor(
  opts: {
    modules?: Partial<Modules>;
    configure?: boolean;
    captureLogs?: boolean;
    features?: NonNullable<Parameters<typeof makeApp>[0]>['features'];
    settings?: DoorSettings;
  } = {},
): Promise<DoorSetup> {
  const ha = new FakeHa();
  const t0 = '2026-11-25T11:00:00.000000+00:00';
  ha.put(RING, 'unknown', { friendly_name: 'Klingel', event_type: 'doorbell' }, t0);
  ha.put(CAMERA, 'idle', { friendly_name: 'Gegensprechanlage Kamera' }, t0);
  ha.put(ANNOUNCE, '', { friendly_name: 'Ansage Tür', max: 100 }, t0);
  ha.put(PERSON, 'not_home', { friendly_name: 'Admin' }, t0);
  ha.cameras.set(CAMERA, { body: JPEG });
  await ha.start();
  const push = new MockPushService();
  await push.start();
  const dataDir = emptyDir();
  const t = await makeApp({
    haOptions: FAST_HA,
    pushTransport: push.transport,
    env: { HZ_DATA_DIR: dataDir },
    modules: { door: true, ...opts.modules },
    ...(opts.captureLogs ? { captureLogs: true } : {}),
    ...(opts.features ? { features: opts.features } : {}),
  });
  const { cookie, secret } = await completeSetup(t);
  const req: DoorSetup['req'] = (method, url, payload) =>
    t.app.inject({
      method,
      url,
      headers: authHeaders(cookie),
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  const phone = makeDevice('/phone');
  const sub = await req('POST', '/api/push/subscriptions', { subscription: phone.subscription });
  if (sub.statusCode !== 200) throw new Error(`push subscribe ${sub.statusCode}`);
  const s: DoorSetup = { t, ha, push, phone, cookie, secret, dataDir, req };
  if (opts.modules?.homeassistant !== false) {
    await stepUp(t, secret, cookie);
    const res = await req('PUT', '/api/ha/settings', { url: ha.url, token: HA_TOKEN });
    if (res.statusCode !== 200) throw new Error(`ha settings ${res.statusCode}`);
    await until(() => t.app.hzCore.ha.settings().status === 'connected');
  }
  if (opts.configure !== false) {
    await stepUp(t, secret, cookie);
    const res = await req('PUT', '/api/door/settings', opts.settings ?? FULL_SETTINGS);
    if (res.statusCode !== 200) throw new Error(`door settings ${res.statusCode} ${res.body}`);
  }
  return s;
}

export async function closeDoor(s: DoorSetup | undefined): Promise<void> {
  if (!s) return;
  await s.t.app.close();
  await s.ha.stop();
  await s.push.stop();
}

/** Presses the bell (BTicino Intercom event entity: state = time of the event). */
export async function ring(s: DoorSetup): Promise<void> {
  s.ha.put(RING, new Date(s.t.clock.t).toISOString(), { event_type: 'doorbell' });
  await until(() => s.t.app.hzCore.door.service.state().ring !== null, 2_000);
  await s.t.app.hzCore.door.idle();
  await s.t.app.hzCore.push.idle();
}

/** Decrypted push payloads the phone got. */
export function pushes(s: DoorSetup): Record<string, unknown>[] {
  return s.push.hits.map((h) => s.phone.decrypt(h.body) as Record<string, unknown>);
}

export function audit(s: DoorSetup, action: string): Record<string, unknown>[] {
  return (
    s.t.db.sqlite
      .prepare('SELECT actor, details_json AS d FROM audit_log WHERE action = ? ORDER BY id')
      .all(action) as { actor: string; d: string | null }[]
  ).map((r) => ({ actor: r.actor, ...(r.d ? (JSON.parse(r.d) as object) : {}) }));
}

export const openCalls = (s: DoorSetup) =>
  s.ha.calls.filter(
    (c) =>
      (c.target as { entity_id?: string } | undefined)?.entity_id === OPENER ||
      c.service === 'open' ||
      c.service === 'unlock' ||
      c.service === 'press',
  );

// ---- wall devices ----------------------------------------------------------------------

export async function wallDevice(
  s: DoorSetup,
  name = 'Tablet Flur',
): Promise<{ id: string; cookie: Record<string, string> }> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await s.req('POST', '/api/settings/wall-devices', { name });
  if (res.statusCode !== 200) throw new Error(`wall device ${res.statusCode}`);
  const body = res.json<{ device: { id: string }; url: string }>();
  const token = new URL(body.url).searchParams.get('t') ?? '';
  const paired = await s.t.app.inject({
    method: 'POST',
    url: '/api/wall/session',
    headers: SAME_ORIGIN,
    payload: { token },
  });
  const c = paired.cookies.find((x) => x.name === 'hz_wall');
  if (!c) throw new Error('no wall cookie');
  return { id: body.device.id, cookie: { ...SAME_ORIGIN, cookie: `hz_wall=${c.value}` } };
}

/** Next TOTP code (moves the fake clock one step, so it was never used before). */
export function freshCode(s: DoorSetup): string {
  s.t.clock.advance(30_000);
  return totpCode(s.secret, s.t.clock.t);
}

export function wallOpen(s: DoorSetup, headers: Record<string, string>, code: string) {
  return s.t.app.inject({
    method: 'POST',
    url: '/api/wall/door/open',
    headers,
    payload: { confirm: true, code },
  });
}

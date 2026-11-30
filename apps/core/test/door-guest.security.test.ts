import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOOR_GUEST_PER_MIN,
  DOOR_GUEST_WINDOW_MS,
  doorEventsResponseSchema,
  doorGuestStateSchema,
  inviteCreateResponseSchema,
  shareErrorResponseSchema,
} from '@hz/shared';
import { stepUp } from './agent-helpers.js';
import {
  CAMERA,
  JPEG,
  OPENER,
  audit,
  closeDoor,
  openCalls,
  pushes,
  withDoor,
  type DoorSetup,
} from './door-helpers.js';
import { HOST } from './helpers.js';
import { nextIp } from './share-helpers.js';
import { doorGuestTokenHash } from '../src/share/invites.js';

/*
 * M39 Teil 2 guest door link: the owner's explicit exception to "friends can never open".
 * Created with step-up, at most 24 h, usable once plus a 5 minute re-press window, push
 * and history (with snapshot) on every opening, revocable at once, strict rate limits,
 * token hashed at rest, and no other route reachable with it.
 */

let s: DoorSetup | undefined;
afterEach(async () => {
  await closeDoor(s);
  s = undefined;
});

async function setup(opts: Parameters<typeof withDoor>[0] = {}): Promise<DoorSetup> {
  s = await withDoor(opts);
  return s;
}

async function createLink(
  d: DoorSetup,
  hours = 4,
  label = 'Oma',
): Promise<{ id: string; token: string }> {
  await stepUp(d.t, d.secret, d.cookie);
  const res = await d.req('POST', '/api/invites', { kind: 'door', label, hours });
  if (res.statusCode !== 201) throw new Error(`door link ${res.statusCode} ${res.body}`);
  const body = inviteCreateResponseSchema.parse(res.json());
  const m = /\/s\/d\/([A-Za-z0-9_-]{43})$/.exec(body.urls.tailnet);
  if (!m?.[1]) throw new Error(`url ${body.urls.tailnet}`);
  return { id: body.invite.id, token: m[1] };
}

function guest(
  d: DoorSetup,
  method: 'GET' | 'POST',
  path: string,
  token: string,
  ip: string = nextIp(),
) {
  return d.t.app.inject({
    method,
    url: `/s/api/${path}`,
    headers: {
      host: HOST,
      'x-forwarded-for': ip,
      authorization: `Share ${token}`,
      ...(method === 'POST' ? { origin: `https://${HOST}` } : {}),
    },
    ...(method === 'POST' ? { payload: path === 'door/open' ? { confirm: true } : {} } : {}),
  });
}

const press = (d: DoorSetup, token: string, ip?: string) =>
  guest(d, 'POST', 'door/open', token, ip);

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  if (!cond()) throw new Error('waitFor timed out');
}

async function settle(d: DoorSetup): Promise<void> {
  await d.t.app.hzCore.door.idle();
  await d.t.app.hzCore.push.idle();
}

describe('creating a guest door link', () => {
  it('needs a session and step-up, hours 1..24, module door and an opener', async () => {
    const d = await setup();
    const anon = await d.t.app.inject({
      method: 'POST',
      url: '/api/invites',
      headers: { host: HOST, origin: `https://${HOST}` },
      payload: { kind: 'door', label: 'Oma', hours: 2 },
    });
    expect(anon.statusCode).toBe(401);
    // Step-up has expired by now (setup moved the clock): 403 step_up_required.
    d.t.clock.advance(16 * 60_000);
    const noStep = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 2 });
    expect(noStep.statusCode).toBe(403);
    expect(noStep.json<{ error: string }>().error).toBe('step_up_required');
    await stepUp(d.t, d.secret, d.cookie);
    for (const hours of [0, 25, 1.5, -1, 1000]) {
      const r = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours });
      expect(r.statusCode, String(hours)).toBe(400);
    }
    const extra = await d.req('POST', '/api/invites', {
      kind: 'door',
      label: 'Oma',
      hours: 2,
      expires: '30d',
    });
    expect(extra.statusCode).toBe(400);
    // 24 h is the cap: expiresAt exactly 24 h after creation.
    const before = d.t.clock.t;
    const ok = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 24 });
    expect(ok.statusCode).toBe(201);
    const inv = inviteCreateResponseSchema.parse(ok.json()).invite;
    expect(Date.parse(inv.expiresAt) - before).toBe(24 * 3_600_000);
  });

  it('module door off: 404 module_disabled; no opener: 409', async () => {
    const d = await setup({ configure: false });
    await stepUp(d.t, d.secret, d.cookie);
    const noOpener = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 2 });
    expect(noOpener.statusCode).toBe(409);
    d.t.app.hzCore.modules.set({ door: false });
    const off = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 2 });
    expect(off.statusCode).toBe(404);
    expect(off.json<{ error: string }>().error).toBe('module_disabled');
  });

  it('the token is stored only as a hash of its own domain, never in audit or log', async () => {
    const d = await setup({ captureLogs: true });
    const { token } = await createLink(d);
    const dump = JSON.stringify(
      d.t.db.sqlite.prepare('SELECT key, value_json FROM settings').all(),
    );
    expect(dump).not.toContain(token);
    expect(dump).toContain(doorGuestTokenHash(token));
    const auditDump = JSON.stringify(d.t.db.sqlite.prepare('SELECT * FROM audit_log').all());
    expect(auditDump).not.toContain(token);
    expect(audit(d, 'door.guest_link_created')).toHaveLength(1);
    await guest(d, 'GET', 'door', token);
    expect(d.t.logs.join('\n')).not.toContain(token);
  });
});

describe('using a guest door link', () => {
  it('first press opens with push and snapshot, re-press within 5 minutes, then dead', async () => {
    const d = await setup();
    const { token } = await createLink(d, 4, 'Oma');
    const st = await guest(d, 'GET', 'door', token);
    expect(st.statusCode, st.body).toBe(200);
    expect(doorGuestStateSchema.parse(st.json()).state).toBe('ready');

    const first = await press(d, token);
    expect(first.statusCode, first.body).toBe(200);
    const body = doorGuestStateSchema.parse(first.json());
    expect(body.state).toBe('window');
    expect(Date.parse(body.windowUntil ?? '') - d.t.clock.t).toBeLessThanOrEqual(
      DOOR_GUEST_WINDOW_MS,
    );
    expect(openCalls(d)).toHaveLength(1);
    await settle(d);
    // Push to the admin on every opening, with the snapshot.
    const p = pushes(d).filter((x) => x.title === 'Gast-Link: Tür geöffnet');
    expect(p).toHaveLength(1);
    expect(String(p[0]?.body)).toContain('Oma');
    expect(String(p[0]?.image)).toMatch(/^\/api\/door\/images\//);
    // History: source guest, with picture.
    const ev = doorEventsResponseSchema.parse((await d.req('GET', '/api/door/events')).json());
    const open = ev.events.find((e) => e.kind === 'open');
    expect(open?.source).toBe('guest');
    expect(open?.device).toBe('Oma');
    expect(open?.imageId).not.toBeNull();

    // Again after the door interval (10 s), inside the window.
    d.t.clock.advance(11_000);
    expect((await press(d, token)).statusCode).toBe(200);
    expect(openCalls(d)).toHaveLength(2);
    await settle(d);
    expect(pushes(d).filter((x) => x.title === 'Gast-Link: Tür geöffnet')).toHaveLength(2);

    // After the window the link is dead for good.
    d.t.clock.advance(DOOR_GUEST_WINDOW_MS);
    const dead = await press(d, token);
    expect(dead.statusCode).toBe(410);
    expect(shareErrorResponseSchema.parse(dead.json()).error).toBe('expired');
    expect((await guest(d, 'GET', 'door', token)).statusCode).toBe(410);
    expect(openCalls(d)).toHaveLength(2);
    const list = (await d.req('GET', '/api/invites')).json<{
      invites: { state: string; opens: number }[];
    }>();
    expect(list.invites[0]).toMatchObject({ state: 'used', opens: 2 });
  });

  it('parallel first presses: one open, the window starts once', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    const results = await Promise.all([press(d, token), press(d, token), press(d, token)]);
    const codes = results.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 429)).toHaveLength(2);
    expect(openCalls(d)).toHaveLength(1);
    const ok = results.find((r) => r.statusCode === 200);
    const until = doorGuestStateSchema.parse(ok?.json()).windowUntil;
    // A later press sees the same window end (not moved by the parallel presses).
    d.t.clock.advance(61_000);
    const again = doorGuestStateSchema.parse((await press(d, token)).json());
    expect(again.windowUntil).toBe(until);
  });

  it('expires after its hours even if never pressed', async () => {
    const d = await setup();
    const { token } = await createLink(d, 1);
    d.t.clock.advance(3_600_000);
    expect((await guest(d, 'GET', 'door', token)).statusCode).toBe(410);
    expect((await press(d, token)).statusCode).toBe(410);
    expect(openCalls(d)).toHaveLength(0);
  });

  it('the window never outlasts the link expiry', async () => {
    const d = await setup();
    const { token } = await createLink(d, 1);
    d.t.clock.advance(3_600_000 - 60_000);
    const r = doorGuestStateSchema.parse((await press(d, token)).json());
    expect(r.windowUntil).toBe(r.expiresAt);
    d.t.clock.advance(61_000);
    expect((await press(d, token)).statusCode).toBe(410);
  });

  it('revoking works at once, also inside the window', async () => {
    const d = await setup();
    const { id, token } = await createLink(d);
    expect((await press(d, token)).statusCode).toBe(200);
    const rv = await d.req('POST', `/api/invites/${id}/revoke`, {});
    expect(rv.statusCode).toBe(200);
    d.t.clock.advance(11_000);
    const after = await press(d, token);
    expect(after.statusCode).toBe(410);
    expect(shareErrorResponseSchema.parse(after.json()).error).toBe('revoked');
    expect(openCalls(d)).toHaveLength(1);
    expect(audit(d, 'door.guest_link_revoked')).toHaveLength(1);
  });

  it('revoked while the camera snapshot runs: the door is not pressed', async () => {
    const d = await setup();
    const { id, token } = await createLink(d);
    // Hold the camera so the revoke lands between the checks and the press.
    d.ha.cameras.set(CAMERA, { body: JPEG, delayMs: 400 });
    const cams = () => d.ha.httpRequests.filter((r) => r.url.includes('camera_proxy')).length;
    const before = cams();
    const pending = press(d, token);
    await waitFor(() => cams() > before);
    expect((await d.req('POST', `/api/invites/${id}/revoke`, {})).statusCode).toBe(200);
    const r = await pending;
    expect(r.statusCode).toBe(410);
    expect(shareErrorResponseSchema.parse(r.json()).error).toBe('revoked');
    expect(openCalls(d)).toHaveLength(0);
    await settle(d);
    expect(pushes(d).filter((x) => x.title === 'Gast-Link: Tür geöffnet')).toHaveLength(0);
    expect(audit(d, 'door.open_failed').at(-1)).toMatchObject({
      source: 'guest',
      reason: 'Link nicht mehr gültig',
    });
  });

  it('module door switched off during the snapshot: no press', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    d.ha.cameras.set(CAMERA, { body: JPEG, delayMs: 400 });
    const cams = () => d.ha.httpRequests.filter((r) => r.url.includes('camera_proxy')).length;
    const before = cams();
    const pending = press(d, token);
    await waitFor(() => cams() > before);
    d.t.app.hzCore.modules.set({ door: false });
    expect((await pending).statusCode).toBe(410);
    expect(openCalls(d)).toHaveLength(0);
  });

  it('a press inside the door interval: 429 at once, no snapshot, no press, audited', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    expect((await press(d, token)).statusCode).toBe(200);
    const cams = () => d.ha.httpRequests.filter((r) => r.url.includes('camera_proxy')).length;
    const before = cams();
    d.t.clock.advance(3_000);
    const r = await press(d, token);
    expect(r.statusCode).toBe(429);
    expect(cams()).toBe(before);
    expect(openCalls(d)).toHaveLength(1);
    expect(audit(d, 'door.open_failed').at(-1)).toMatchObject({
      actor: expect.stringMatching(/^guest:/),
      source: 'guest',
      reason: 'Zu schnell hintereinander',
    });
    await settle(d);
    expect(pushes(d).filter((x) => x.title === 'Gast-Link: Tür geöffnet')).toHaveLength(1);
  });

  it('HA refusing the open: 503, and the window still started (no second first press)', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    d.ha.failing.add('lock.open');
    const r = await press(d, token);
    expect(r.statusCode).toBe(503);
    d.ha.failing.delete('lock.open');
    const st = doorGuestStateSchema.parse((await guest(d, 'GET', 'door', token)).json());
    expect(st.state).toBe('window');
  });
});

describe('rate limits', () => {
  it('at most 3 presses per link and minute, from any IP, refused before the door', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    for (let i = 0; i < DOOR_GUEST_PER_MIN; i++) {
      expect((await press(d, token)).statusCode, `press ${i}`).toBe(200);
      d.t.clock.advance(11_000);
    }
    const next = await press(d, token);
    expect(next.statusCode).toBe(429);
    expect(openCalls(d)).toHaveLength(DOOR_GUEST_PER_MIN);
    // The link's own limit answered: the door service never saw the extra press.
    expect(audit(d, 'door.open_failed')).toHaveLength(0);
  });

  it('the press budget per link is shared by the tailnet and the gateway way in', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    d.t.app.hzCore.modules.set({ games: true });
    await stepUp(d.t, d.secret, d.cookie);
    const put = await d.req('PUT', '/api/settings/share-gateway', {
      enabled: true,
      publicUrl: 'https://spiel.example.org',
    });
    expect(put.statusCode, put.body).toBe(200);
    const gw = (await d.req('POST', '/api/settings/share-gateway/token')).json<{ token: string }>()
      .token;
    const viaGateway = () =>
      d.t.app.inject({
        method: 'POST',
        url: '/api/share-gateway/door/open',
        headers: {
          host: HOST,
          authorization: `Bearer ${gw}`,
          'x-share-token': token,
          'x-share-client-ip': nextIp(),
        },
        payload: { confirm: true },
      });
    const codes: number[] = [];
    for (let i = 0; i < DOOR_GUEST_PER_MIN + 1; i++) {
      codes.push((i % 2 === 0 ? await press(d, token) : await viaGateway()).statusCode);
      d.t.clock.advance(11_000);
    }
    expect(
      codes.slice(0, DOOR_GUEST_PER_MIN).every((c) => c === 200),
      codes.join(),
    ).toBe(true);
    expect(codes.at(-1)).toBe(429);
    expect(openCalls(d)).toHaveLength(DOOR_GUEST_PER_MIN);
  });

  it('per IP: 10 door calls per minute; unknown tokens block the IP (guessing)', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    const ip = nextIp();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++) codes.push((await guest(d, 'GET', 'door', token, ip)).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 200)).toBe(true);
    expect(codes[10]).toBe(429);

    const guesser = nextIp();
    for (let i = 0; i < 5; i++) {
      const r = await guest(d, 'GET', 'door', `${'G'.repeat(42)}${i}`, guesser);
      expect(r.statusCode).toBe(404);
    }
    const blocked = await guest(d, 'GET', 'door', token, guesser);
    expect(blocked.statusCode).toBe(429);
  });
});

describe('isolation', () => {
  it('the door token reaches no other route, and no other token reaches the door', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    for (const path of ['friend', 'friend/portal', 'status', 'invite', 'wishes', 'print']) {
      const r = await guest(d, 'GET', path, token);
      expect([404, 400], `${path} ${r.statusCode}`).toContain(r.statusCode);
    }
    for (const path of ['door/images', 'door/events', 'door/settings', 'door/camera']) {
      expect((await guest(d, 'GET', path, token)).statusCode, path).toBe(404);
    }
    // The admin door API needs a session, whatever the guest sends.
    for (const url of ['/api/door', '/api/door/events', '/api/door/camera']) {
      const r = await d.t.app.inject({
        method: 'GET',
        url,
        headers: { host: HOST, authorization: `Share ${token}` },
      });
      expect(r.statusCode, url).toBe(401);
    }
    // Another kind of token (a print invitation) never opens the door.
    d.t.app.hzCore.modules.set({ printer: true });
    await stepUp(d.t, d.secret, d.cookie);
    const inv = await d.req('POST', '/api/invites', {
      kind: 'print',
      label: 'Max',
      expires: '1d',
      access: '7d',
    });
    expect(inv.statusCode, inv.body).toBe(201);
    const invToken = inviteCreateResponseSchema
      .parse(inv.json())
      .urls.tailnet.split('/s/e/')[1] as string;
    expect((await press(d, invToken)).statusCode).toBe(404);
    expect(openCalls(d)).toHaveLength(0);
  });

  it('nothing about the home on the guest answer', async () => {
    const d = await setup();
    const { token } = await createLink(d, 4, 'Oma Erika');
    const r = await guest(d, 'GET', 'door', token);
    expect(Object.keys(r.json<object>()).sort()).toEqual([
      'expiresAt',
      'openedAt',
      'state',
      'windowUntil',
    ]);
    const p = await press(d, token);
    for (const body of [r.body, p.body]) {
      for (const secret of [OPENER, CAMERA, 'Oma', 'Erika', 'lock.', 'camera.', 'image']) {
        expect(body).not.toContain(secret);
      }
    }
  });

  it('module door switched off: the link answers like an unknown token', async () => {
    const d = await setup();
    const { token } = await createLink(d);
    d.t.app.hzCore.modules.set({ door: false });
    const r = await guest(d, 'GET', 'door', token);
    expect(r.statusCode).toBe(404);
    expect(shareErrorResponseSchema.parse(r.json()).error).toBe('not_found');
    expect((await press(d, token)).statusCode).toBe(404);
    expect(openCalls(d)).toHaveLength(0);
  });

  it('the token is looked up in constant time (no early exit, timingSafeEqual)', () => {
    const src = readFileSync(new URL('../src/share/invites.ts', import.meta.url), 'utf8');
    const byHash = src.slice(src.indexOf('private byHash'), src.indexOf('private audit'));
    expect(byHash).toContain('timingSafeEqual(');
    expect(byHash).not.toMatch(/return x;|\.find\(|break;/);
    expect(src).not.toMatch(/tokenHash\s*===|===\s*\w+\.tokenHash/);
  });
});

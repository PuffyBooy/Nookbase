import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DOOR_SETTINGS_DEFAULTS,
  inviteCreateResponseSchema,
  switchbotEventsResponseSchema,
  switchbotSettingsSchema,
  switchbotStateSchema,
} from '@hz/shared';
import { stepUp, until } from './agent-helpers.js';
import { HOST } from './helpers.js';
import { nextIp } from './share-helpers.js';
import { FULL_SETTINGS, OPENER, audit, openCalls, pushes } from './door-helpers.js';
import {
  BOT,
  HA_LOCK,
  LOCK,
  METER,
  PLUG,
  REMOTE_SENTINEL,
  SB_SECRET,
  SB_TOKEN,
  closeSwitchbot,
  command,
  sb,
  withSwitchbot,
  type SbSetup,
} from './switchbot-helpers.js';
import { switchbotSign } from '../src/switchbot/client.js';

/*
 * SwitchBot module: token and secret encrypted and never shown, every unlock only with
 * step-up and confirm (checked before anything else), a push on every unlock (also
 * outside the hub), a fixed command allowlist, fixed error codes, and the guest door link
 * as the only way for someone else to unlock.
 */

let s: SbSetup | undefined;
afterEach(async () => {
  await closeSwitchbot(s);
  s = undefined;
});

async function setup(opts: Parameters<typeof withSwitchbot>[0] = {}): Promise<SbSetup> {
  s = await withSwitchbot(opts);
  return s;
}

/** Lets the 15 minute step-up run out. */
const expireStepUp = (d: SbSetup): void => d.t.clock.advance(16 * 60_000);

describe('SwitchBot signature', () => {
  it('signs token + t + nonce with HMAC-SHA256 (base64)', () => {
    const sig = switchbotSign('tok', 'sec', '1700000000000', 'abc');
    expect(sig).toBe(createHmac('sha256', 'sec').update('tok1700000000000abc').digest('base64'));
  });
});

describe('SwitchBot module gate and settings', () => {
  it('answers 404 module_disabled while the module is off; switching on needs step-up', async () => {
    const d = await setup({ modules: { switchbot: false }, creds: false });
    for (const url of ['/api/switchbot', '/api/switchbot/settings', '/api/switchbot/events']) {
      const res = await d.req('GET', url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json<{ error: string }>().error).toBe('module_disabled');
    }
    expireStepUp(d);
    const on = await d.req('PUT', '/api/settings/modules', { switchbot: true });
    expect(on.statusCode).toBe(403);
    expect(on.json<{ error: string }>().error).toBe('step_up_required');
  });

  it('needs a session', async () => {
    const d = await setup({ creds: false });
    const res = await d.t.app.inject({ method: 'GET', url: '/api/switchbot' });
    expect(res.statusCode).toBe(401);
  });

  it('stores token and secret encrypted, only with step-up, and never shows them', async () => {
    const d = await setup({ creds: false, captureLogs: true });
    expireStepUp(d);
    const denied = await d.req('PUT', '/api/switchbot/settings', {
      token: SB_TOKEN,
      secret: SB_SECRET,
    });
    expect(denied.statusCode).toBe(403);
    await stepUp(d.t, d.secret, d.cookie);
    // Token without secret is refused.
    expect((await d.req('PUT', '/api/switchbot/settings', { token: SB_TOKEN })).statusCode).toBe(
      400,
    );
    const ok = await d.req('PUT', '/api/switchbot/settings', {
      token: SB_TOKEN,
      secret: SB_SECRET,
    });
    expect(ok.statusCode).toBe(200);
    const view = switchbotSettingsSchema.parse(ok.json());
    expect(view.tokenSet).toBe(true);
    await sb(d).poll(true);
    const all = [
      ok.body,
      (await d.req('GET', '/api/switchbot/settings')).body,
      (await d.req('GET', '/api/switchbot')).body,
      JSON.stringify(d.t.db.sqlite.prepare('SELECT * FROM settings').all()),
      JSON.stringify(d.t.db.sqlite.prepare('SELECT * FROM audit_log').all()),
      d.t.logs.join('\n'),
    ].join('\n');
    expect(all).not.toContain(SB_TOKEN);
    expect(all).not.toContain(SB_SECRET);
    // Every request was signed correctly.
    expect(d.cloud.badSignatures).toBe(0);
    expect(d.cloud.requests.length).toBeGreaterThan(0);
  });

  it('forgets the credentials only with step-up', async () => {
    const d = await setup();
    expireStepUp(d);
    expect((await d.req('DELETE', '/api/switchbot/settings/credentials')).statusCode).toBe(403);
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('DELETE', '/api/switchbot/settings/credentials');
    expect(res.statusCode).toBe(200);
    expect(switchbotSettingsSchema.parse(res.json()).tokenSet).toBe(false);
    const st = switchbotStateSchema.parse((await d.req('GET', '/api/switchbot')).json());
    expect(st.cloud).toBe('not_configured');
    expect(st.devices).toEqual([]);
  });

  it('maps a rejected token to a fixed error and never echoes the remote body', async () => {
    const d = await setup();
    d.cloud.fail = { status: 401, body: `{"message":"${REMOTE_SENTINEL}"}` };
    await stepUp(d.t, d.secret, d.cookie);
    const ref = await d.req('POST', '/api/switchbot/refresh');
    expect(ref.statusCode).toBe(200);
    const st = switchbotStateSchema.parse(ref.json());
    expect(st.cloud).toBe('error');
    expect(st.error).toBe('unauthorized');
    const cmd = await command(d, 'cloud', LOCK, { command: 'lock' });
    expect(cmd.statusCode).toBe(502);
    for (const body of [ref.body, cmd.body]) expect(body).not.toContain(REMOTE_SENTINEL);
  });
});

describe('SwitchBot devices and commands', () => {
  it('lists the devices with kinds, drops bad ids and IR remotes', async () => {
    const d = await setup();
    const st = switchbotStateSchema.parse((await d.req('GET', '/api/switchbot')).json());
    expect(st.cloud).toBe('ok');
    const byId = new Map(st.devices.map((x) => [x.id, x]));
    expect([...byId.keys()].sort()).toEqual([BOT, LOCK, METER, PLUG].sort());
    expect(byId.get(LOCK)?.kind).toBe('lock');
    expect(byId.get(LOCK)?.lock).toEqual({ state: 'locked', door: 'closed' });
    expect(byId.get(LOCK)?.commands).toEqual(['lock', 'unlock']);
    expect(byId.get(METER)?.commands).toEqual([]);
    expect(byId.get(METER)?.temperature).toBe(22.5);
    expect(byId.get(PLUG)?.watts).toBe(12.5);
  });

  it('locks without step-up, no push', async () => {
    const d = await setup();
    expireStepUp(d);
    const before = d.push.hits.length;
    const res = await command(d, 'cloud', LOCK, { command: 'lock' });
    expect(res.statusCode).toBe(200);
    expect(d.cloud.commands()).toEqual([{ id: LOCK, command: 'lock' }]);
    await d.t.app.hzCore.push.idle();
    expect(d.push.hits.length).toBe(before);
    expect(audit(d, 'switchbot.lock')).toHaveLength(1);
  });

  it('refuses unlock without step-up before anything else (even for unknown devices)', async () => {
    const d = await setup();
    expireStepUp(d);
    for (const [src, id] of [
      ['cloud', LOCK],
      ['cloud', 'NOPE000000'],
      ['ha', 'lock.nope'],
      ['bogus', 'x'],
    ] as const) {
      const res = await command(d, src, id, { command: 'unlock', confirm: true });
      expect(res.statusCode, `${src}/${id}`).toBe(403);
      expect(res.json<{ error: string }>().error).toBe('step_up_required');
    }
    expect(d.cloud.commands()).toEqual([]);
  });

  it('unlocks only with step-up and confirm, sends a push and writes the history', async () => {
    const d = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    const noConfirm = await command(d, 'cloud', LOCK, { command: 'unlock' });
    expect(noConfirm.statusCode).toBe(400);
    expect(d.cloud.commands()).toEqual([]);
    const res = await command(d, 'cloud', LOCK, { command: 'unlock', confirm: true });
    expect(res.statusCode).toBe(200);
    expect(d.cloud.commands()).toEqual([{ id: LOCK, command: 'unlock' }]);
    await sb(d).idle();
    await d.t.app.hzCore.push.idle();
    const p = pushes(d).find((x) => String(x.title).startsWith('Aufgesperrt'));
    expect(p?.title).toBe('Aufgesperrt: Wohnungstür');
    expect(p?.url).toBe('/switchbot');
    const ev = switchbotEventsResponseSchema.parse(
      (await d.req('GET', '/api/switchbot/events')).json(),
    );
    expect(ev.events[0]).toMatchObject({ kind: 'unlock', by: 'admin', device: 'Wohnungstür' });
    // A second unlock right away is slowed down and never reaches the lock.
    const again = await command(d, 'cloud', LOCK, { command: 'unlock', confirm: true });
    expect(again.statusCode).toBe(429);
    expect(d.cloud.commands()).toHaveLength(1);
    // The poll sees "unlocked": that was the hub itself, no second push.
    const n = d.push.hits.length;
    await sb(d).poll(true);
    await sb(d).idle();
    await d.t.app.hzCore.push.idle();
    expect(d.push.hits.length).toBe(n);
  });

  it('only sends allowlisted commands for the device kind', async () => {
    const d = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    const cases: [string, unknown][] = [
      [LOCK, { command: 'press' }],
      [LOCK, { command: 'turnOn' }],
      [PLUG, { command: 'unlock', confirm: true }],
      [BOT, { command: 'lock' }],
      [METER, { command: 'turnOn' }],
      [LOCK, { command: 'setAll' }],
      [LOCK, { command: 'unlock', confirm: true, parameter: 'x' }],
      [LOCK, { command: 'lock;unlock' }],
    ];
    for (const [id, body] of cases) {
      const res = await command(d, 'cloud', id, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(d.cloud.commands()).toEqual([]);
    // Path tricks never reach the cloud as a device id.
    const trick = await command(d, 'cloud', '..%2F..%2Fdevices', { command: 'turnOn' });
    expect([400, 404]).toContain(trick.statusCode);
    expect(d.cloud.commands()).toEqual([]);
    const on = await command(d, 'cloud', BOT, { command: 'press' });
    expect(on.statusCode).toBe(200);
    expect(d.cloud.commands()).toEqual([{ id: BOT, command: 'press' }]);
  });

  it('pushes and records an unlock done outside the hub (poll)', async () => {
    const d = await setup();
    const status = d.cloud.status[LOCK];
    if (!status) throw new Error('no status');
    status.lockState = 'unlocked';
    await sb(d).poll(true);
    await sb(d).idle();
    await d.t.app.hzCore.push.idle();
    expect(pushes(d).some((x) => x.title === 'Aufgesperrt: Wohnungstür')).toBe(true);
    expect(audit(d, 'switchbot.unlocked_outside')).toHaveLength(1);
    status.lockState = 'jammed';
    await sb(d).poll(true);
    await sb(d).idle();
    await d.t.app.hzCore.push.idle();
    expect(pushes(d).some((x) => x.title === 'Schloss blockiert')).toBe(true);
  });

  it('switching the module off stops everything and forgets the devices', async () => {
    const d = await setup();
    expireStepUp(d);
    const off = await d.req('PUT', '/api/settings/modules', { switchbot: false });
    expect(off.statusCode).toBe(200);
    expect(sb(d).state().devices).toEqual([]);
    const n = d.cloud.requests.length;
    await sb(d).poll(true);
    expect(d.cloud.requests.length).toBe(n);
  });
});

describe('SwitchBot over Home Assistant', () => {
  async function haSetup(): Promise<SbSetup> {
    const d = await setup({ creds: false });
    d.ha.put(HA_LOCK, 'locked', { friendly_name: 'Wohnungstür (BLE)', supported_features: 0 });
    await until(() => d.t.app.hzCore.ha.entityState(HA_LOCK) === 'locked');
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('PUT', '/api/switchbot/settings', { haLocks: [HA_LOCK] });
    expect(res.statusCode).toBe(200);
    return d;
  }

  it('locks and unlocks an HA lock with the same rules', async () => {
    const d = await haSetup();
    const st = switchbotStateSchema.parse((await d.req('GET', '/api/switchbot')).json());
    expect(st.devices[0]).toMatchObject({ source: 'ha', id: HA_LOCK, kind: 'lock' });
    expireStepUp(d);
    const denied = await command(d, 'ha', HA_LOCK, { command: 'unlock', confirm: true });
    expect(denied.statusCode).toBe(403);
    expect(d.ha.calls.filter((c) => c.domain === 'lock')).toEqual([]);
    await stepUp(d.t, d.secret, d.cookie);
    const ok = await command(d, 'ha', HA_LOCK, { command: 'unlock', confirm: true });
    expect(ok.statusCode).toBe(200);
    expect(d.ha.calls.filter((c) => c.domain === 'lock').map((c) => c.service)).toEqual(['unlock']);
    await sb(d).idle();
    await d.t.app.hzCore.push.idle();
    // Own unlock: one push only (the HA state change is not reported again).
    expect(pushes(d).filter((x) => String(x.title).startsWith('Aufgesperrt'))).toHaveLength(1);
  });

  it('pushes when the HA lock is unlocked outside the hub', async () => {
    const d = await haSetup();
    d.ha.put(HA_LOCK, 'unlocked');
    await until(() => audit(d, 'switchbot.unlocked_outside').length === 1);
    await sb(d).idle();
    await d.t.app.hzCore.push.idle();
    expect(pushes(d).some((x) => String(x.title).startsWith('Aufgesperrt'))).toBe(true);
  });

  it('never unlocks an HA lock while the module is off', async () => {
    const d = await haSetup();
    expect(sb(d).isEnabled).toBe(true);
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('PUT', '/api/settings/modules', { switchbot: false })).statusCode).toBe(
      200,
    );
    await expect(sb(d).command('ha', HA_LOCK, 'unlock')).rejects.toThrow();
    expect(sb(d).guestLock()).toBeNull();
    expect(d.ha.calls.filter((c) => c.domain === 'lock')).toEqual([]);
  });

  it('refuses entities other than lock.*', async () => {
    const d = await setup({ creds: false });
    await stepUp(d.t, d.secret, d.cookie);
    for (const bad of ['switch.x', 'lock.X', 'lock.a;b', 'button.door']) {
      const res = await d.req('PUT', '/api/switchbot/settings', { haLocks: [bad] });
      expect(res.statusCode, bad).toBe(400);
    }
  });
});

describe('SwitchBot and the guest door link', () => {
  async function createLink(d: SbSetup): Promise<string> {
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 4 });
    if (res.statusCode !== 201) throw new Error(`door link ${res.statusCode} ${res.body}`);
    const body = inviteCreateResponseSchema.parse(res.json());
    const m = /\/s\/d\/([A-Za-z0-9_-]{43})$/.exec(body.urls.tailnet);
    if (!m?.[1]) throw new Error('url');
    return m[1];
  }

  const press = (d: SbSetup, token: string) =>
    d.t.app.inject({
      method: 'POST',
      url: '/s/api/door/open',
      headers: {
        host: HOST,
        'x-forwarded-for': nextIp(),
        authorization: `Share ${token}`,
        origin: `https://${HOST}`,
      },
      payload: { confirm: true },
    });

  it('a guest link unlocks nothing of SwitchBot unless a guest lock is chosen', async () => {
    const d = await setup();
    const token = await createLink(d);
    const res = await press(d, token);
    expect(res.statusCode).toBe(200);
    expect(openCalls(d).length).toBeGreaterThan(0);
    expect(d.cloud.commands()).toEqual([]);
  });

  it('choosing the guest lock needs step-up and a known lock', async () => {
    const d = await setup();
    expireStepUp(d);
    const denied = await d.req('PUT', '/api/switchbot/settings', {
      guestLock: { source: 'cloud', id: LOCK },
    });
    expect(denied.statusCode).toBe(403);
    await stepUp(d.t, d.secret, d.cookie);
    for (const ref of [
      { source: 'cloud', id: BOT },
      { source: 'cloud', id: 'UNKNOWN0000' },
      { source: 'ha', id: 'lock.not_configured' },
    ]) {
      const res = await d.req('PUT', '/api/switchbot/settings', { guestLock: ref });
      expect(res.statusCode, JSON.stringify(ref)).toBe(400);
    }
  });

  it('with a guest lock, a guest press opens the front door and unlocks the lock, with push', async () => {
    const d = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    const set = await d.req('PUT', '/api/switchbot/settings', {
      guestLock: { source: 'cloud', id: LOCK },
    });
    expect(set.statusCode).toBe(200);
    const token = await createLink(d);
    expireStepUp(d);
    const res = await press(d, token);
    expect(res.statusCode).toBe(200);
    expect(
      openCalls(d).some((c) => (c.target as { entity_id?: string }).entity_id === OPENER),
    ).toBe(true);
    expect(d.cloud.commands()).toEqual([{ id: LOCK, command: 'unlock' }]);
    await sb(d).idle();
    await d.t.app.hzCore.door.idle();
    await d.t.app.hzCore.push.idle();
    const unlocks = audit(d, 'switchbot.unlock');
    expect(unlocks).toHaveLength(1);
    expect(String(unlocks[0]?.actor)).toMatch(/^guest:/);
    expect(pushes(d).some((x) => String(x.title).startsWith('Aufgesperrt'))).toBe(true);
    // Module switchbot off: the link opens only the front door again.
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('PUT', '/api/settings/modules', { switchbot: false })).statusCode).toBe(
      200,
    );
    d.t.clock.advance(20_000);
    const again = await press(d, token);
    expect(again.statusCode).toBe(200);
    expect(d.cloud.commands()).toHaveLength(1);
  });

  it('a link made before a guest lock was chosen never unlocks it later', async () => {
    const d = await setup();
    const before = await createLink(d);
    await stepUp(d.t, d.secret, d.cookie);
    const set = await d.req('PUT', '/api/switchbot/settings', {
      guestLock: { source: 'cloud', id: LOCK },
    });
    expect(set.statusCode).toBe(200);
    const res = await press(d, before);
    expect(res.statusCode).toBe(200);
    expect(openCalls(d).length).toBeGreaterThan(0);
    expect(d.cloud.commands()).toEqual([]);
    // A link made now carries the lock; dropping the guest lock stops it again.
    const after = await createLink(d);
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('PUT', '/api/switchbot/settings', { guestLock: null })).statusCode).toBe(
      200,
    );
    d.t.clock.advance(20_000);
    expect((await press(d, after)).statusCode).toBe(200);
    expect(d.cloud.commands()).toEqual([]);
  });

  it('a guest link works with only the SwitchBot lock (no HA opener)', async () => {
    const d = await setup({ door: { ...FULL_SETTINGS, openerEntity: null } });
    await stepUp(d.t, d.secret, d.cookie);
    // No opener and no guest lock: no guest link.
    const none = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 4 });
    expect(none.statusCode).toBe(409);
    expect(
      (
        await d.req('PUT', '/api/switchbot/settings', {
          guestLock: { source: 'cloud', id: LOCK },
        })
      ).statusCode,
    ).toBe(200);
    const token = await createLink(d);
    const res = await press(d, token);
    expect(res.statusCode).toBe(200);
    expect(d.cloud.commands()).toEqual([{ id: LOCK, command: 'unlock' }]);
    expect(openCalls(d)).toEqual([]);
    expect(DOOR_SETTINGS_DEFAULTS.openerEntity).toBeNull();
  });

  it('there is no other way in: share and friend routes have no SwitchBot', async () => {
    const d = await setup();
    for (const url of [
      '/s/api/switchbot',
      '/s/api/door/switchbot',
      '/api/share-gateway/switchbot',
    ]) {
      const res = await d.t.app.inject({ method: 'POST', url, payload: { command: 'unlock' } });
      expect(res.statusCode, url).toBeGreaterThanOrEqual(400);
    }
    expect(d.cloud.commands()).toEqual([]);
  });
});

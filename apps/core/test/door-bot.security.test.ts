import { afterEach, describe, expect, it } from 'vitest';
import { doorSettingsSchema, inviteCreateResponseSchema, type DoorSettings } from '@hz/shared';
import { stepUp } from './agent-helpers.js';
import { HOST } from './helpers.js';
import { nextIp } from './share-helpers.js';
import {
  FULL_SETTINGS,
  audit,
  freshCode,
  openCalls,
  ring,
  wallDevice,
  wallOpen,
} from './door-helpers.js';
import {
  BOT,
  LOCK,
  PLUG,
  closeSwitchbot,
  command,
  sb,
  withSwitchbot,
  type SbSetup,
} from './switchbot-helpers.js';

/*
 * Door opener through a SwitchBot Bot (old intercoms without an API, e.g. BTicino Classe
 * 100X with firmware 1.x). The Bot is an opener like the HA one: step-up, one open per
 * 10 s, history; the SwitchBot page can never press it (that would skip step-up).
 */

let s: SbSetup | undefined;
afterEach(async () => {
  await closeSwitchbot(s);
  s = undefined;
});

const BOT_SETTINGS: DoorSettings = { ...FULL_SETTINGS, openerEntity: null, openerBot: BOT };
const expireStepUp = (d: SbSetup): void => d.t.clock.advance(16 * 60_000);
const presses = (d: SbSetup) => d.cloud.commands().filter((c) => c.id === BOT);

/** SwitchBot with token, door with the Bot as opener (HA still gives the ring). */
async function setup(): Promise<SbSetup> {
  s = await withSwitchbot();
  await stepUp(s.t, s.secret, s.cookie);
  const res = await s.req('PUT', '/api/door/settings', BOT_SETTINGS);
  if (res.statusCode !== 200) throw new Error(`door settings ${res.statusCode} ${res.body}`);
  return s;
}

describe('door bot: settings', () => {
  it('choosing the Bot needs step-up; unknown ids, non-Bots and two openers are refused', async () => {
    s = await withSwitchbot();
    const d = s;
    expireStepUp(d);
    expect((await d.req('PUT', '/api/door/settings', BOT_SETTINGS)).statusCode).toBe(403);
    await stepUp(d.t, d.secret, d.cookie);
    for (const bad of [
      { openerBot: 'C27111FFFFFF' },
      { openerBot: LOCK },
      { openerBot: PLUG },
      { openerEntity: 'lock.front_door', openerBot: BOT },
    ]) {
      const res = await d.req('PUT', '/api/door/settings', { ...BOT_SETTINGS, ...bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    for (const bad of ['../x', 'a b', 'x'.repeat(65), 7]) {
      expect(doorSettingsSchema.safeParse({ ...BOT_SETTINGS, openerBot: bad }).success).toBe(false);
    }
    expect(audit(d, 'door.settings').some((a) => a.openerBot === BOT)).toBe(false);
    expect((await d.req('PUT', '/api/door/settings', BOT_SETTINGS)).statusCode).toBe(200);
    expect(audit(d, 'door.settings').at(-1)).toMatchObject({ openerBot: BOT, openerEntity: null });
    expect(presses(d)).toEqual([]);
  });

  it('old stored settings and old clients without openerBot keep working', async () => {
    s = await withSwitchbot();
    const d = s;
    const old: Partial<DoorSettings> = { ...FULL_SETTINGS };
    delete old.openerBot;
    await stepUp(d.t, d.secret, d.cookie);
    // An older client does not send openerBot.
    expect((await d.req('PUT', '/api/door/settings', old)).statusCode).toBe(200);
    // Settings stored before this field existed.
    d.t.db.sqlite
      .prepare("UPDATE settings SET value_json = ? WHERE key = 'door.settings'")
      .run(JSON.stringify(old));
    // Drop the cached copy so the service reads the stored row again.
    (d.t.app.hzCore.door.service as unknown as { cache: unknown }).cache = null;
    const got = await d.req('GET', '/api/door/settings');
    expect(got.statusCode).toBe(200);
    expect(got.json()).toMatchObject({ openerBot: null, openerEntity: FULL_SETTINGS.openerEntity });
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(200);
    expect(openCalls(d).length).toBeGreaterThan(0);
    expect(presses(d)).toEqual([]);
  });

  it('shows the Bot as opener', async () => {
    const d = await setup();
    const st = await d.req('GET', '/api/door');
    expect(st.json()).toMatchObject({
      status: 'ready',
      opener: { kind: 'switchbot', entityId: BOT, label: 'Kaffee', available: true },
    });
  });
});

describe('door bot: open', () => {
  it('opens only with step-up and confirm, once per 10 s, and writes the history', async () => {
    const d = await setup();
    expireStepUp(d);
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(403);
    expect(presses(d)).toEqual([]);
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('POST', '/api/door/open', {})).statusCode).toBe(400);
    expect(presses(d)).toEqual([]);
    const ok = await d.req('POST', '/api/door/open', { confirm: true });
    expect(ok.statusCode).toBe(200);
    expect(presses(d)).toEqual([{ id: BOT, command: 'press' }]);
    expect(openCalls(d)).toEqual([]);
    const again = await d.req('POST', '/api/door/open', { confirm: true });
    expect(again.statusCode).toBe(429);
    expect(presses(d)).toHaveLength(1);
    expect(audit(d, 'door.open')).toHaveLength(1);
    expect(audit(d, 'switchbot.command').at(-1)).toMatchObject({
      command: 'press',
      actor: 'admin',
    });
  });

  it('a failed press gives the slot back and is in the history', async () => {
    const d = await setup();
    d.cloud.fail = { status: 500, body: 'x' };
    const res = await d.req('POST', '/api/door/open', { confirm: true });
    expect(res.statusCode).toBe(502);
    expect(audit(d, 'door.open_failed')).toHaveLength(1);
    d.cloud.fail = null;
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(200);
  });

  it('module switchbot off: the door does not open and nothing is pressed', async () => {
    const d = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('PUT', '/api/settings/modules', { switchbot: false })).statusCode).toBe(
      200,
    );
    const res = await d.req('POST', '/api/door/open', { confirm: true });
    expect(res.statusCode).toBe(502);
    expect(presses(d)).toEqual([]);
    expect((await d.req('GET', '/api/door')).json()).toMatchObject({
      opener: { kind: 'switchbot', available: false },
    });
  });

  it('an allowed wall device opens with the Bot within the ring window and a code', async () => {
    const d = await setup();
    const wall = await wallDevice(d);
    await stepUp(d.t, d.secret, d.cookie);
    const set = await d.req('PUT', '/api/door/settings', {
      ...BOT_SETTINGS,
      wallOpenDevices: [wall.id],
    });
    expect(set.statusCode).toBe(200);
    // No ring: refused.
    expect((await wallOpen(d, wall.cookie, freshCode(d))).statusCode).toBe(409);
    expect(presses(d)).toEqual([]);
    await ring(d);
    const st = await d.t.app.inject({ method: 'GET', url: '/api/wall/door', headers: wall.cookie });
    expect(st.json()).toMatchObject({ canOpen: true });
    expect((await wallOpen(d, wall.cookie, '000000')).statusCode).toBe(403);
    expect(presses(d)).toEqual([]);
    expect((await wallOpen(d, wall.cookie, freshCode(d))).statusCode).toBe(200);
    expect(presses(d)).toEqual([{ id: BOT, command: 'press' }]);
  });

  it('a guest door link presses the Bot once (no HA opener needed)', async () => {
    const d = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('POST', '/api/invites', { kind: 'door', label: 'Oma', hours: 4 });
    expect(res.statusCode).toBe(201);
    const m = /\/s\/d\/([A-Za-z0-9_-]{43})$/.exec(
      inviteCreateResponseSchema.parse(res.json()).urls.tailnet,
    );
    const token = m?.[1] ?? '';
    const open = await d.t.app.inject({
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
    expect(open.statusCode).toBe(200);
    expect(presses(d)).toEqual([{ id: BOT, command: 'press' }]);
    expect(String(audit(d, 'door.open').at(-1)?.actor)).toMatch(/^guest:/);
  });
});

describe('door bot: no other way', () => {
  it('the SwitchBot page cannot press, switch or see commands for the door Bot', async () => {
    const d = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    for (const cmd of ['press', 'turnOn', 'turnOff']) {
      const res = await command(d, 'cloud', BOT, { command: cmd, confirm: true });
      expect(res.statusCode, cmd).toBe(403);
    }
    expect(presses(d)).toEqual([]);
    const dev = sb(d)
      .state()
      .devices.find((x) => x.id === BOT);
    expect(dev?.commands).toEqual([]);
    // Other devices keep their commands; the door path cannot reach another Bot or device.
    expect((await command(d, 'cloud', PLUG, { command: 'turnOff' })).statusCode).toBe(200);
    await expect(
      sb(d).command('cloud', PLUG, 'turnOn', { actor: 'admin', who: 'admin', door: true }),
    ).rejects.toMatchObject({ status: 403 });
    // Back to the HA opener: the Bot is an ordinary Bot again.
    await stepUp(d.t, d.secret, d.cookie);
    const back = await d.req('PUT', '/api/door/settings', { ...BOT_SETTINGS, openerBot: null });
    expect(back.statusCode).toBe(200);
    expect((await command(d, 'cloud', BOT, { command: 'press' })).statusCode).toBe(200);
    expect(presses(d)).toEqual([{ id: BOT, command: 'press' }]);
    expect(audit(d, 'door.open')).toEqual([]);
  });
});

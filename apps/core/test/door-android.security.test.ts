import { afterEach, describe, expect, it } from 'vitest';
import { DOOR_ANDROID_DEFAULTS, type DoorSettings } from '@hz/shared';
import {
  ANDROID_COMMANDS,
  findButton,
  labelAt,
  notificationIds,
  parseStep,
  parseUiDump,
  slidePath,
  quoteText,
} from '../src/door/android.js';
import { stepUp } from './agent-helpers.js';
import { authHeaders } from './helpers.js';
import { buildZip } from './zip-builder.js';
import { FakeAdbd, fakePng, notificationDump, uiDump } from './adb-helpers.js';
import { FULL_SETTINGS, audit, closeDoor, withDoor, type DoorSetup } from './door-helpers.js';

/*
 * Door opener through the intercom app in a virtual Android (Redroid, ADB). The core
 * sends only fixed commands; the button is found in the UI dump, never by coordinates
 * from a request. Screen, input, APK install and opening need step-up.
 */

const APP = 'com.legrandgroup.c100x';
const OPEN_BTN = { id: `${APP}:id/btn_open`, desc: 'Open door', bounds: '[100,1000][300,1100]' };
const LIVE_BTN = { text: 'Live', bounds: '[0,0][200,100]' };

let s: DoorSetup | undefined;
let adbd: FakeAdbd | undefined;
afterEach(async () => {
  await closeDoor(s);
  await adbd?.stop();
  s = undefined;
  adbd = undefined;
});

/** Every command the core may send (anything else is a finding). */
const ALLOWED = [
  /^screencap -p$/,
  /^input tap \d{1,4} \d{1,4}$/,
  /^input swipe \d{1,4} \d{1,4} \d{1,4} \d{1,4} (?:300|800)$/,
  /^input keyevent \d{1,4}$/,
  /^input text '(?:[^']|'\\'')*'$/,
  /^uiautomator dump \/data\/local\/tmp\/nb-ui\.xml >\/dev\/null 2>&1; cat \/data\/local\/tmp\/nb-ui\.xml; rm -f \/data\/local\/tmp\/nb-ui\.xml$/,
  /^monkey -p [\w.]+ -c android\.intent\.category\.LAUNCHER 1$/,
  /^pm path [\w.]+$/,
  /^pm list packages -3$/,
  /^pm install -r -g \/data\/local\/tmp\/nb-door\.apk; rm -f \/data\/local\/tmp\/nb-door\.apk$/,
  /^pm install -r -g (?:\/data\/local\/tmp\/nb-split-\d{1,2}\.apk ?)+; rm -f (?:\/data\/local\/tmp\/nb-split-\d{1,2}\.apk ?)+$/,
  /^dumpsys notification --noredact$/,
];
const allAllowed = (cmds: string[]): boolean => cmds.every((c) => ALLOWED.some((r) => r.test(c)));
const taps = (d: FakeAdbd): string[] => d.commands.filter((c) => c.startsWith('input tap'));

function settings(port: number, extra: Partial<DoorSettings['openerAndroid'] & object> = {}) {
  return {
    ...FULL_SETTINGS,
    openerEntity: null,
    openerAndroid: { ...DOOR_ANDROID_DEFAULTS, port, buttons: ['btn_open'], ...extra },
  } satisfies DoorSettings;
}

async function setup(
  opts: { screen?: string; extra?: Partial<NonNullable<DoorSettings['openerAndroid']>> } = {},
): Promise<{ d: DoorSetup; a: FakeAdbd }> {
  const a = new FakeAdbd();
  await a.start();
  adbd = a;
  let screen = opts.screen ?? uiDump([OPEN_BTN]);
  a.handler = (cmd) => {
    if (cmd.startsWith('uiautomator')) return screen;
    if (cmd.startsWith('monkey')) {
      screen = uiDump([OPEN_BTN, LIVE_BTN]);
      return 'Events injected: 1';
    }
    if (cmd.startsWith('pm path')) return `package:/data/app/${APP}/base.apk\n`;
    if (cmd === 'screencap -p') return fakePng(720, 1280);
    return '';
  };
  const d = await withDoor({ configure: false });
  s = d;
  await stepUp(d.t, d.secret, d.cookie);
  const res = await d.req('PUT', '/api/door/settings', settings(a.port, opts.extra));
  if (res.statusCode !== 200) throw new Error(`door settings ${res.statusCode} ${res.body}`);
  d.t.app.hzCore.door.service.android.wait = async () => undefined;
  return { d, a };
}

const expireStepUp = (d: DoorSetup): void => d.t.clock.advance(16 * 60_000);

describe('door android: commands', () => {
  it('quotes the login text so the shell never sees it as code', () => {
    expect(quoteText("a'b c")).toBe(`'a'\\''b%sc'`);
    expect(ANDROID_COMMANDS.text("x'; reboot; '")).toBe(`input text 'x'\\'';%sreboot;%s'\\'''`);
    for (const bad of ['', 'ä', 'a\nb', 'a\u0000', 'x'.repeat(201)]) {
      expect(() => quoteText(bad)).toThrow();
    }
  });

  it('builds commands only from checked numbers and package names', () => {
    expect(() => ANDROID_COMMANDS.tap(-1, 0)).toThrow();
    expect(() => ANDROID_COMMANDS.tap(1.5, 0)).toThrow();
    expect(() => ANDROID_COMMANDS.tap(10_000, 0)).toThrow();
    expect(() => ANDROID_COMMANDS.launch('com.x; reboot')).toThrow();
    expect(() => ANDROID_COMMANDS.launch('com.x $(id)')).toThrow();
    expect(ANDROID_COMMANDS.launch(APP)).toBe(
      `monkey -p ${APP} -c android.intent.category.LAUNCHER 1`,
    );
  });

  it('finds buttons by id, description or text and reads labels at a point', () => {
    const nodes = parseUiDump(
      uiDump([OPEN_BTN, LIVE_BTN, { text: 'A & B', bounds: '[0,200][50,250]' }]),
    );
    expect(findButton(nodes, 'btn_open')?.bounds).toEqual({ l: 100, t: 1000, r: 300, b: 1100 });
    expect(findButton(nodes, 'open door')).not.toBeNull();
    expect(findButton(nodes, `${APP}:id/btn_open`)).not.toBeNull();
    expect(findButton(nodes, 'live')).not.toBeNull();
    expect(findButton(nodes, 'A & B')).not.toBeNull();
    expect(findButton(nodes, 'open')).toBeNull();
    expect(labelAt(nodes, 150, 1050)).toBe(`${APP}:id/btn_open`);
    expect(labelAt(nodes, 700, 700)).toBeNull();
  });

  it('reads slide steps and drags knobs to the screen edge, tracks to their end', () => {
    expect(parseStep('btn_open')).toEqual({ label: 'btn_open', slide: null });
    expect(parseStep('slide:knob')).toEqual({ label: 'knob', slide: 'right' });
    expect(parseStep('slide-up: knob')).toEqual({ label: 'knob', slide: 'up' });
    const knob = {
      text: '',
      desc: '',
      id: 'k',
      enabled: true,
      bounds: { l: 0, t: 1000, r: 100, b: 1100 },
    };
    const screen = { w: 720, h: 1280 };
    expect(slidePath(knob, 'right', screen)).toEqual({ x1: 50, y1: 1050, x2: 670, y2: 1050 });
    expect(slidePath(knob, 'up', screen)).toEqual({ x1: 50, y1: 1050, x2: 50, y2: 50 });
    const track = { ...knob, bounds: { l: 100, t: 1000, r: 620, b: 1100 } };
    expect(slidePath(track, 'left', screen)).toEqual({ x1: 570, y1: 1050, x2: 150, y2: 1050 });
  });

  it('counts only active notifications of the app, never the archive', () => {
    const dump = notificationDump([
      { pkg: APP, id: 1, time: 1000 },
      { pkg: 'com.other', id: 2, time: 2000 },
    ]);
    expect([...notificationIds(dump, APP)]).toEqual([`0|${APP}|1|null|10123@1000`]);
  });
});

describe('door android: settings', () => {
  it('needs step-up, refuses two openers and bad packages or hosts', async () => {
    const { d, a } = await setup();
    expireStepUp(d);
    const changed = settings(a.port, { buttons: ['other'] });
    expect((await d.req('PUT', '/api/door/settings', changed)).statusCode).toBe(403);
    await stepUp(d.t, d.secret, d.cookie);
    for (const bad of [
      { ...settings(a.port), openerEntity: 'lock.front_door' },
      settings(a.port, { appPackage: 'com.x; reboot' }),
      settings(a.port, { host: '127.0.0.1;id' }),
      settings(a.port, { host: 'http://evil' }),
      settings(a.port, { host: '8.8.8.8' }),
      settings(a.port, { host: 'adb.example.com' }),
      settings(a.port, { host: '192.168.1.300' }),
      settings(a.port, { buttons: [] }),
      settings(a.port, { buttons: ['a\nb'] }),
    ]) {
      expect((await d.req('PUT', '/api/door/settings', bad)).statusCode).toBe(400);
    }
    const state = (await d.req('GET', '/api/door')).json<{ opener: { kind: string } }>();
    expect(state.opener.kind).toBe('android');
  });
});

describe('door android: open', () => {
  it('opens only with step-up and taps the center of the found button', async () => {
    const { d, a } = await setup();
    expireStepUp(d);
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(403);
    expect(taps(a)).toEqual([]);
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('POST', '/api/door/open', { confirm: true });
    expect(res.statusCode).toBe(200);
    expect(taps(a)).toEqual(['input tap 200 1050']);
    expect(audit(d, 'door.open')).toHaveLength(1);
    // One open per 10 s, like every opener.
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(429);
    expect(taps(a)).toHaveLength(1);
    expect(allAllowed(a.commands)).toBe(true);
  });

  it('starts the app when the button is not on screen, then taps the steps in order', async () => {
    const { d, a } = await setup({
      screen: uiDump([]),
      extra: { buttons: ['btn_open', 'Live'] },
    });
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(200);
    expect(a.commands.some((c) => c.startsWith('monkey -p'))).toBe(true);
    expect(taps(a)).toEqual(['input tap 200 1050', 'input tap 100 50']);
    expect(allAllowed(a.commands)).toBe(true);
  });

  it('slides a "slide to open" control from its start to its end', async () => {
    const { d, a } = await setup({
      screen: uiDump([{ id: `${APP}:id/slider`, bounds: '[100,1000][620,1100]' }]),
      extra: { buttons: ['slide:slider'] },
    });
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('POST', '/api/door/open', { confirm: true })).statusCode).toBe(200);
    // Track 520x100: from 50 px in on the left to 50 px before the right end, slowly.
    expect(a.commands.filter((c) => c.startsWith('input swipe'))).toEqual([
      'input swipe 150 1050 570 1050 800',
    ]);
    expect(taps(a)).toEqual([]);
    expect(allAllowed(a.commands)).toBe(true);
  });

  it('a missing button taps nothing and is in the history', async () => {
    const { d, a } = await setup({ screen: uiDump([{ text: 'Login', bounds: '[0,0][10,10]' }]) });
    a.handler = ((orig) => (cmd: string) => (cmd.startsWith('monkey') ? '' : orig(cmd)))(a.handler);
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('POST', '/api/door/open', { confirm: true });
    expect(res.statusCode).toBe(502);
    expect(res.json<{ error: string }>().error).toBe('android_error');
    expect(taps(a)).toEqual([]);
    expect(audit(d, 'door.open_failed')).toHaveLength(1);
  });

  it('a device that asks for an ADB key is refused, nothing runs', async () => {
    const { d, a } = await setup();
    a.requireAuth = true;
    await stepUp(d.t, d.secret, d.cookie);
    const res = await d.req('POST', '/api/door/open', { confirm: true });
    expect(res.statusCode).toBe(502);
    expect(res.json<{ message: string }>().message).toMatch(/ADB-Freigabe/);
    expect(taps(a)).toEqual([]);
  });
});

describe('door android: setup screen', () => {
  it('screen, input, launch, check, pick and APK all need step-up', async () => {
    const { d, a } = await setup();
    expireStepUp(d);
    const calls: [string, string, unknown][] = [
      ['GET', '/api/door/android/screen', undefined],
      ['POST', '/api/door/android/input', { kind: 'tap', x: 1, y: 1 }],
      ['POST', '/api/door/android/launch', { confirm: true }],
      ['POST', '/api/door/android/check', { confirm: true }],
      ['POST', '/api/door/android/pick', { x: 1, y: 1 }],
    ];
    for (const [m, url, body] of calls) {
      const res = await d.req(m as 'GET' | 'POST', url, body);
      expect(res.statusCode, url).toBe(403);
    }
    const apk = await d.t.app.inject({
      method: 'POST',
      url: '/api/door/android/apk',
      headers: { ...authHeadersOf(d), 'content-type': 'application/octet-stream' },
      payload: Buffer.from('PK\x03\x04xxxx'),
    });
    expect(apk.statusCode).toBe(403);
    expect(a.commands).toEqual([]);
    // The status (no screen) needs only the session.
    const st = await d.req('GET', '/api/door/android');
    expect(st.json()).toMatchObject({ configured: true, connected: true, appInstalled: true });
  });

  it('with step-up: screenshot, tap, keys, text (quoted), pick never taps', async () => {
    const { d, a } = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    const scr = await d.req('GET', '/api/door/android/screen');
    expect(scr.json()).toMatchObject({ width: 720, height: 1280 });
    for (const body of [
      { kind: 'tap', x: 10, y: 20 },
      { kind: 'swipe', x1: 1, y1: 2, x2: 3, y2: 4 },
      { kind: 'key', key: 'back' },
      { kind: 'text', text: "pa'ss word;$(id)" },
    ]) {
      expect((await d.req('POST', '/api/door/android/input', body)).statusCode).toBe(200);
    }
    for (const bad of [
      { kind: 'text', text: 'ümlaut' },
      { kind: 'text', text: 'a\nreboot' },
      { kind: 'tap', x: -1, y: 0 },
      { kind: 'key', key: 'power' },
      { kind: 'shell', cmd: 'reboot' },
    ]) {
      expect((await d.req('POST', '/api/door/android/input', bad)).statusCode).toBe(400);
    }
    expect(a.commands).toContain(`input text 'pa'\\''ss%sword;$(id)'`);
    const n = taps(a).length;
    const pick = await d.req('POST', '/api/door/android/pick', { x: 150, y: 1050 });
    expect(pick.json()).toEqual({ button: `${APP}:id/btn_open` });
    expect((await d.req('POST', '/api/door/android/check', { confirm: true })).json()).toEqual({
      found: true,
    });
    expect(taps(a)).toHaveLength(n);
    expect(audit(d, 'door.android_input').map((r) => r['kind'])).toEqual([
      'tap',
      'swipe',
      'key',
      'text',
    ]);
    expect(allAllowed(a.commands)).toBe(true);
    // The typed text never reaches the audit log.
    const rows = d.t.db.sqlite.prepare('SELECT details_json AS d FROM audit_log').all() as {
      d: string | null;
    }[];
    expect(rows.some((r) => (r.d ?? '').includes('pa'))).toBe(false);
  });

  it('installs only an APK (zip), pushes it and reports the new package', async () => {
    const { d, a } = await setup();
    let installed = false;
    const orig = a.handler;
    a.handler = (cmd) => {
      if (cmd === 'pm list packages -3') {
        return installed ? `package:com.foo\npackage:${APP}\n` : 'package:com.foo\n';
      }
      if (cmd.startsWith('pm install')) {
        installed = true;
        return 'Performing Streamed Install\nSuccess\n';
      }
      return orig(cmd);
    };
    await stepUp(d.t, d.secret, d.cookie);
    const up = (payload: Buffer) =>
      d.t.app.inject({
        method: 'POST',
        url: '/api/door/android/apk',
        headers: { ...authHeadersOf(d), 'content-type': 'application/octet-stream' },
        payload,
      });
    expect((await up(Buffer.from('MZ not an apk'))).statusCode).toBe(400);
    const apk = buildZip([
      { name: 'AndroidManifest.xml', data: 'manifest' },
      { name: 'classes.dex', data: Buffer.alloc(200_000, 1) },
    ]);
    const res = await up(apk);
    expect(res.statusCode, res.body).toBe(200);
    // The configured package is installed (pm path answers): nothing is adopted.
    expect(res.json()).toEqual({ ok: true, package: APP, adopted: false });
    expect(a.pushes).toEqual([{ path: '/data/local/tmp/nb-door.apk', size: apk.length }]);
    expect(audit(d, 'door.android_install')).toHaveLength(1);
    expect(allAllowed(a.commands)).toBe(true);
  });

  it('adopts a new package when the configured app is not installed; launch reports a missing app', async () => {
    const { d, a } = await setup({ extra: { appPackage: 'com.wrong.name' } });
    let installed = false;
    const orig = a.handler;
    a.handler = (cmd) => {
      if (cmd === 'pm list packages -3') return installed ? `package:${APP}\n` : '';
      if (cmd.startsWith('pm install')) {
        installed = true;
        return 'Success\n';
      }
      if (cmd === 'pm path com.wrong.name') return '';
      if (cmd.startsWith('monkey -p com.wrong.name'))
        return '** No activities found to run, monkey aborted.';
      return orig(cmd);
    };
    await stepUp(d.t, d.secret, d.cookie);
    const launch = await d.req('POST', '/api/door/android/launch', { confirm: true });
    // No other app installed yet: nothing to adopt, a clear error.
    expect(launch.statusCode).toBe(502);
    expect(launch.json<{ message: string }>().message).toMatch(/App-Paket/);
    const res = await d.t.app.inject({
      method: 'POST',
      url: '/api/door/android/apk',
      headers: { ...authHeadersOf(d), 'content-type': 'application/octet-stream' },
      payload: buildZip([{ name: 'AndroidManifest.xml', data: 'm' }]),
    });
    expect(res.json()).toEqual({ ok: true, package: APP, adopted: true });
    const saved = (await d.req('GET', '/api/door/settings')).json<DoorSettings>();
    expect(saved.openerAndroid?.appPackage).toBe(APP);
  });

  it('launch takes the only installed app when the configured package is missing', async () => {
    const { d, a } = await setup({ extra: { appPackage: 'com.wrong.name' } });
    const orig = a.handler;
    a.handler = (cmd) => {
      if (cmd === 'pm list packages -3') return `package:${APP}\n`;
      if (cmd === 'pm path com.wrong.name') return '';
      return orig(cmd);
    };
    await stepUp(d.t, d.secret, d.cookie);
    expect((await d.req('POST', '/api/door/android/launch', { confirm: true })).statusCode).toBe(
      200,
    );
    expect(a.commands).toContain(`monkey -p ${APP} -c android.intent.category.LAUNCHER 1`);
    const saved = (await d.req('GET', '/api/door/settings')).json<DoorSettings>();
    expect(saved.openerAndroid?.appPackage).toBe(APP);
    expect(allAllowed(a.commands)).toBe(true);
  });

  it('installs an XAPK: splits together, OBB to its folder, nothing else', async () => {
    const { d, a } = await setup();
    const orig = a.handler;
    a.handler = (cmd) =>
      cmd.startsWith('pm install') ? 'Success\n' : cmd === 'pm list packages -3' ? '' : orig(cmd);
    await stepUp(d.t, d.secret, d.cookie);
    const apk = (tag: string) => buildZip([{ name: 'AndroidManifest.xml', data: tag }]);
    const xapk = buildZip([
      { name: 'manifest.json', data: '{"package_name":"x"}' },
      { name: 'icon.png', data: 'png' },
      { name: 'config.arm64_v8a.apk', data: apk('arm'), method: 0 },
      { name: 'base.apk', data: apk('base'), method: 0 },
      { name: `Android/obb/${APP}/main.1.${APP}.obb`, data: 'obbdata' },
      { name: 'Android/obb/evil/../../x.obb', data: 'x' },
    ]);
    const res = await d.t.app.inject({
      method: 'POST',
      url: '/api/door/android/apk',
      headers: { ...authHeadersOf(d), 'content-type': 'application/octet-stream' },
      payload: xapk,
    });
    // `..` in any entry name refuses the whole archive (zip slip).
    expect(res.statusCode).toBe(400);
    expect(a.pushes).toEqual([]);
    const ok = buildZip([
      { name: 'manifest.json', data: '{}' },
      { name: 'config.arm64_v8a.apk', data: apk('arm'), method: 0 },
      { name: 'base.apk', data: apk('base'), method: 0 },
      { name: `Android/obb/${APP}/main.1.${APP}.obb`, data: 'obbdata' },
      { name: 'other/thing.apk', data: apk('nested') },
    ]);
    const res2 = await d.t.app.inject({
      method: 'POST',
      url: '/api/door/android/apk',
      headers: { ...authHeadersOf(d), 'content-type': 'application/octet-stream' },
      payload: ok,
    });
    expect(res2.statusCode, res2.body).toBe(200);
    expect(a.pushes.map((p) => p.path)).toEqual([
      '/data/local/tmp/nb-split-0.apk',
      '/data/local/tmp/nb-split-1.apk',
      `/sdcard/Android/obb/${APP}/main.1.${APP}.obb`,
    ]);
    expect(a.commands.filter((c) => c.startsWith('pm install'))).toEqual([
      'pm install -r -g /data/local/tmp/nb-split-0.apk /data/local/tmp/nb-split-1.apk; rm -f /data/local/tmp/nb-split-0.apk /data/local/tmp/nb-split-1.apk',
    ]);
    expect(allAllowed(a.commands)).toBe(true);
  });

  it('refuses bundles without APK, with a fake APK, symlinks or too many files', async () => {
    const { d, a } = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    const up = (payload: Buffer) =>
      d.t.app.inject({
        method: 'POST',
        url: '/api/door/android/apk',
        headers: { ...authHeadersOf(d), 'content-type': 'application/octet-stream' },
        payload,
      });
    const apk = buildZip([{ name: 'AndroidManifest.xml', data: 'm' }]);
    for (const bad of [
      buildZip([{ name: 'manifest.json', data: '{}' }]),
      buildZip([{ name: 'base.apk', data: 'not a zip' }]),
      buildZip([{ name: 'base.apk', data: apk, unixMode: 0o120777 }]),
      buildZip([{ name: '/abs.apk', data: apk }]),
      buildZip(Array.from({ length: 21 }, (_, i) => ({ name: `s${i}.apk`, data: apk }))),
    ]) {
      expect((await up(bad)).statusCode).toBe(400);
    }
    expect(a.pushes).toEqual([]);
    expect(a.commands.filter((c) => c.startsWith('pm install'))).toEqual([]);
  });

  it('module door off: no Android route answers', async () => {
    const { d, a } = await setup();
    await stepUp(d.t, d.secret, d.cookie);
    d.t.app.hzCore.modules.set({ door: false });
    expect(d.t.app.hzCore.modules.enabled('door')).toBe(false);
    expect((await d.req('GET', '/api/door/android/screen')).statusCode).toBe(404);
    expect((await d.req('GET', '/api/door/android')).statusCode).toBe(404);
    expect(a.commands).toEqual([]);
  });
});

describe('door android: ring by notification', () => {
  it('a new app notification is a ring (the first read only remembers)', async () => {
    const { d, a } = await setup();
    let records = [{ pkg: APP, id: 1, time: 1000 }];
    const orig = a.handler;
    a.handler = (cmd) => (cmd.startsWith('dumpsys') ? notificationDump(records) : orig(cmd));
    const door = d.t.app.hzCore.door.service;
    await door.androidTick();
    expect(door.state().ring).toBeNull();
    records = [...records, { pkg: 'com.other', id: 5, time: 3000 }];
    await door.androidTick();
    expect(door.state().ring).toBeNull();
    records = [...records, { pkg: APP, id: 2, time: 4000 }];
    await door.androidTick();
    expect(door.state().ring).not.toBeNull();
    await door.idle();
    await d.t.app.hzCore.push.idle();
    expect(audit(d, 'door.ring').map((r) => r.actor)).toEqual(['android']);
    expect(d.push.hits.length).toBeGreaterThan(0);
    // Notifications never open anything.
    expect(taps(a)).toEqual([]);
  });
});

function authHeadersOf(d: DoorSetup): Record<string, string> {
  return authHeaders(d.cookie);
}

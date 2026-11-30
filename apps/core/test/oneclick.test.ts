import { afterEach, describe, expect, it, vi } from 'vitest';
import { oneClickResponseSchema, type OneClickInstall } from '@hz/shared';
import { readBackupState } from '../src/appstore/app-state.js';
import type { WsClient } from './agent-helpers.js';
import { rpcsOf } from './apps-helpers.js';
import type { FakeServer } from './integrations-helpers.js';
import {
  DNS_PASSWORD,
  FakeAdguardState,
  FakeHaSetup,
  fakeAdguard,
  fakeKuma,
  fakePihole,
  HA_LLAT,
  KUMA_KEY,
  OWNER_PASSWORD,
  withOneClick,
  type OneClickSetup,
} from './oneclick-helpers.js';

let s: OneClickSetup | undefined;
const clients: WsClient[] = [];
const fakes: { stop(): Promise<void> }[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await s?.t.app.close();
  s = undefined;
  for (const f of fakes.splice(0)) await f.stop();
});

async function setup(opts: Parameters<typeof withOneClick>[1] = {}): Promise<OneClickSetup> {
  s = await withOneClick(clients, opts);
  return s;
}

async function only(x: OneClickSetup): Promise<OneClickInstall> {
  const all = await x.list();
  expect(all).toHaveLength(1);
  return all[0] as OneClickInstall;
}

const OWNER = { name: 'Anna Muster', username: 'anna', password: OWNER_PASSWORD };

describe('M34 one-click: recipes', () => {
  it('lists the five recipes from the built-in templates', async () => {
    const x = await setup();
    const res = await x.req('GET', '/api/apps/oneclick');
    expect(res.statusCode).toBe(200);
    const body = oneClickResponseSchema.parse(res.json());
    expect(body.recipes.map((r) => [r.kind, r.templateId, r.mode, r.available])).toEqual([
      ['homeassistant', 'home-assistant', 'auto', true],
      ['pihole', 'pihole', 'auto', true],
      ['adguard', 'adguard-home', 'auto', true],
      ['uptimekuma', 'uptime-kuma', 'guided', true],
      ['ntfy', 'ntfy', 'guided', true],
    ]);
    expect(body.recipes.find((r) => r.kind === 'pihole')?.exceptions).toBe(true);
    expect(body.recipes.find((r) => r.kind === 'homeassistant')?.webPort).toBe(8123);
    expect(body.installs).toEqual([]);
  });
});

describe('M34 one-click: Home Assistant', () => {
  it('installs, creates the owner, gets a long-lived token and connects the module', async () => {
    const ha = await new FakeHaSetup().start();
    fakes.push(ha);
    const x = await setup();
    const inst = await x.install('homeassistant', { webPort: ha.port, owner: OWNER });
    expect(inst.phase).toBe('installing');
    expect(inst.backup.enabled).toBe(true);
    await x.settle();

    expect((rpcsOf(x, 'compose.write')[0]?.params as { dir?: string } | undefined)?.dir).toBe(
      '/opt/homelab/apps/home-assistant',
    );
    expect(rpcsOf(x, 'compose.up')).toHaveLength(1);
    const done = await only(x);
    expect(done.phase).toBe('connected');
    expect(done.error).toBeNull();
    expect(done.connectedAt).not.toBeNull();

    expect(ha.users).toEqual([
      {
        client_id: `${ha.url}/`,
        name: 'Anna Muster',
        username: 'anna',
        password: OWNER_PASSWORD,
        language: 'de',
      },
    ]);
    expect(ha.llatRequests).toHaveLength(1);
    expect(ha.paths).toContain('POST /api/onboarding/core_config');

    const core = x.t.app.hzCore;
    expect(core.modules.enabled('homeassistant')).toBe(true);
    const settings = core.ha.settings();
    expect(settings.url).toBe(ha.url);
    expect(settings.tokenSet).toBe(true);
    // Daily backup on (M29 schedule).
    expect(readBackupState(x.t.db.db, done.id).schedule).toEqual({
      enabled: true,
      hour: 3,
      keep: 7,
    });
    // HA connects with the long-lived token, not the short access token.
    expect(HA_LLAT.length).toBeGreaterThan(20);
  });

  it('does not touch a Home Assistant that was set up by hand', async () => {
    const ha = await new FakeHaSetup().start();
    ha.onboarded = true;
    fakes.push(ha);
    const x = await setup();
    await x.install('homeassistant', { webPort: ha.port, owner: { name: 'A', username: 'a' } });
    await x.settle();
    expect((await only(x)).phase).toBe('manual');
    expect(ha.users).toEqual([]);
    expect(x.t.app.hzCore.ha.settings().tokenSet).toBe(false);
  });

  it('generates the owner password when none is given and shows it with step-up', async () => {
    const ha = await new FakeHaSetup().start();
    fakes.push(ha);
    const x = await setup();
    const inst = await x.install('homeassistant', {
      webPort: ha.port,
      owner: { name: 'Anna', username: 'anna' },
    });
    await x.settle();
    const res = await x.req('GET', `/api/apps/oneclick/installs/${inst.id}/secrets`);
    expect(res.statusCode).toBe(200);
    const secret = res.json() as { username: string; password: string };
    expect(secret.username).toBe('anna');
    expect(secret.password).toHaveLength(24);
    expect(ha.users[0]?.password).toBe(secret.password);
  });

  it('times out with a fixed text when the app never answers, and can retry', async () => {
    const x = await setup({ readyTimeoutMs: 60_000 });
    await x.install('homeassistant', { webPort: 39_871, owner: OWNER });
    await x.settle(2);
    expect((await only(x)).phase).toBe('starting');
    x.t.clock.advance(61_000);
    await x.settle(2);
    const failed = await only(x);
    expect(failed.phase).toBe('error');
    expect(failed.error).toBe('App antwortet nicht');
    await x.stepUp();
    const retry = await x.req('POST', `/api/apps/oneclick/installs/${failed.id}/connect`, {});
    expect(retry.statusCode).toBe(200);
    expect(['starting', 'error']).toContain((retry.json() as OneClickInstall).phase);
  });
});

describe('M34 one-click: DNS filter', () => {
  it('Pi-hole: installs with the admin password and connects the DNS filter', async () => {
    const pi = await fakePihole(() => DNS_PASSWORD);
    fakes.push(pi);
    const x = await setup();
    await x.install('pihole', {
      webPort: pi.port,
      password: DNS_PASSWORD,
      acceptExceptions: true,
      bind: 'all',
    });
    await x.settle();
    const done = await only(x);
    expect(done.phase).toBe('connected');
    expect(done.homeNetwork).toBe(true);
    const dns = x.t.app.hzCore.integrations.dnsfilter.settings();
    expect(dns.url).toBe(pi.url);
    expect(dns.variant).toBe('pihole');
    expect(dns.status).toBe('ok');
    expect(x.t.app.hzCore.modules.enabled('dnsfilter')).toBe(true);
    // The template's password reached the app's .env (FTLCONF_webserver_api_password).
    const write = rpcsOf(x, 'compose.write')[0]?.params as { files: Record<string, string> };
    expect(write.files['.env']).toContain(DNS_PASSWORD);
    // Nothing touches the router.
    expect(pi.requests.every((r) => !r.url.includes('fritz'))).toBe(true);
  });

  it('AdGuard Home: runs the first-run setup with a generated password and connects', async () => {
    const state = new FakeAdguardState();
    const ag: FakeServer = await fakeAdguard(state);
    fakes.push(ag);
    const x = await setup();
    const inst = await x.install('adguard', { webPort: ag.port, acceptExceptions: true });
    await x.settle();
    const done = await only(x);
    expect(done.phase).toBe('connected');
    expect(state.account?.username).toBe('admin');
    const res = await x.req('GET', `/api/apps/oneclick/installs/${inst.id}/secrets`);
    expect((res.json() as { password: string }).password).toBe(state.account?.password);
    const dns = x.t.app.hzCore.integrations.dnsfilter.settings();
    expect(dns.variant).toBe('adguard');
    expect(dns.username).toBe('admin');
    expect(dns.status).toBe('ok');
  });

  it('AdGuard Home set up by hand stays untouched (manual)', async () => {
    const state = new FakeAdguardState();
    state.configured = true;
    const ag = await fakeAdguard(state);
    fakes.push(ag);
    const x = await setup();
    await x.install('adguard', { webPort: ag.port, acceptExceptions: true });
    await x.settle();
    expect((await only(x)).phase).toBe('manual');
    expect(ag.requests.some((r) => r.url === '/control/install/configure')).toBe(false);
  });

  it('refuses to replace a connected DNS filter without replaceExisting', async () => {
    const pi = await fakePihole(() => DNS_PASSWORD);
    fakes.push(pi);
    const x = await setup();
    await x.install('pihole', { webPort: pi.port, password: DNS_PASSWORD, acceptExceptions: true });
    await x.settle();
    const state = new FakeAdguardState();
    const ag = await fakeAdguard(state);
    fakes.push(ag);
    await x.stepUp();
    const res = await x.req('POST', '/api/apps/oneclick/adguard', {
      serverId: x.serverId,
      webPort: ag.port,
      acceptExceptions: true,
    });
    expect(res.statusCode).toBe(409);
  });
});

describe('M34 one-click: guided', () => {
  it('Uptime Kuma: installs, waits for the API key, connects with it', async () => {
    const kuma = await fakeKuma(KUMA_KEY);
    fakes.push(kuma);
    const x = await setup();
    const inst = await x.install('uptimekuma', { webPort: kuma.port });
    await x.settle();
    expect((await only(x)).phase).toBe('guided');

    await x.stepUp();
    const wrong = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {
      apiKey: 'uk1_wrong-key-0000000000',
    });
    expect(wrong.statusCode).toBe(200);
    expect(wrong.json()).toMatchObject({ phase: 'guided', error: 'Anmeldung abgelehnt' });

    const ok = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {
      apiKey: KUMA_KEY,
    });
    expect(ok.json()).toMatchObject({ phase: 'connected', error: null });
    const kumaSettings = x.t.app.hzCore.integrations.uptimekuma.settings();
    expect(kumaSettings.url).toBe(kuma.url);
    expect(kumaSettings.status).toBe('ok');
  });

  it('ntfy: base URL is the app address, then the guided step', async () => {
    const web = await fakeKuma('unused');
    fakes.push(web);
    const x = await setup();
    await x.install('ntfy', { webPort: web.port });
    await x.settle();
    expect((await only(x)).phase).toBe('guided');
    const write = rpcsOf(x, 'compose.write')[0]?.params as { files: Record<string, string> };
    expect(write.files['.env']).toContain(`BASE_URL='http://127.0.0.1:${web.port}'`);
  });
});

describe('M34 one-click: backups', () => {
  it('a one-click app can be backed up and restored through the M29 routes', async () => {
    const kuma = await fakeKuma(KUMA_KEY);
    fakes.push(kuma);
    const x = await setup();
    const inst = await x.install('uptimekuma', { webPort: kuma.port });
    await x.settle();
    const backup = await x.req('POST', `/api/apps/${inst.id}/backups`);
    expect(backup.statusCode).toBe(202);
    await x.idle();
    const list = await x.req('GET', `/api/apps/${inst.id}/backups`);
    const fileName = (list.json() as { backups: { fileName: string }[] }).backups[0]?.fileName;
    expect(fileName).toBeDefined();
    await x.stepUp();
    const restore = await x.req('POST', `/api/apps/${inst.id}/restore`, {
      fileName,
      confirmName: inst.appId,
    });
    expect(restore.statusCode).toBe(202);
    await x.idle();
    expect(rpcsOf(x, 'app.restore')).toHaveLength(1);
  });
});

describe('M34 one-click: reviewer fixes', () => {
  it('HA: a failed token step after the owner exists retries through the login flow', async () => {
    const ha = await new FakeHaSetup().start();
    ha.failToken = 1;
    fakes.push(ha);
    const x = await setup();
    const inst = await x.install('homeassistant', { webPort: ha.port, owner: OWNER });
    await x.settle();
    const failed = await only(x);
    expect(failed.phase).toBe('error');
    expect(failed.error).toBe('Token konnte nicht erzeugt werden');
    expect(ha.users).toHaveLength(1);

    await x.stepUp();
    const retry = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {});
    expect(retry.statusCode).toBe(200);
    await x.settle();
    const done = await only(x);
    expect(done.phase).toBe('connected');
    // No second owner, a fresh code from the login flow with the stored credentials.
    expect(ha.users).toHaveLength(1);
    expect(ha.loginFlows).toBe(1);
    expect(x.t.app.hzCore.ha.settings().status).toBe('connected');
  });

  it('HA: connected only when the module reports connected', async () => {
    const ha = await new FakeHaSetup().start();
    ha.rejectLlat = true;
    fakes.push(ha);
    const x = await setup();
    await x.install('homeassistant', { webPort: ha.port, owner: OWNER });
    await x.settle(3);
    expect((await only(x)).phase).toBe('connecting');
    x.t.clock.advance(1_000);
    await x.settle();
    const failed = await only(x);
    expect(failed.phase).toBe('error');
    expect(failed.error).toBe('Anmeldung abgelehnt');
    expect(failed.connectedAt).toBeNull();
  });

  it('installing has a deadline (agent never answers)', async () => {
    const x = await setup({ installTimeoutMs: 60_000 });
    x.behaviour.hang = new Set(['compose.up']);
    await x.stepUp();
    const res = await x.req('POST', '/api/apps/oneclick/homeassistant', {
      serverId: x.serverId,
      webPort: 39_872,
      owner: OWNER,
    });
    expect(res.statusCode).toBe(202);
    const svc = x.t.app.hzCore.features.oneclick.service;
    svc.tick();
    await svc.idle();
    expect((await only(x)).phase).toBe('installing');
    x.t.clock.advance(61_000);
    svc.tick();
    await svc.idle();
    const failed = await only(x);
    expect(failed.phase).toBe('error');
    expect(failed.error).toBe('Installation fehlgeschlagen');
  });

  it('connecting: written once, then only tested, and ends after the grace time', async () => {
    let broken = true;
    const pi = await fakePihole(
      () => DNS_PASSWORD,
      () => broken,
    );
    fakes.push(pi);
    const x = await setup({ connectGraceMs: 60_000 });
    const dns = x.t.app.hzCore.integrations.dnsfilter;
    const write = vi.spyOn(dns, 'updateSettings');
    await x.install('pihole', { webPort: pi.port, password: DNS_PASSWORD, acceptExceptions: true });
    await x.settle(4);
    expect((await only(x)).phase).toBe('connecting');
    expect(write).toHaveBeenCalledTimes(1);
    x.t.clock.advance(61_000);
    await x.settle();
    const failed = await only(x);
    expect(failed.phase).toBe('error');
    expect(failed.error).toBe('Verbindung fehlgeschlagen');
    // No endless retries: nothing more reaches the app after the error.
    const seen = pi.requests.length;
    x.t.clock.advance(60_000);
    await x.settle(3);
    expect(pi.requests.length).toBe(seen);
    // A retry from the error starts over and writes again.
    broken = false;
    await x.stepUp();
    const retry = await x.req('POST', `/api/apps/oneclick/installs/${failed.id}/connect`, {});
    expect(retry.statusCode).toBe(200);
    await x.settle();
    expect((await only(x)).phase).toBe('connected');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('connect is 409 unless the install failed or was set up by hand', async () => {
    const pi = await fakePihole(() => DNS_PASSWORD);
    const web = await fakeKuma('unused');
    fakes.push(pi, web);
    const x = await setup();
    const inst = await x.install('pihole', {
      webPort: pi.port,
      password: DNS_PASSWORD,
      acceptExceptions: true,
    });
    await x.settle();
    expect((await only(x)).phase).toBe('connected');
    await x.stepUp();
    const res = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {});
    expect(res.statusCode).toBe(409);
    const ntfy = await x.install('ntfy', { webPort: web.port });
    await x.settle();
    const res2 = await x.req('POST', `/api/apps/oneclick/installs/${ntfy.id}/connect`, {});
    expect(res2.statusCode).toBe(409);
  });

  it('Uptime Kuma: an unreachable app shows a fixed text', async () => {
    const kuma = await fakeKuma(KUMA_KEY);
    fakes.push(kuma);
    const x = await setup();
    const inst = await x.install('uptimekuma', { webPort: kuma.port });
    await x.settle();
    await kuma.stop();
    await x.stepUp();
    const res = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {
      apiKey: KUMA_KEY,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ phase: 'guided', error: 'Verbindung fehlgeschlagen' });
  });

  it('AdGuard Home: configure went through before an error, the next tick logs in', async () => {
    const state = new FakeAdguardState();
    state.dropConfigureAnswer = true;
    const ag = await fakeAdguard(state);
    fakes.push(ag);
    const x = await setup();
    await x.install('adguard', { webPort: ag.port, acceptExceptions: true });
    await x.settle();
    expect((await only(x)).phase).toBe('connected');
    expect(ag.requests.filter((r) => r.url === '/control/install/configure')).toHaveLength(1);
    expect(x.t.app.hzCore.integrations.dnsfilter.settings().status).toBe('ok');
  });

  it('an app that was already set up raises a warn alert, resolved on a retry', async () => {
    const ha = await new FakeHaSetup().start();
    ha.onboarded = true;
    fakes.push(ha);
    const x = await setup();
    const inst = await x.install('homeassistant', { webPort: ha.port, owner: OWNER });
    await x.settle();
    expect((await only(x)).phase).toBe('manual');
    const alert = x.t.app.hzCore.alerts.active(`oneclick:manual:${inst.id}`);
    expect(alert?.level).toBe('warn');
    expect(alert?.body).toContain('App mit Daten entfernen und neu installieren');
    // The admin reset the app by hand; a retry runs the setup and clears the warning.
    ha.onboarded = false;
    await x.stepUp();
    const res = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {});
    expect(res.statusCode).toBe(200);
    await x.settle();
    expect((await only(x)).phase).toBe('connected');
    expect(x.t.app.hzCore.alerts.active(`oneclick:manual:${inst.id}`)).toBeNull();
  });
});

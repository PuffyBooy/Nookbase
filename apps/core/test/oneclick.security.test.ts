import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ONECLICK_TEMPLATES,
  appTemplateMetaSchema,
  oneClickInstallRequestSchema,
} from '@hz/shared';
import { analyzeCompose } from '../src/appstore/compose-check.js';
import { exceptionsOf, REPO_APP_TEMPLATES_DIR, templateKeys } from '../src/appstore/templates.js';
import { auditLog, settings } from '../src/db/schema.js';
import { appBaseUrl, targetIpAllowed } from '../src/oneclick/connectors.js';
import type { WsClient } from './agent-helpers.js';
import { APP_FIXTURES, customTemplate, rpcsOf, SAFE_CUSTOM_COMPOSE } from './apps-helpers.js';
import { FakeServer, json } from './integrations-helpers.js';
import {
  DNS_PASSWORD,
  FakeHaSetup,
  fakeKuma,
  fakePihole,
  HA_ACCESS,
  HA_LLAT,
  HA_REFRESH,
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

const OWNER = { name: 'Anna', username: 'anna', password: OWNER_PASSWORD };
const SECRETS = [OWNER_PASSWORD, DNS_PASSWORD, HA_LLAT, HA_ACCESS, HA_REFRESH, KUMA_KEY];

function dbText(x: OneClickSetup): { settings: string; audit: string } {
  const db = x.t.db.db;
  return {
    settings: JSON.stringify(db.select().from(settings).all()),
    audit: JSON.stringify(db.select().from(auditLog).all()),
  };
}

describe('M34 security: step-up', () => {
  it('install, connect and reading passwords need step-up', async () => {
    const x = await setup();
    const install = await x.req('POST', '/api/apps/oneclick/homeassistant', {
      serverId: x.serverId,
      owner: OWNER,
    });
    expect(install.statusCode).toBe(403);
    expect(install.json()).toMatchObject({ error: 'step_up_required' });
    expect(x.rpcs.filter((r) => r.action === 'compose.write')).toHaveLength(0);

    const kuma = await fakeKuma(KUMA_KEY);
    fakes.push(kuma);
    const inst = await x.install('uptimekuma', { webPort: kuma.port });
    await x.settle();
    x.t.clock.advance(16 * 60_000);
    const connect = await x.req('POST', `/api/apps/oneclick/installs/${inst.id}/connect`, {
      apiKey: KUMA_KEY,
    });
    expect(connect.statusCode).toBe(403);
    const secrets = await x.req('GET', `/api/apps/oneclick/installs/${inst.id}/secrets`);
    expect(secrets.statusCode).toBe(403);
    expect(x.t.app.hzCore.integrations.uptimekuma.settings().secretSet).toBe(false);
  });

  it('module apps off: every one-click route is 404', async () => {
    const x = await setup({ modules: { apps: false } });
    const res = await x.req('GET', '/api/apps/oneclick');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: 'module_disabled' });
  });

  it('without a session: 401', async () => {
    const x = await setup();
    const res = await x.t.app.inject({ method: 'GET', url: '/api/apps/oneclick' });
    expect(res.statusCode).toBe(401);
  });
});

describe('M34 security: secrets', () => {
  it('passwords and tokens never reach a response, the audit log or a log line; stored encrypted', async () => {
    const ha = await new FakeHaSetup().start();
    const pi = await fakePihole(() => DNS_PASSWORD);
    fakes.push(ha, pi);
    const x = await setup({ captureLogs: true });
    const bodies: string[] = [];
    await x.stepUp();
    for (const [kind, body] of [
      ['homeassistant', { webPort: ha.port, owner: OWNER }],
      ['pihole', { webPort: pi.port, password: DNS_PASSWORD, acceptExceptions: true }],
    ] as const) {
      const res = await x.req('POST', `/api/apps/oneclick/${kind}`, {
        serverId: x.serverId,
        ...body,
      });
      expect(res.statusCode).toBe(202);
      bodies.push(res.body);
      await x.settle();
    }
    const all = await x.list();
    expect(all.map((i) => i.phase).sort()).toEqual(['connected', 'connected']);
    bodies.push((await x.req('GET', '/api/apps/oneclick')).body);
    bodies.push((await x.req('GET', '/api/apps')).body);
    bodies.push((await x.req('GET', '/api/ha/settings')).body);
    bodies.push((await x.req('GET', '/api/dnsfilter/settings')).body);
    const { settings: stored, audit } = dbText(x);
    const logs = x.t.logs.join('\n');
    for (const secret of SECRETS) {
      for (const b of bodies) expect(b).not.toContain(secret);
      expect(audit).not.toContain(secret);
      expect(logs).not.toContain(secret);
      // Settings rows (one-click record, HA token, DNS secret) hold ciphertext only.
      expect(stored).not.toContain(secret);
    }
    expect(audit).toContain('oneclick.installed');
    expect(audit).toContain('oneclick.connected');
  });

  it('a generated password is stored encrypted and only the step-up route shows it (audited)', async () => {
    const x = await setup();
    const inst = await x.install('adguard', { webPort: 39_872, acceptExceptions: true });
    const res = await x.req('GET', `/api/apps/oneclick/installs/${inst.id}/secrets`);
    expect(res.statusCode).toBe(200);
    const pw = (res.json() as { password: string }).password;
    expect(pw).toHaveLength(24);
    const { settings: stored, audit } = dbText(x);
    expect(stored).not.toContain(pw);
    expect(audit).not.toContain(pw);
    expect(audit).toContain('oneclick.secrets_viewed');
    const list = await x.req('GET', '/api/apps/oneclick');
    expect(list.body).not.toContain(pw);
  });

  it('request bodies are strict and never echoed', async () => {
    const x = await setup();
    await x.stepUp();
    const res = await x.req('POST', '/api/apps/oneclick/pihole', {
      serverId: x.serverId,
      password: DNS_PASSWORD,
      url: 'http://evil.example',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body).not.toContain(DNS_PASSWORD);
    expect(res.body).not.toContain('evil.example');
    expect(
      oneClickInstallRequestSchema.safeParse({
        serverId: 'abcdefgh',
        password: 'has space 12345678',
      }).success,
    ).toBe(false);
    expect(
      oneClickInstallRequestSchema.safeParse({
        serverId: 'abcdefgh',
        password: 'dollar$sign123456',
      }).success,
    ).toBe(false);
  });
});

describe('M34 security: only built-in templates', () => {
  it('without the built-in template the recipe is unavailable and install is 404', async () => {
    const x = await setup({ templatesDir: APP_FIXTURES });
    const res = await x.req('GET', '/api/apps/oneclick');
    const recipes = (res.json() as { recipes: { kind: string; available: boolean }[] }).recipes;
    expect(recipes.find((r) => r.kind === 'homeassistant')?.available).toBe(false);
    await x.stepUp();
    const install = await x.req('POST', '/api/apps/oneclick/homeassistant', {
      serverId: x.serverId,
      owner: OWNER,
    });
    expect(install.statusCode).toBe(404);
    expect(rpcsOf(x, 'compose.write')).toHaveLength(0);
  });

  it('a custom template cannot take the id of a one-click template', async () => {
    const x = await setup();
    const res = await x.req(
      'POST',
      '/api/apps/templates',
      customTemplate(SAFE_CUSTOM_COMPOSE, { id: 'home-assistant' }),
    );
    expect(res.statusCode).toBe(409);
  });

  it('an app installed by hand is not a one-click install (connect 404)', async () => {
    const x = await setup();
    await x.stepUp();
    const res = await x.req('POST', '/api/apps', {
      templateId: 'uptime-kuma',
      serverId: x.serverId,
      appId: 'kuma-hand',
      name: 'Kuma',
    });
    expect(res.statusCode).toBe(202);
    const id = (res.json() as { id: string }).id;
    const connect = await x.req('POST', `/api/apps/oneclick/installs/${id}/connect`, {
      apiKey: KUMA_KEY,
    });
    expect(connect.statusCode).toBe(404);
    const bad = await x.req('POST', '/api/apps/oneclick/vaultwarden', { serverId: x.serverId });
    expect(bad.statusCode).toBe(400);
  });
});

describe('M34 security: connect target (M14 SSRF rules)', () => {
  it('outside demo mode only a Tailscale IP is a target: loopback and LAN are refused', async () => {
    for (const ip of ['127.0.0.1', '192.168.1.10', '10.0.0.5']) {
      const x = await setup({ demo: false, tailscaleIp: ip });
      await x.stepUp();
      const res = await x.req('POST', '/api/apps/oneclick/homeassistant', {
        serverId: x.serverId,
        owner: OWNER,
      });
      expect(res.statusCode, ip).toBe(409);
      expect(rpcsOf(x, 'compose.write'), ip).toHaveLength(0);
      for (const c of clients.splice(0)) c.ws.terminate();
      await x.t.app.close();
      s = undefined;
    }
    const ok = await setup({ demo: false, tailscaleIp: '100.64.1.2' });
    const inst = await ok.install('homeassistant', { owner: OWNER });
    expect(inst.url).toBe('http://100.64.1.2:8123');
  });

  it('the target rules: tailnet IPv4 only, loopback only with HZ_DEMO=1', () => {
    expect(targetIpAllowed('100.64.0.1', false)).toBe(true);
    expect(targetIpAllowed('100.127.255.254', false)).toBe(true);
    expect(targetIpAllowed('127.0.0.1', false)).toBe(false);
    expect(targetIpAllowed('127.0.0.1', true)).toBe(true);
    expect(targetIpAllowed('192.168.1.10', true)).toBe(false);
    expect(targetIpAllowed('100.128.0.1', false)).toBe(false);
    expect(targetIpAllowed('169.254.169.254', true)).toBe(false);
    expect(appBaseUrl('127.0.0.1', 8123)).toBeNull();
    expect(appBaseUrl('100.64.0.5', 80)).toBeNull();
    expect(appBaseUrl('100.64.0.5', 70_000)).toBeNull();
    expect(appBaseUrl('100.64.0.5', 8123.5)).toBeNull();
    expect(appBaseUrl('100.64.0.5', 8123)).toBe('http://100.64.0.5:8123');
  });

  it('a link-local Tailscale IP is refused before anything is installed', async () => {
    const x = await setup({ tailscaleIp: '169.254.169.254' });
    await x.stepUp();
    const res = await x.req('POST', '/api/apps/oneclick/homeassistant', {
      serverId: x.serverId,
      owner: OWNER,
    });
    expect(res.statusCode).toBe(409);
    expect(rpcsOf(x, 'compose.write')).toHaveLength(0);
  });

  it('a redirect from the app is never followed', async () => {
    const other = await new FakeServer().start((_q, r) => json(r, 200, []));
    const ha = await new FakeHaSetup().start();
    ha.redirectTo = `${other.url}/api/onboarding`;
    fakes.push(ha, other);
    const x = await setup();
    await x.install('homeassistant', { webPort: ha.port, owner: OWNER });
    await x.settle();
    const [inst] = await x.list();
    expect(inst?.phase).toBe('error');
    expect(inst?.error).toBe('Unerwartete Antwort');
    expect(other.requests).toHaveLength(0);
    expect(ha.users).toHaveLength(0);
  });

  it('the address comes only from the installed app (port and server), never from the request', async () => {
    const ha = await new FakeHaSetup().start();
    fakes.push(ha);
    const x = await setup();
    await x.install('homeassistant', { webPort: ha.port, owner: OWNER });
    await x.settle();
    expect(x.t.app.hzCore.ha.settings().url).toBe(`http://127.0.0.1:${ha.port}`);
  });
});

describe('M34 security: no host network', () => {
  it('the one-click templates use bridge networking and no host-network exception', () => {
    for (const id of Object.values(ONECLICK_TEMPLATES)) {
      const compose = readFileSync(join(REPO_APP_TEMPLATES_DIR, id, 'compose.yml'), 'utf8');
      expect(compose).not.toMatch(/network_mode/);
      const meta = JSON.parse(
        readFileSync(join(REPO_APP_TEMPLATES_DIR, id, 'template.json'), 'utf8'),
      ) as { exceptions: { kind: string }[] };
      expect(meta.exceptions.every((e) => e.kind === 'low_port')).toBe(true);
    }
  });

  it('the compose check still refuses host networking for the Home Assistant template', () => {
    const compose = readFileSync(
      join(REPO_APP_TEMPLATES_DIR, 'home-assistant', 'compose.yml'),
      'utf8',
    ).replace('    restart: unless-stopped', '    restart: unless-stopped\n    network_mode: host');
    const meta = appTemplateMetaSchema.parse(
      JSON.parse(
        readFileSync(join(REPO_APP_TEMPLATES_DIR, 'home-assistant', 'template.json'), 'utf8'),
      ),
    );
    const { keys, portKeys } = templateKeys(meta);
    const r = analyzeCompose(compose, {
      keys,
      portKeys,
      appId: 'home-assistant',
      exceptions: exceptionsOf({ source: 'builtin', meta }),
    });
    expect(r.problems.join(' ')).toMatch(/network_mode/);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { appsResponseSchema, installedAppSchema } from '@hz/shared';
import { REPO_APP_TEMPLATES_DIR } from '../src/appstore/templates.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { appRequest, rpcsOf, withApps, type AppsSetup } from './apps-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(): Promise<AppsSetup> {
  const s = await withApps(clients, { templatesDir: REPO_APP_TEMPLATES_DIR });
  t = s.t;
  return s;
}

async function installFirefly(s: AppsSetup): Promise<string> {
  const res = await appRequest(s, 'POST', '/api/apps', {
    templateId: 'firefly-iii',
    serverId: s.serverId,
    appId: 'firefly',
    name: 'Firefly III',
    params: { FIREFLY_URL: 'http://100.64.0.1:8380' },
  });
  expect(res.statusCode, res.body).toBe(202);
  await s.idle();
  return installedAppSchema.parse(res.json()).id;
}

describe('M43 Firefly III install', () => {
  it('installs without the Enable Banking key (pasted later) and writes it empty', async () => {
    const s = await setup();
    await installFirefly(s);
    const env = (rpcsOf(s, 'compose.write')[0]?.params as { files: Record<string, string> }).files[
      '.env'
    ];
    expect(env).toContain("ENABLE_BANKING_PRIVATE_KEY=''");
    expect(env).toContain("FIREFLY_III_ACCESS_TOKEN=''");
  });
});

describe('M43 HTTPS sharing of an app port (app.https)', () => {
  it('needs step-up, shares the importer port and shows the redirect URL', async () => {
    const s = await setup();
    const id = await installFirefly(s);
    const before = appsResponseSchema
      .parse((await appRequest(s, 'GET', '/api/apps')).json())
      .apps.find((a) => a.id === id);
    expect(before?.https).toEqual([
      expect.objectContaining({ key: 'IMPORTER_PORT', httpsPort: 8444, enabled: false, url: null }),
    ]);

    const no = await appRequest(s, 'POST', `/api/apps/${id}/https`, {
      key: 'IMPORTER_PORT',
      enable: true,
    });
    expect(no.statusCode).toBe(403);
    expect(rpcsOf(s, 'app.https')).toHaveLength(0);

    await stepUp(s.t, s.secret, s.cookie);
    const ok = await appRequest(s, 'POST', `/api/apps/${id}/https`, {
      key: 'IMPORTER_PORT',
      enable: true,
    });
    expect(ok.statusCode).toBe(200);
    expect(rpcsOf(s, 'app.https').map((r) => r.params)).toEqual([
      { appId: 'firefly', port: 8381, httpsPort: 8444, enable: true },
    ]);
    const h = installedAppSchema.parse(ok.json()).https[0];
    expect(h?.enabled).toBe(true);
    expect(h?.url).toBe('https://heimserver.tail1234.ts.net:8444');
    expect(h?.link).toEqual({
      label: 'Redirect-URL für Enable Banking',
      url: 'https://heimserver.tail1234.ts.net:8444/eb-callback',
    });

    // The shared port keeps its number until the share is off.
    const move = await appRequest(s, 'PUT', `/api/apps/${id}/params`, {
      params: { IMPORTER_PORT: 8390 },
    });
    expect(move.statusCode).toBe(409);
    expect(move.json().message).toContain('HTTPS-Freigabe');

    // Remove turns the share off first.
    const del = await appRequest(s, 'DELETE', `/api/apps/${id}`, { confirmName: 'firefly' });
    expect(del.statusCode).toBeLessThan(300);
    await s.idle();
    expect(rpcsOf(s, 'app.https').at(-1)?.params).toEqual({
      appId: 'firefly',
      port: 8381,
      httpsPort: 8444,
      enable: false,
    });
  });

  it('refuses keys without https, other ports and bodies with extra fields', async () => {
    const s = await setup();
    const id = await installFirefly(s);
    await stepUp(s.t, s.secret, s.cookie);
    for (const body of [
      { key: 'WEB_PORT', enable: true },
      { key: 'DB_PASSWORD', enable: true },
      { key: 'IMPORTER_PORT', enable: true, httpsPort: 443 },
      { key: 'IMPORTER_PORT', enable: true, target: 'http://10.0.0.1' },
      { key: 'importer_port', enable: true },
    ]) {
      const res = await appRequest(s, 'POST', `/api/apps/${id}/https`, body);
      expect(res.statusCode, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    }
    expect(rpcsOf(s, 'app.https')).toHaveLength(0);
  });

  it('removes nothing while the share cannot be switched off', async () => {
    const s = await setup();
    const id = await installFirefly(s);
    await stepUp(s.t, s.secret, s.cookie);
    const on = await appRequest(s, 'POST', `/api/apps/${id}/https`, {
      key: 'IMPORTER_PORT',
      enable: true,
    });
    expect(on.statusCode).toBe(200);
    s.behaviour.fail['app.https'] = { code: 'failed', message: 'tailscale serve off failed' };
    await appRequest(s, 'DELETE', `/api/apps/${id}`, { confirmName: 'firefly' });
    await s.idle();
    expect(rpcsOf(s, 'app.remove')).toHaveLength(0);
    const list = appsResponseSchema.parse((await appRequest(s, 'GET', '/api/apps')).json()).apps;
    const app = list.find((a) => a.id === id);
    expect(app?.status).toBe('error');
    expect(app?.lastError).toContain('HTTPS-Freigabe');
    expect(app?.https[0]?.enabled).toBe(true);
    // Once off works, the remove goes through and the state is gone.
    delete s.behaviour.fail['app.https'];
    await appRequest(s, 'DELETE', `/api/apps/${id}`, { confirmName: 'firefly' });
    await s.idle();
    expect(rpcsOf(s, 'app.remove')).toHaveLength(1);
    expect(
      s.t.db.sqlite
        .prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'apps.https.%'")
        .get(),
    ).toEqual({ n: 0 });
  });

  it('reports a foreign handler on the port in plain words', async () => {
    const s = await setup();
    const id = await installFirefly(s);
    await stepUp(s.t, s.secret, s.cookie);
    s.behaviour.fail['app.https'] = {
      code: 'busy',
      message: 'https port is used by something else',
    };
    const res = await appRequest(s, 'POST', `/api/apps/${id}/https`, {
      key: 'IMPORTER_PORT',
      enable: true,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain('8444');
  });
});

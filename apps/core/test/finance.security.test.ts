import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  errorResponseSchema,
  FINANCE_IMAGE_MAX_BYTES,
  financeOverviewSchema,
  financeSettingsSchema,
  financeTestResultSchema,
  goalViewSchema,
} from '@hz/shared';
import {
  defaultFireflyData,
  FakeServer,
  FF_TOKEN,
  fireflyHandler,
  GF_TOKEN,
  JPEG,
  json,
  PNG,
  withFinance,
  type FinanceSetup,
} from './finance-helpers.js';
import { SAME_ORIGIN, T0 } from './helpers.js';

let s: FinanceSetup | undefined;
const fakes: FakeServer[] = [];

afterEach(async () => {
  await s?.t.app.close();
  s = undefined;
  for (const f of fakes.splice(0)) await f.stop();
});

async function fake(handler: Parameters<FakeServer['start']>[0]): Promise<FakeServer> {
  const f = await new FakeServer().start(handler);
  fakes.push(f);
  return f;
}

const GOAL = 'g_aaaaaaaaaaaa';
const ROUTES: { method: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'; url: string }[] = [
  { method: 'GET', url: '/api/finance/settings' },
  { method: 'PUT', url: '/api/finance/settings' },
  { method: 'DELETE', url: '/api/finance/settings/firefly' },
  { method: 'POST', url: '/api/finance/test/firefly' },
  { method: 'GET', url: '/api/finance/overview' },
  { method: 'GET', url: '/api/finance/sources' },
  { method: 'GET', url: '/api/finance/goals' },
  { method: 'POST', url: '/api/finance/goals' },
  { method: 'PATCH', url: `/api/finance/goals/${GOAL}` },
  { method: 'DELETE', url: `/api/finance/goals/${GOAL}` },
  { method: 'POST', url: `/api/finance/goals/${GOAL}/deposit` },
  { method: 'PUT', url: `/api/finance/goals/${GOAL}/image` },
  { method: 'DELETE', url: `/api/finance/goals/${GOAL}/image` },
  { method: 'GET', url: `/api/finance/goals/${GOAL}/image` },
];

const MOTO = {
  name: 'Motorrad',
  targetCents: 100,
  source: { kind: 'portfolio' },
  preset: 'motorrad',
};

describe('finance security: access', () => {
  it('every route answers 401 without a session', async () => {
    s = await withFinance();
    for (const r of ROUTES) {
      const res = await s.t.app.inject({
        method: r.method,
        url: r.url,
        headers: SAME_ORIGIN,
        payload: {},
      });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it('every route answers 404 module_disabled when the module is off (default)', async () => {
    s = await withFinance({ modules: { finance: false } });
    for (const r of ROUTES) {
      const res = await s.req(r.method, r.url, r.method === 'GET' ? undefined : {});
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(404);
      expect(errorResponseSchema.parse(res.json()).error).toBe('module_disabled');
    }
  });

  it('switching the module on needs step-up', async () => {
    s = await withFinance({ modules: { finance: false } });
    const res = await s.req('PUT', '/api/settings/modules', { finance: true });
    expect(res.statusCode).toBe(403);
    expect(errorResponseSchema.parse(res.json()).error).toBe('step_up_required');
    await s.stepUp();
    expect((await s.req('PUT', '/api/settings/modules', { finance: true })).statusCode).toBe(200);
    expect((await s.req('GET', '/api/finance/settings')).statusCode).toBe(200);
  });

  it('a state-changing request from another origin is refused', async () => {
    s = await withFinance();
    const res = await s.t.app.inject({
      method: 'POST',
      url: '/api/finance/goals',
      headers: {
        host: 'hz.test',
        origin: 'https://evil.example',
        cookie: `hz_session=${s.cookie}`,
      },
      payload: MOTO,
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('finance security: credentials', () => {
  it('changing URL, token or CA needs step-up; DELETE needs step-up', async () => {
    s = await withFinance();
    for (const body of [
      { firefly: { url: 'http://127.0.0.1:1' } },
      { firefly: { token: FF_TOKEN } },
      { ghostfolio: { caCert: null } },
    ]) {
      const res = await s.req('PUT', '/api/finance/settings', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(403);
      expect(errorResponseSchema.parse(res.json()).error).toBe('step_up_required');
    }
    const rows = s.t.db.sqlite.prepare("SELECT key FROM settings WHERE key LIKE 'finance.%'").all();
    expect(rows).toEqual([]);
    expect((await s.req('DELETE', '/api/finance/settings/firefly')).statusCode).toBe(403);
    await s.stepUp();
    expect((await s.req('DELETE', '/api/finance/settings/firefly')).statusCode).toBe(200);
    expect((await s.req('DELETE', '/api/finance/settings/bank')).statusCode).toBe(400);
  });

  it('rejects link-local, credentials, query, bad tokens and bad CAs', async () => {
    s = await withFinance();
    await s.stepUp();
    for (const body of [
      { firefly: { url: 'http://169.254.169.254' } },
      { firefly: { url: 'http://[fe80::1]:8080' } },
      { firefly: { url: 'http://[::ffff:169.254.169.254]' } },
      { firefly: { url: 'http://user:pw@firefly.lan' } },
      { firefly: { url: 'http://firefly.lan/?token=x' } },
      { firefly: { url: 'file:///etc/passwd' } },
      { firefly: { url: 'ftp://firefly.lan' } },
      { firefly: { token: 'short' } },
      { firefly: { token: 'has spaces in it 0123456789' } },
      { ghostfolio: { caCert: 'not a pem' } },
      { bank: { url: 'http://firefly.lan' } },
      {},
    ]) {
      const res = await s.req('PUT', '/api/finance/settings', body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('the token never shows up in a response, an error, the log or the DB in plain text', async () => {
    const ff = await fake(fireflyHandler(defaultFireflyData(T0)));
    s = await withFinance({ captureLogs: true });
    const put = await s.configure({
      firefly: { url: ff.url, token: FF_TOKEN },
      ghostfolio: { url: 'http://127.0.0.1:1', token: GF_TOKEN },
    });
    expect(put.statusCode).toBe(200);
    const view = financeSettingsSchema.parse(put.json());
    expect(view.firefly).toMatchObject({ url: ff.url, tokenSet: true });
    await s.svc.idle();
    const bodies = [put.body];
    for (const url of ['/api/finance/settings', '/api/finance/overview', '/api/finance/sources']) {
      bodies.push((await s.req('GET', url)).body);
    }
    bodies.push((await s.req('POST', '/api/finance/test/ghostfolio')).body);
    // Token rejected: the error is a fixed code.
    ff.handler = (_q, r) => json(r, 401, { message: `bad token ${FF_TOKEN}` });
    const test = await s.req('POST', '/api/finance/test/firefly');
    expect(financeTestResultSchema.parse(test.json())).toEqual({
      ok: false,
      error: 'unauthorized',
      version: null,
    });
    bodies.push(test.body);
    bodies.push((await s.req('GET', '/api/audit')).body);
    for (const b of bodies) {
      expect(b).not.toContain(FF_TOKEN);
      expect(b).not.toContain(GF_TOKEN);
    }
    const logs = s.t.logs.join('\n');
    expect(logs).not.toContain(FF_TOKEN);
    expect(logs).not.toContain(GF_TOKEN);
    const db = JSON.stringify(s.t.db.sqlite.prepare('SELECT key, value_json FROM settings').all());
    expect(db).not.toContain(FF_TOKEN);
    expect(db).not.toContain(GF_TOKEN);
    expect(db).toContain('finance.firefly.token');
  });

  it('an origin change without a new token drops the token; a path change keeps it', async () => {
    const a = await fake(fireflyHandler(defaultFireflyData(T0)));
    const b = await fake(fireflyHandler(defaultFireflyData(T0)));
    s = await withFinance();
    await s.configure({ firefly: { url: a.url, token: FF_TOKEN } });
    await s.svc.idle();
    let v = financeSettingsSchema.parse(
      (
        await s.req('PUT', '/api/finance/settings', { firefly: { url: `${a.url}/firefly` } })
      ).json(),
    );
    expect(v.firefly.tokenSet).toBe(true);
    v = financeSettingsSchema.parse(
      (await s.req('PUT', '/api/finance/settings', { firefly: { url: b.url } })).json(),
    );
    expect(v.firefly).toMatchObject({ url: b.url, tokenSet: false });
    await s.svc.idle();
    expect((await s.req('POST', '/api/finance/test/firefly')).json()).toEqual({
      ok: false,
      error: 'not_configured',
      version: null,
    });
    // The new host never saw the old token.
    expect(b.requests).toEqual([]);
    const audit = s.t.db.sqlite
      .prepare(
        "SELECT details_json FROM audit_log WHERE action = 'finance.settings' ORDER BY ts DESC LIMIT 1",
      )
      .get() as { details_json: string };
    expect(JSON.parse(audit.details_json)).toMatchObject({ firefly: { tokenDropped: true } });
    // Removing the URL drops it as well.
    await s.req('PUT', '/api/finance/settings', { ghostfolio: { url: a.url, token: GF_TOKEN } });
    v = financeSettingsSchema.parse(
      (await s.req('PUT', '/api/finance/settings', { ghostfolio: { url: null } })).json(),
    );
    expect(v.ghostfolio).toMatchObject({ url: null, tokenSet: false });
  });

  it('redirects are never followed', async () => {
    const target = await fake(fireflyHandler(defaultFireflyData(T0)));
    const ff = await fake((_q, r) => {
      r.statusCode = 302;
      r.setHeader('location', `${target.url}/api/v1/about`);
      r.end();
    });
    s = await withFinance();
    await s.configure({ firefly: { url: ff.url, token: FF_TOKEN } });
    await s.svc.idle();
    const r = financeTestResultSchema.parse(
      (await s.req('POST', '/api/finance/test/firefly')).json(),
    );
    expect(r.error).toBe('redirect');
    const o = financeOverviewSchema.parse((await s.req('GET', '/api/finance/overview')).json());
    expect(o.firefly).toEqual({ ok: false, error: 'redirect' });
    expect(target.requests).toEqual([]);
  });

  it('a host name resolving to a link-local address is refused (DNS rebinding)', async () => {
    const ff = await fake(fireflyHandler(defaultFireflyData(T0)));
    s = await withFinance({
      finance: {
        httpOptions: {
          timeoutMs: 2_000,
          lookup: (host) =>
            Promise.resolve(
              host === 'firefly.lan'
                ? [
                    { address: '127.0.0.1', family: 4 },
                    { address: '169.254.169.254', family: 4 },
                  ]
                : [],
            ),
        },
      },
    });
    await s.configure({ firefly: { url: `http://firefly.lan:${ff.port}`, token: FF_TOKEN } });
    await s.svc.idle();
    const r = financeTestResultSchema.parse(
      (await s.req('POST', '/api/finance/test/firefly')).json(),
    );
    expect(r.error).toBe('unreachable');
    expect(ff.requests).toEqual([]);
  });

  it('unreachable hosts and unparsable answers give fixed codes, never the remote body', async () => {
    s = await withFinance();
    await s.configure({ firefly: { url: 'http://127.0.0.1:1', token: FF_TOKEN } });
    await s.svc.idle();
    let r = financeTestResultSchema.parse(
      (await s.req('POST', '/api/finance/test/firefly')).json(),
    );
    expect(r.error).toBe('unreachable');
    const data = defaultFireflyData(T0);
    const acc = data.accounts[0];
    if (acc) acc.current_balance = '12,50 <script>';
    const bad = await fake(fireflyHandler(data));
    await s.req('PUT', '/api/finance/settings', { firefly: { url: bad.url, token: FF_TOKEN } });
    await s.svc.idle();
    const o = await s.req('GET', '/api/finance/overview');
    expect(financeOverviewSchema.parse(o.json()).firefly).toEqual({
      ok: false,
      error: 'bad_response',
    });
    expect(o.body).not.toContain('script');
    const html = await fake((_q, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<html>secret page</html>');
    });
    await s.req('PUT', '/api/finance/settings', { firefly: { url: html.url, token: FF_TOKEN } });
    const t = await s.req('POST', '/api/finance/test/firefly');
    r = financeTestResultSchema.parse(t.json());
    expect(r.error).toBe('bad_response');
    expect(t.body).not.toContain('secret page');
  });

  it('switching the module off resolves finance alerts and forgets the bank data', async () => {
    const ff = await fake(fireflyHandler(defaultFireflyData(T0)));
    s = await withFinance();
    await s.configure({ firefly: { url: ff.url, token: FF_TOKEN } });
    await s.svc.idle();
    await s.svc.poll();
    const alerts = s.t.app.hzCore.alerts;
    expect(alerts.active('finance:stale:2')).not.toBeNull();
    await s.stepUp();
    await s.req('PUT', '/api/settings/modules', { finance: false });
    expect(alerts.active('finance:stale:2')).toBeNull();
  });
});

describe('finance security: goal pictures', () => {
  async function goal(x: FinanceSetup): Promise<string> {
    const res = await x.req('POST', '/api/finance/goals', MOTO);
    return goalViewSchema.parse(res.json()).id;
  }

  it('accepts only PNG/JPEG/WebP by magic bytes matching the declared type', async () => {
    s = await withFinance();
    const id = await goal(s);
    const url = `/api/finance/goals/${id}/image`;
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    const html = Buffer.from('<!doctype html><script>alert(1)</script>');
    const cases: [Buffer, string, number][] = [
      [svg, 'image/svg+xml', 415],
      [html, 'text/html', 415],
      [svg, 'image/png', 400],
      [html, 'image/jpeg', 400],
      [JPEG, 'image/png', 400],
      [PNG, 'image/webp', 400],
      [Buffer.alloc(0), 'image/png', 400],
      [Buffer.from('{"a":1}'), 'application/json', 400],
      [PNG, 'application/octet-stream', 415],
    ];
    for (const [buf, type, status] of cases) {
      const res = await s.raw(url, buf, type);
      expect(res.statusCode, `${type} ${buf.subarray(0, 8).toString('hex')}`).toBe(status);
    }
    expect(existsSync(join(s.dataDir, 'finance', id))).toBe(false);
    const g = goalViewSchema.parse((await s.req('GET', '/api/finance/goals')).json().goals[0]);
    expect(g.hasImage).toBe(false);
  });

  it('refuses pictures over the size limit', async () => {
    s = await withFinance();
    const id = await goal(s);
    const big = Buffer.concat([PNG, Buffer.alloc(FINANCE_IMAGE_MAX_BYTES)]);
    const res = await s.raw(`/api/finance/goals/${id}/image`, big, 'image/png');
    expect(res.statusCode).toBe(413);
    expect(existsSync(join(s.dataDir, 'finance', id))).toBe(false);
  });

  it('goal ids never become path parts', async () => {
    s = await withFinance();
    await goal(s);
    for (const id of [
      '..%2F..%2Fhz.sqlite',
      '..',
      'g_AAAAAAAAAAAA',
      'g_aaaaaaaaaaa',
      'g_aaaaaaaaaaaa%00',
      '%2e%2e',
    ]) {
      for (const [method, url] of [
        ['PUT', `/api/finance/goals/${id}/image`],
        ['GET', `/api/finance/goals/${id}/image`],
        ['DELETE', `/api/finance/goals/${id}/image`],
        ['DELETE', `/api/finance/goals/${id}`],
        ['PATCH', `/api/finance/goals/${id}`],
      ] as const) {
        const res =
          method === 'PUT'
            ? await s.raw(url, PNG, 'image/png')
            : await s.req(method, url, method === 'PATCH' ? { name: 'x' } : undefined);
        expect([400, 404], `${method} ${url}`).toContain(res.statusCode);
      }
    }
    // Unknown but well-formed id: 404, nothing written.
    expect((await s.raw(`/api/finance/goals/${GOAL}/image`, PNG, 'image/png')).statusCode).toBe(
      404,
    );
    const dir = join(s.dataDir, 'finance');
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it('a stored file that is not an allowed image is never served', async () => {
    s = await withFinance();
    const id = await goal(s);
    expect((await s.raw(`/api/finance/goals/${id}/image`, PNG, 'image/png')).statusCode).toBe(200);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(s.dataDir, 'finance', id), '<svg onload="alert(1)"/>');
    expect((await s.req('GET', `/api/finance/goals/${id}/image`)).statusCode).toBe(404);
    expect((await s.req('GET', `/api/finance/goals/${id}/image?x=1`)).statusCode).toBe(400);
  });
});

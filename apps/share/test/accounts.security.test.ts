import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkCoreAnswer, findRoute } from '../src/proxy.js';
import { freshIp, raw, shareHeaders, startHarness } from './helpers.js';
import type { Harness } from './helpers.js';

/*
 * M44 accounts through the public gateway: account/login takes no token (an
 * Authorization header is never forwarded), account/setup and account/logout are friend
 * level calls with the token, all bodies are strict. /s/login serves the page.
 */

const session = { token: 'S'.repeat(43), expiresAt: '2026-12-31T00:00:00.000Z' };

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => {
  h.setCore(() => ({ body: session }));
});

const json = (extra: Record<string, string> = {}) => ({
  'x-forwarded-for': freshIp(),
  'content-type': 'application/json',
  ...extra,
});

describe('account routes on the gateway', () => {
  it('login: no token needed, none forwarded', async () => {
    expect(findRoute('POST', '/s/api/account/login')?.token).toBe('none');
    const r = await raw(h.url, '/s/api/account/login', {
      method: 'POST',
      headers: json(),
      body: JSON.stringify({ username: 'max', password: 'correct horse 42' }),
    });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual(session);
    const sent = h.coreRequests.at(-1);
    expect(sent?.url).toBe('/api/share-gateway/account/login');
    expect(sent?.headers['x-share-token']).toBeUndefined();

    // A token in the request is not passed on either.
    await raw(h.url, '/s/api/account/login', {
      method: 'POST',
      headers: shareHeaders(json()),
      body: JSON.stringify({ username: 'max', password: 'correct horse 42' }),
    });
    expect(h.coreRequests.at(-1)?.headers['x-share-token']).toBeUndefined();
  });

  it.each([
    ['an extra field', { username: 'max', password: 'x', admin: true }],
    ['a bad user name', { username: '../x', password: 'x' }],
    ['a huge password', { username: 'max', password: 'x'.repeat(200) }],
    ['no password', { username: 'max' }],
  ])('login with %s is refused before the core', async (_what, body) => {
    const before = h.coreRequests.length;
    const r = await raw(h.url, '/s/api/account/login', {
      method: 'POST',
      headers: json(),
      body: JSON.stringify(body),
    });
    expect(r.status).toBe(400);
    expect(h.coreRequests.length).toBe(before);
  });

  it('login refuses a PIN or a game key', async () => {
    for (const extra of [{ 'x-share-pin': '1234' }, { 'x-share-game': 'Grant_key-0001' }]) {
      const before = h.coreRequests.length;
      const r = await raw(h.url, '/s/api/account/login', {
        method: 'POST',
        headers: json(extra),
        body: JSON.stringify({ username: 'max', password: 'correct horse 42' }),
      });
      expect(r.status).toBe(400);
      expect(h.coreRequests.length).toBe(before);
    }
  });

  it('setup and logout need the token; setup is strict', async () => {
    expect(findRoute('POST', '/s/api/account/setup')?.friend).toBe(true);
    expect(findRoute('POST', '/s/api/account/logout')?.friend).toBe(true);
    const noToken = await raw(h.url, '/s/api/account/setup', {
      method: 'POST',
      headers: json(),
      body: JSON.stringify({ username: 'max', password: 'correct horse 42' }),
    });
    expect(noToken.status).toBe(404);
    const short = await raw(h.url, '/s/api/account/setup', {
      method: 'POST',
      headers: shareHeaders(json()),
      body: JSON.stringify({ username: 'max', password: 'short' }),
    });
    expect(short.status).toBe(400);
    const ok = await raw(h.url, '/s/api/account/setup', {
      method: 'POST',
      headers: shareHeaders(json()),
      body: JSON.stringify({ username: 'max', password: 'correct horse 42' }),
    });
    expect(ok.status).toBe(200);
    expect(h.coreRequests.at(-1)?.headers['x-share-token']).toBeDefined();
    h.setCore(() => ({ body: { ok: true } }));
    const out = await raw(h.url, '/s/api/account/logout', {
      method: 'POST',
      headers: shareHeaders(json()),
      body: '{}',
    });
    expect(out.status).toBe(200);
  });

  it('a core answer with more than the session is refused', async () => {
    h.setCore(() => ({ body: { ...session, friendId: 'abc' } }));
    const r = await raw(h.url, '/s/api/account/login', {
      method: 'POST',
      headers: json(),
      body: JSON.stringify({ username: 'max', password: 'correct horse 42' }),
    });
    expect(r.status).toBe(502);
  });

  it('/s/login serves the page; other words do not', async () => {
    expect(
      (await raw(h.url, '/s/login', { headers: { 'x-forwarded-for': freshIp() } })).status,
    ).toBe(200);
    expect(
      (await raw(h.url, '/s/admin', { headers: { 'x-forwarded-for': freshIp() } })).status,
    ).toBe(404);
  });
});

describe('M45 own servers on the gateway', () => {
  const HOST = 'heimserver.tail1234.ts.net';
  const KEY = ['tskey', 'auth', 'kAbc' + 'CNTRL-' + 'k'.repeat(24)].join('-');
  const enrollRoute = findRoute('POST', '/s/api/account/servers');
  const answer = (command: string) => ({
    id: 'abcdefgh1234',
    name: 'max-pi',
    command,
    expiresAt: '2026-12-31T00:00:00.000Z',
  });

  it('routes are friend level and strict', async () => {
    expect(findRoute('GET', '/s/api/account/servers')?.friend).toBe(true);
    expect(enrollRoute?.friend).toBe(true);
    expect(findRoute('POST', '/s/api/account/servers/remove')?.friend).toBe(true);
    // No DELETE and no path parameters.
    expect(findRoute('DELETE', '/s/api/account/servers')).toBeUndefined();
    for (const body of [{ name: '../x' }, { name: 'pi', tag: 'tag:x' }]) {
      const before = h.coreRequests.length;
      const r = await raw(h.url, '/s/api/account/servers', {
        method: 'POST',
        headers: shareHeaders(json()),
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(400);
      expect(h.coreRequests.length).toBe(before);
    }
  });

  it('the command may name the core host, and nothing else internal', () => {
    if (!enrollRoute) throw new Error('route missing');
    const ok = `curl https://${HOST}/install.sh; tailscale up --auth-key=${KEY} --resolve ${HOST}:443:$ip`;
    expect(checkCoreAnswer(enrollRoute, 200, answer(ok), HOST).kind).toBe('ok');
    // Another tailnet host, a tailnet IP, a longer name ending in the core host.
    for (const bad of [
      `curl https://other.tail1234.ts.net/install.sh`,
      `curl https://${HOST}/x --resolve ${HOST}:443:100.64.0.1`,
      `curl https://evil${HOST}/install.sh`,
    ]) {
      expect(checkCoreAnswer(enrollRoute, 200, answer(bad), HOST).kind).toBe('bad');
    }
    // Internal data outside the command, or no known core host.
    expect(checkCoreAnswer(enrollRoute, 200, { ...answer(ok), name: `x.${HOST}` }, HOST).kind).toBe(
      'bad',
    );
    expect(checkCoreAnswer(enrollRoute, 200, answer(ok), undefined).kind).toBe('bad');
    // Other routes stay fully guarded.
    const list = findRoute('GET', '/s/api/account/servers');
    if (!list) throw new Error('route missing');
    expect(
      checkCoreAnswer(list, 200, { servers: [], max: 1, ready: true, extra: HOST } as unknown, HOST)
        .kind,
    ).toBe('bad');
  });
});

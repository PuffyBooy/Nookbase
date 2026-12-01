import { afterEach, describe, expect, it } from 'vitest';
import {
  ACCOUNT_LOGIN_MAX_FAILURES,
  ACCOUNT_SESSION_IDLE_MS,
  accountSessionSchema,
  friendCreateInfoSchema,
  friendCreateResponseSchema,
  friendPortalSchema,
  friendResponseSchema,
  roleListResponseSchema,
  roleResponseSchema,
  shareErrorResponseSchema,
  shareStatusResponseSchema,
} from '@hz/shared';
import { PUBLIC_API_ROUTES } from '../src/auth/guard.js';
import type { WsClient } from './agent-helpers.js';
import { stepUp } from './agent-helpers.js';
import { gameRequest, readyGame, withGames, type GameSetup } from './games-helpers.js';
import { HOST, type TestApp } from './helpers.js';
import { enableGateway, friend, gateway, nextIp } from './share-helpers.js';

/*
 * M44 "Konten und Rechte": a friend becomes a lasting account (user name, password,
 * sessions), roles cap the rights per area, the admin can lock, log out, reset and
 * delete. The door is never a right of an account.
 */

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(): Promise<GameSetup> {
  const s = await withGames(clients);
  t = s.t;
  return s;
}

const PASSWORD = 'correct horse 42';

interface Created {
  id: string;
  token: string;
  key: string | null;
}

async function linkFriend(
  s: GameSetup,
  body: Record<string, unknown> = {},
  name = 'Max',
): Promise<Created> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await gameRequest(s, 'POST', '/api/friends', {
    name,
    expires: '30d',
    grants: [],
    ...body,
  });
  if (res.statusCode !== 201) throw new Error(`create friend ${res.statusCode} ${res.body}`);
  const p = friendCreateResponseSchema.parse(res.json());
  return {
    id: p.friend.id,
    token: p.urls.tailnet.split('/s/')[1] ?? '',
    key: p.friend.grants[0]?.key ?? null,
  };
}

const setupAccount = (s: GameSetup, token: string, payload: Record<string, unknown>) =>
  friend(s, 'POST', 'account/setup', { token, payload });

const login = (s: GameSetup, username: string, password: string, ip?: string) =>
  friend(s, 'POST', 'account/login', { payload: { username, password }, ...(ip ? { ip } : {}) });

async function account(s: GameSetup, username = 'max', body: Record<string, unknown> = {}) {
  const f = await linkFriend(s, body);
  const r = await setupAccount(s, f.token, { username, password: PASSWORD });
  if (r.statusCode !== 200) throw new Error(`setup ${r.statusCode} ${r.body}`);
  return { ...f, session: accountSessionSchema.parse(r.json()).token };
}

const errorOf = (body: string) => shareErrorResponseSchema.parse(JSON.parse(body)).error;

const ADMIN_ROUTES = [
  ['GET', '/api/accounts/roles', false],
  ['POST', '/api/accounts/roles', true],
  ['PUT', '/api/accounts/roles/:roleId', true],
  ['DELETE', '/api/accounts/roles/:roleId', true],
  ['PUT', '/api/friends/:id/access', true],
  ['POST', '/api/friends/:id/disable', false],
  ['POST', '/api/friends/:id/enable', true],
  ['POST', '/api/friends/:id/logout', false],
  ['POST', '/api/friends/:id/reset', true],
] as const;

describe('admin routes', () => {
  it('are registered, need a session, and widening access needs step-up', async () => {
    const s = await setup();
    const routes = s.t.app.hzRoutes.map((r) => `${r.method} ${r.url}`);
    for (const [method, url, step] of ADMIN_ROUTES) {
      expect(routes).toContain(`${method} ${url}`);
      expect(PUBLIC_API_ROUTES).not.toContain(url);
      const path = url.replace(':roleId', 'friend').replace(':id', 'abcdefgh1234');
      const anon = await s.t.app.inject({ method, url: path, headers: { host: HOST } });
      expect(anon.statusCode, `${method} ${url}`).toBe(401);
      if (step) {
        // Step-up is checked before the body and the target.
        s.t.clock.advance(20 * 60_000);
        const res = await gameRequest(s, method, path, {});
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.json<{ error: string }>().error).toBe('step_up_required');
      }
    }
  });

  it('roles: built-ins exist, own roles strict (no door, no unknown right)', async () => {
    const s = await setup();
    const list = roleListResponseSchema.parse(
      (await gameRequest(s, 'GET', '/api/accounts/roles')).json(),
    );
    expect(list.roles.map((r) => r.id)).toEqual(['guest', 'friend', 'trusted']);
    expect(list.roles.find((r) => r.id === 'guest')).toMatchObject({
      gamePerms: [],
      print: false,
      create: null,
    });
    await stepUp(s.t, s.secret, s.cookie);
    for (const bad of [
      { name: 'Tür', gamePerms: [], print: false, create: null, door: true },
      { name: 'X', gamePerms: ['door_open'], print: false, create: null },
      { name: '', gamePerms: [], print: false, create: null },
      { name: 'Y', gamePerms: [], print: false, create: { maxServers: 99 } },
    ]) {
      expect((await gameRequest(s, 'POST', '/api/accounts/roles', bad)).statusCode).toBe(400);
    }
    const made = await gameRequest(s, 'POST', '/api/accounts/roles', {
      name: 'Zuschauer',
      gamePerms: ['console_read'],
      print: false,
      create: null,
    });
    expect(made.statusCode, made.body).toBe(201);
    const role = roleResponseSchema.parse(made.json()).role;
    expect(role).toMatchObject({ builtin: false, members: 0 });
    // Built-ins cannot be deleted; an own role with members neither.
    await stepUp(s.t, s.secret, s.cookie);
    expect((await gameRequest(s, 'DELETE', '/api/accounts/roles/friend')).statusCode).toBe(409);
    const f = await linkFriend(s);
    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await gameRequest(s, 'PUT', `/api/friends/${f.id}/access`, { roleId: role.id, print: null }))
        .statusCode,
    ).toBe(200);
    expect((await gameRequest(s, 'DELETE', `/api/accounts/roles/${role.id}`)).statusCode).toBe(409);
    // Unknown role on an account: 400.
    expect(
      (
        await gameRequest(s, 'PUT', `/api/friends/${f.id}/access`, {
          roleId: 'nope-role',
          print: null,
        })
      ).statusCode,
    ).toBe(400);
  });
});

describe('making the account', () => {
  it('the link makes the login once; then only user name + password open it', async () => {
    const s = await setup();
    const f = await linkFriend(s);
    const before = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: f.token })).json(),
    );
    expect(before.account).toEqual({ username: null, roleId: null, role: null, servers: 0 });
    // Weak password and malformed names are refused.
    expect(
      (await setupAccount(s, f.token, { username: 'max', password: 'short' })).statusCode,
    ).toBe(400);
    expect(
      (await setupAccount(s, f.token, { username: 'M x', password: PASSWORD })).statusCode,
    ).toBe(400);
    expect((await setupAccount(s, f.token, { password: PASSWORD })).statusCode).toBe(400);

    const r = await setupAccount(s, f.token, { username: 'Max.B', password: PASSWORD });
    expect(r.statusCode, r.body).toBe(200);
    const session = accountSessionSchema.parse(r.json()).token;
    // The link is used up.
    expect((await friend(s, 'GET', 'friend/portal', { token: f.token })).statusCode).toBe(404);
    const p = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: session })).json(),
    );
    expect(p.account).toEqual({
      username: 'max.b',
      roleId: 'friend',
      role: 'Freund',
      servers: 1,
    });

    const ok = await login(s, 'MAX.B', PASSWORD);
    expect(ok.statusCode, ok.body).toBe(200);
    const second = accountSessionSchema.parse(ok.json()).token;
    expect(second).not.toBe(session);
    // Nothing secret in the stored settings or the audit log.
    const dump =
      JSON.stringify(s.t.db.sqlite.prepare('SELECT key, value_json FROM settings').all()) +
      JSON.stringify(s.t.db.sqlite.prepare('SELECT * FROM audit_log').all());
    for (const secret of [PASSWORD, session, second, f.token]) expect(dump).not.toContain(secret);
  });

  it('the user name is unique', async () => {
    const s = await setup();
    await account(s, 'lena');
    const other = await linkFriend(s, {}, 'Lena B.');
    const r = await setupAccount(s, other.token, { username: 'lena', password: PASSWORD });
    expect(r.statusCode).toBe(409);
    expect(errorOf(r.body)).toBe('username_taken');
  });

  it('the default role may ask for an own server (the admin confirms)', async () => {
    const s = await setup();
    const a = await account(s);
    const info = await friend(s, 'GET', 'friend/create', { token: a.session });
    expect(info.statusCode, info.body).toBe(200);
    const parsed = friendCreateInfoSchema.parse(info.json());
    expect(parsed.quota).toMatchObject({ maxServers: 1, maxRamGb: 4, approval: 'confirm' });
    expect(parsed.templates.length).toBeGreaterThan(0);
    // A bare link without PIN or login never gets the role's create right.
    const bare = await linkFriend(s, {}, 'Ohne');
    await stepUp(s.t, s.secret, s.cookie);
    await gameRequest(s, 'PUT', `/api/friends/${bare.id}/access`, {
      roleId: 'friend',
      print: null,
    });
    expect((await friend(s, 'GET', 'friend/create', { token: bare.token })).statusCode).toBe(404);
  });
});

describe('login', () => {
  it('unknown user and wrong password look the same; 5 wrong lock the account', async () => {
    const s = await setup();
    await account(s);
    const unknown = await login(s, 'nobody', PASSWORD);
    const wrong = await login(s, 'max', 'wrong password!');
    const malformed = await login(s, '<x>', PASSWORD);
    for (const r of [unknown, wrong, malformed]) {
      expect(r.statusCode).toBe(401);
      expect(r.body).toBe(unknown.body);
    }
    // One wrong try above; the 5th wrong one locks.
    for (let i = 2; i < ACCOUNT_LOGIN_MAX_FAILURES; i++) {
      expect((await login(s, 'max', `wrong ${String(i)} xxxxx`)).statusCode).toBe(401);
    }
    expect((await login(s, 'max', 'wrong 5 xxxxxxx')).statusCode).toBe(423);
    // Locked: even the right password is refused for 15 minutes.
    const locked = await login(s, 'max', PASSWORD);
    expect(locked.statusCode).toBe(423);
    s.t.clock.advance(16 * 60_000);
    expect((await login(s, 'max', PASSWORD)).statusCode).toBe(200);
  });

  it('parallel wrong passwords never get past the limit', async () => {
    const s = await setup();
    await account(s);
    const res = await Promise.all(
      Array.from({ length: 8 }, (_, i) => login(s, 'max', `wrong pass ${String(i)}`)),
    );
    const codes = res.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 401).length).toBeLessThanOrEqual(ACCOUNT_LOGIN_MAX_FAILURES);
    expect(codes.filter((c) => c === 200)).toHaveLength(0);
    expect((await login(s, 'max', PASSWORD)).statusCode).toBe(423);
  });

  it('an IP gets at most 10 tries in 15 minutes', async () => {
    const s = await setup();
    const ip = nextIp();
    const codes: number[] = [];
    for (let i = 0; i < 11; i++)
      codes.push((await login(s, `nobody${String(i)}`, PASSWORD, ip)).statusCode);
    expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
    expect(codes[10]).toBe(429);
  });

  it('works through the gateway without a friend token', async () => {
    const s = await setup();
    await account(s);
    const gw = await enableGateway(s);
    const r = await gateway(s, 'POST', 'account/login', {
      gatewayToken: gw,
      payload: { username: 'max', password: PASSWORD },
    });
    expect(r.statusCode, r.body).toBe(200);
    const session = accountSessionSchema.parse(r.json()).token;
    const p = await gateway(s, 'GET', 'friend/portal', { gatewayToken: gw, token: session });
    expect(p.statusCode, p.body).toBe(200);
    // Without the gateway token nothing answers.
    expect(
      (
        await gateway(s, 'POST', 'account/login', {
          payload: { username: 'max', password: PASSWORD },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('sessions end after 30 days without use', async () => {
    const s = await setup();
    const a = await account(s);
    s.t.clock.advance(ACCOUNT_SESSION_IDLE_MS - 60_000);
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(200);
    s.t.clock.advance(ACCOUNT_SESSION_IDLE_MS + 60_000);
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(404);
  });
});

describe('admin control', () => {
  it('lock: no session, no login; unlock needs step-up', async () => {
    const s = await setup();
    const a = await account(s);
    const off = await gameRequest(s, 'POST', `/api/friends/${a.id}/disable`);
    expect(off.statusCode).toBe(200);
    expect(friendResponseSchema.parse(off.json()).friend.account).toMatchObject({
      disabled: true,
      sessions: 0,
    });
    // The old session is gone; a new login is refused with "disabled".
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(404);
    const r = await login(s, 'max', PASSWORD);
    expect(r.statusCode).toBe(403);
    expect(errorOf(r.body)).toBe('disabled');
    await stepUp(s.t, s.secret, s.cookie);
    expect((await gameRequest(s, 'POST', `/api/friends/${a.id}/enable`)).statusCode).toBe(200);
    expect((await login(s, 'max', PASSWORD)).statusCode).toBe(200);
  });

  it('a locked link friend (no login) is refused too', async () => {
    const s = await setup();
    const f = await linkFriend(s);
    await gameRequest(s, 'POST', `/api/friends/${f.id}/disable`);
    const r = await friend(s, 'GET', 'friend/portal', { token: f.token });
    expect(r.statusCode).toBe(403);
    expect(errorOf(r.body)).toBe('disabled');
    expect(
      (await setupAccount(s, f.token, { username: 'max', password: PASSWORD })).statusCode,
    ).toBe(403);
  });

  it('log out ends every session; the user logs out one', async () => {
    const s = await setup();
    const a = await account(s);
    const other = accountSessionSchema.parse((await login(s, 'max', PASSWORD)).json()).token;
    const out = await friend(s, 'POST', 'account/logout', { token: other });
    expect(out.statusCode).toBe(200);
    expect((await friend(s, 'GET', 'friend/portal', { token: other })).statusCode).toBe(404);
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(200);
    await gameRequest(s, 'POST', `/api/friends/${a.id}/logout`);
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(404);
  });

  it('reset link: once, ends sessions, keeps the name, old password stops', async () => {
    const s = await setup();
    const a = await account(s);
    await stepUp(s.t, s.secret, s.cookie);
    const res = await gameRequest(s, 'POST', `/api/friends/${a.id}/reset`);
    expect(res.statusCode, res.body).toBe(200);
    const link = friendCreateResponseSchema.parse(res.json()).urls.tailnet.split('/s/')[1] ?? '';
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(404);
    // The reset link itself opens nothing.
    const portal = await friend(s, 'GET', 'friend/portal', { token: link });
    expect(portal.statusCode).toBe(401);
    expect(errorOf(portal.body)).toBe('login_required');
    // The name cannot be changed with it.
    expect(
      (await setupAccount(s, link, { username: 'other', password: 'new password 99' })).statusCode,
    ).toBe(400);
    const ok = await setupAccount(s, link, { password: 'new password 99' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await setupAccount(s, link, { password: 'third password 9' })).statusCode).toBe(404);
    expect((await login(s, 'max', PASSWORD)).statusCode).toBe(401);
    expect((await login(s, 'max', 'new password 99')).statusCode).toBe(200);
  });

  it('a reset link ends after 7 days', async () => {
    const s = await setup();
    const a = await account(s);
    await stepUp(s.t, s.secret, s.cookie);
    const res = await gameRequest(s, 'POST', `/api/friends/${a.id}/reset`);
    const link = friendCreateResponseSchema.parse(res.json()).urls.tailnet.split('/s/')[1] ?? '';
    s.t.clock.advance(8 * 24 * 60 * 60_000);
    const r = await setupAccount(s, link, { password: 'new password 99' });
    expect(r.statusCode).toBe(401);
    expect(errorOf(r.body)).toBe('login_required');
  });

  it('revoke + delete: the sessions die with the account', async () => {
    const s = await setup();
    const a = await account(s);
    await stepUp(s.t, s.secret, s.cookie);
    expect((await gameRequest(s, 'POST', `/api/friends/${a.id}/revoke`)).statusCode).toBe(200);
    expect((await friend(s, 'GET', 'friend/portal', { token: a.session })).statusCode).toBe(404);
    expect((await gameRequest(s, 'DELETE', `/api/friends/${a.id}`)).statusCode).toBe(200);
    expect((await login(s, 'max', PASSWORD)).statusCode).toBe(401);
    const sessions = JSON.stringify(
      s.t.db.sqlite.prepare("SELECT value_json FROM settings WHERE key = 'share.sessions'").all(),
    );
    expect(sessions).not.toContain(a.id);
  });
});

describe('roles cap the rights', () => {
  it('a guest only sees the game; actions are refused at once', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const a = await account(s, 'max', {
      grants: [{ gameId: g.id, perms: ['power', 'console_write'] }],
    });
    const key = a.key ?? '';
    const call = (method: 'GET' | 'POST', path: string, payload?: Record<string, unknown>) =>
      s.t.app.inject({
        method,
        url: `/s/api/${path}`,
        headers: {
          host: HOST,
          'x-forwarded-for': nextIp(),
          authorization: `Share ${a.session}`,
          'x-share-game': key,
          ...(method === 'POST' ? { origin: `https://${HOST}` } : {}),
        },
        ...(payload ? { payload } : {}),
      });
    // The default role would take console_write away: the account keeps no role.
    const full = shareStatusResponseSchema.parse((await call('GET', 'status')).json());
    expect(full.perms).toEqual(['power', 'console_write']);
    await stepUp(s.t, s.secret, s.cookie);
    await gameRequest(s, 'PUT', `/api/friends/${a.id}/access`, { roleId: 'friend', print: null });
    const capped = shareStatusResponseSchema.parse((await call('GET', 'status')).json());
    expect(capped.perms).toEqual(['power']);
    await gameRequest(s, 'PUT', `/api/friends/${a.id}/access`, { roleId: 'guest', print: null });
    const guest = shareStatusResponseSchema.parse((await call('GET', 'status')).json());
    expect(guest.perms).toEqual([]);
    const act = await call('POST', 'action', { action: 'stop' });
    expect(act.statusCode).toBe(403);
    // Guests have no create right either.
    expect((await friend(s, 'GET', 'friend/create', { token: a.session })).statusCode).toBe(404);
  });
});

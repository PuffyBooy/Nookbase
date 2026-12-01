import { afterEach, describe, expect, it } from 'vitest';
import {
  friendCreateResponseSchema,
  friendListResponseSchema,
  friendPortalSchema,
  inviteAcceptResponseSchema,
  inviteCreateResponseSchema,
  inviteInfoSchema,
  inviteListResponseSchema,
  shareErrorResponseSchema,
  shareStatusResponseSchema,
} from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { stepUp } from './agent-helpers.js';
import { gameRequest, readyGame, withGames, type GameSetup } from './games-helpers.js';
import { HOST, type TestApp } from './helpers.js';
import { friend, nextIp } from './share-helpers.js';

/*
 * Registration link (kind `account`) and "the role decides": the admin picks only a
 * role; the new person makes user name and password and gets exactly that role. A game
 * invitation without rights gives what the role allows, never more.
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

async function invite(s: GameSetup, body: Record<string, unknown>) {
  await stepUp(s.t, s.secret, s.cookie);
  return gameRequest(s, 'POST', '/api/invites', { label: 'Lena', expires: '7d', ...body });
}

async function createInvite(s: GameSetup, body: Record<string, unknown>) {
  const res = await invite(s, body);
  if (res.statusCode !== 201) throw new Error(`invite ${res.statusCode} ${res.body}`);
  const p = inviteCreateResponseSchema.parse(res.json());
  const token = /\/s\/e\/([A-Za-z0-9_-]{43})$/.exec(p.urls.tailnet)?.[1] ?? '';
  return { invite: p.invite, token };
}

let seq = 0;
const accept = (s: GameSetup, token: string, username = `user${String(++seq)}`) =>
  friend(s, 'POST', 'invite/accept', {
    token,
    payload: { name: 'Lena', username, password: 'correct horse 42' },
  });

const errorOf = (body: string) => shareErrorResponseSchema.parse(JSON.parse(body)).error;

async function friends(s: GameSetup) {
  return friendListResponseSchema.parse((await gameRequest(s, 'GET', '/api/friends')).json())
    .friends;
}

describe('registration link', () => {
  it('only a role: the new account gets exactly it, no game, once only', async () => {
    const s = await setup();
    const { invite: inv, token } = await createInvite(s, { kind: 'account', roleId: 'trusted' });
    expect(inv).toMatchObject({ kind: 'account', roleId: 'trusted', target: 'Vertraut' });
    expect(inv.access).toBe('never');

    const info = inviteInfoSchema.parse((await friend(s, 'GET', 'invite', { token })).json());
    expect(info).toMatchObject({ kind: 'account', role: 'Vertraut', perms: [] });

    const ok = await accept(s, token, 'lena');
    expect(ok.statusCode, ok.body).toBe(200);
    const session = inviteAcceptResponseSchema.parse(ok.json()).token;
    expect((await accept(s, token)).statusCode).toBe(410);

    const [f] = await friends(s);
    expect(f?.account).toMatchObject({ username: 'lena', roleId: 'trusted' });
    expect(f?.grants).toEqual([]);
    const portal = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: session })).json(),
    );
    expect(portal.games).toEqual([]);
    expect(portal.invitations).toEqual([]);

    // Done: listed as used; revoking it later does not touch the account.
    const list = inviteListResponseSchema.parse(
      (await gameRequest(s, 'GET', '/api/invites')).json(),
    );
    expect(list.invites[0]).toMatchObject({ state: 'used', friend: 'Lena' });
    await gameRequest(s, 'POST', `/api/invites/${inv.id}/revoke`);
    expect((await friends(s))[0]?.state).toBe('active');
  });

  it('default role is friend; an unknown role is refused; door stays without role', async () => {
    const s = await setup();
    const { invite: inv } = await createInvite(s, { kind: 'account' });
    expect(inv.roleId).toBe('friend');
    expect((await invite(s, { kind: 'account', roleId: 'nope-role' })).statusCode).toBe(400);
    expect((await invite(s, { kind: 'account', roleId: 'friend', access: '7d' })).statusCode).toBe(
      400,
    );
    expect(
      (await invite(s, { kind: 'account', roleId: 'friend', perms: ['power'] })).statusCode,
    ).toBe(400);
  });

  it('an existing friend cannot redeem a registration link (it stays usable)', async () => {
    const s = await setup();
    const { token } = await createInvite(s, { kind: 'account' });
    await stepUp(s.t, s.secret, s.cookie);
    const made = friendCreateResponseSchema.parse(
      (
        await gameRequest(s, 'POST', '/api/friends', { name: 'Max', expires: '30d', grants: [] })
      ).json(),
    );
    const link = made.urls.tailnet.split('/s/')[1] ?? '';
    const r = await friend(s, 'POST', 'friend/invite', { token: link, payload: { invite: token } });
    expect(r.statusCode).toBe(400);
    expect(errorOf(r.body)).toBe('invalid_input');
    expect((await friend(s, 'GET', 'invite', { token })).statusCode).toBe(200);
  });
});

describe('the role decides the game rights', () => {
  it('a game invitation without rights: the role caps; a role change widens or narrows', async () => {
    const s = await setup();
    const g = await readyGame(s, { name: 'survival' });
    const { token } = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      access: '30d',
      roleId: 'guest',
    });
    const info = inviteInfoSchema.parse((await friend(s, 'GET', 'invite', { token })).json());
    expect(info).toMatchObject({ role: 'Gast', perms: [] });
    const session = inviteAcceptResponseSchema.parse((await accept(s, token)).json()).token;
    const [f] = await friends(s);
    expect(f?.account.roleId).toBe('guest');
    const key = f?.grants[0]?.key ?? '';
    const status = async () =>
      shareStatusResponseSchema.parse(
        (
          await s.t.app.inject({
            method: 'GET',
            url: '/s/api/status',
            headers: {
              host: HOST,
              'x-forwarded-for': nextIp(),
              authorization: `Share ${session}`,
              'x-share-game': key,
            },
          })
        ).json(),
      ).perms;
    expect(await status()).toEqual([]);
    await stepUp(s.t, s.secret, s.cookie);
    await gameRequest(s, 'PUT', `/api/friends/${f?.id ?? ''}/access`, {
      roleId: 'trusted',
      print: null,
    });
    expect(await status()).toContain('console_write');
    await gameRequest(s, 'PUT', `/api/friends/${f?.id ?? ''}/access`, {
      roleId: 'friend',
      print: null,
    });
    const asFriend = await status();
    expect(asFriend).toContain('power');
    expect(asFriend).not.toContain('console_write');
  });

  it('a friend without a role redeeming a role invitation gets at most that role', async () => {
    const s = await setup();
    const g = await readyGame(s);
    await stepUp(s.t, s.secret, s.cookie);
    const made = friendCreateResponseSchema.parse(
      (
        await gameRequest(s, 'POST', '/api/friends', { name: 'Max', expires: '30d', grants: [] })
      ).json(),
    );
    expect(made.friend.account.roleId).toBeNull();
    const link = made.urls.tailnet.split('/s/')[1] ?? '';
    const { token } = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      access: '30d',
      roleId: 'friend',
    });
    const r = await friend(s, 'POST', 'friend/invite', { token: link, payload: { invite: token } });
    expect(r.statusCode, r.body).toBe(200);
    const perms = friendPortalSchema.parse(r.json()).games[0]?.perms ?? [];
    expect(perms).toContain('power');
    expect(perms).not.toContain('console_write');
  });

  it('an account with a higher role redeeming a guest invitation gets at most guest', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const reg = await createInvite(s, { kind: 'account', roleId: 'trusted' });
    const session = inviteAcceptResponseSchema.parse((await accept(s, reg.token)).json()).token;
    const { token } = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      access: '30d',
      roleId: 'guest',
    });
    const r = await friend(s, 'POST', 'friend/invite', {
      token: session,
      payload: { invite: token },
    });
    // Guest allows no game right: nothing to give.
    expect(r.statusCode).toBe(403);
    const { token: t2 } = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      access: '30d',
      roleId: 'friend',
    });
    const ok = await friend(s, 'POST', 'friend/invite', {
      token: session,
      payload: { invite: t2 },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const perms = friendPortalSchema.parse(ok.json()).games[0]?.perms ?? [];
    expect(perms).toContain('power');
    expect(perms).not.toContain('console_write');
  });

  it('an account with a role never goes back to no role', async () => {
    const s = await setup();
    const { token } = await createInvite(s, { kind: 'account', roleId: 'guest' });
    await accept(s, token);
    const [f] = await friends(s);
    await stepUp(s.t, s.secret, s.cookie);
    const r = await gameRequest(s, 'PUT', `/api/friends/${f?.id ?? ''}/access`, {
      roleId: null,
      print: null,
    });
    expect(r.statusCode).toBe(400);
    expect((await friends(s))[0]?.account.roleId).toBe('guest');
  });

  it('editing an account with a role: every right of the game is fine, unsupported ones dropped', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const { token } = await createInvite(s, { kind: 'account', roleId: 'friend' });
    await accept(s, token);
    const [f] = await friends(s);
    await stepUp(s.t, s.secret, s.cookie);
    const all = [
      'power',
      'restart',
      'console_read',
      'console',
      'console_write',
      'whitelist',
      'whitelist_request',
      'world_download',
      'print',
      'wish',
    ];
    const r = await gameRequest(s, 'PUT', `/api/friends/${f?.id ?? ''}`, {
      autoWhitelist: false,
      grants: [{ gameId: g.id, perms: all }],
    });
    expect(r.statusCode, r.body).toBe(200);
    const stored = (await friends(s))[0]?.grants[0]?.perms ?? [];
    expect(stored).toContain('power');
    expect(stored.every((p) => all.includes(p))).toBe(true);
  });
});

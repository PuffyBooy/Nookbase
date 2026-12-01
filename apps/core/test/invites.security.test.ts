import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  friendCreateResponseSchema,
  friendPortalSchema,
  inviteAcceptResponseSchema,
  inviteCreateResponseSchema,
  inviteInfoSchema,
  inviteListResponseSchema,
  shareErrorResponseSchema,
} from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { stepUp } from './agent-helpers.js';
import { gameRequest, readyGame, withGames, type GameSetup } from './games-helpers.js';
import { HOST, type TestApp } from './helpers.js';
import { enableGateway, friend, gateway, nextIp } from './share-helpers.js';
import { inviteTokenHash, publicProjectUrl } from '../src/share/invites.js';

/*
 * M39 Teil 2 "Einladungslink für alles": the admin creates a link (step-up) for a game
 * server, printing or a project; it is usable once, until it expires; redeeming makes a
 * new friend or adds the right to an existing one; revoking takes the right away at once.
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

async function createInvite(
  s: GameSetup,
  body: Record<string, unknown>,
): Promise<{ id: string; token: string }> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await gameRequest(s, 'POST', '/api/invites', {
    label: 'Lena',
    expires: '7d',
    access: '30d',
    ...body,
  });
  if (res.statusCode !== 201) throw new Error(`invite ${res.statusCode} ${res.body}`);
  const p = inviteCreateResponseSchema.parse(res.json());
  const token = /\/s\/e\/([A-Za-z0-9_-]{43})$/.exec(p.urls.tailnet)?.[1];
  if (!token) throw new Error(`url ${p.urls.tailnet}`);
  return { id: p.invite.id, token };
}

let userSeq = 0;
/** M44: an invitation makes an account (unique user name, password). */
const accept = (s: GameSetup, token: string, name = 'Lena', ip?: string) =>
  friend(s, 'POST', 'invite/accept', {
    token,
    payload: { name, username: `user${String(++userSeq)}`, password: 'correct horse 42' },
    ...(ip ? { ip } : {}),
  });

async function createFriend(
  s: GameSetup,
  gameId: string,
  perms: string[],
): Promise<{ id: string; token: string }> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await gameRequest(s, 'POST', '/api/friends', {
    name: 'Max',
    expires: '30d',
    grants: [{ gameId, perms }],
  });
  const p = friendCreateResponseSchema.parse(res.json());
  return { id: p.friend.id, token: p.urls.tailnet.split('/s/')[1] ?? '' };
}

describe('admin routes', () => {
  it('need a session; creating needs step-up; strict input', async () => {
    const s = await setup();
    const g = await readyGame(s);
    for (const [method, url] of [
      ['GET', '/api/invites'],
      ['POST', '/api/invites'],
      ['POST', '/api/invites/abcdefgh1234/revoke'],
    ] as const) {
      const r = await s.t.app.inject({
        method,
        url,
        headers: { host: HOST, origin: `https://${HOST}` },
        ...(method === 'POST' ? { payload: {} } : {}),
      });
      expect(r.statusCode, url).toBe(401);
    }
    s.t.clock.advance(16 * 60_000);
    const noStep = await gameRequest(s, 'POST', '/api/invites', {
      kind: 'game',
      label: 'Lena',
      expires: '7d',
      access: '30d',
      gameId: g.id,
      perms: ['power'],
    });
    expect(noStep.statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    for (const body of [
      { kind: 'game', label: 'Lena', expires: '7d', access: '30d', gameId: g.id, perms: [] },
      {
        kind: 'game',
        label: 'Lena',
        expires: '7d',
        access: '30d',
        gameId: g.id,
        perms: ['create'],
      },
      { kind: 'game', label: '<b>', expires: '7d', access: '30d', gameId: g.id, perms: ['power'] },
      {
        kind: 'game',
        label: 'Lena',
        expires: '99d',
        access: '30d',
        gameId: g.id,
        perms: ['power'],
      },
      { kind: 'print', label: 'Lena', expires: '7d', access: '30d', admin: true },
      { kind: 'friend', label: 'Lena', expires: '7d', access: '30d' },
    ]) {
      const r = await gameRequest(s, 'POST', '/api/invites', body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    const unknown = await gameRequest(s, 'POST', '/api/invites', {
      kind: 'game',
      label: 'Lena',
      expires: '7d',
      access: '30d',
      gameId: 'Zz9_unknown-game',
      perms: ['power'],
    });
    expect(unknown.statusCode).toBe(404);
  });
});

describe('redeeming', () => {
  it('a new person: invite page, accept once, friend with the game, token hashed', async () => {
    const s = await setup();
    const g = await readyGame(s, { name: 'survival' });
    const { token } = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['power'] });
    const dump = JSON.stringify(s.t.db.sqlite.prepare('SELECT value_json FROM settings').all());
    expect(dump).not.toContain(token);
    expect(dump).toContain(inviteTokenHash(token));

    const info = await friend(s, 'GET', 'invite', { token });
    expect(info.statusCode, info.body).toBe(200);
    expect(inviteInfoSchema.parse(info.json())).toMatchObject({
      kind: 'game',
      label: 'Lena',
      target: 'survival',
      perms: ['power'],
      access: '30d',
    });
    expect(info.body).not.toContain(g.id);

    const ok = await accept(s, token, 'Lena B.');
    expect(ok.statusCode, ok.body).toBe(200);
    const friendToken = inviteAcceptResponseSchema.parse(ok.json()).token;
    expect(friendToken).not.toBe(token);

    // Used once: the second accept and the info are 410.
    expect((await accept(s, token)).statusCode).toBe(410);
    expect((await friend(s, 'GET', 'invite', { token })).statusCode).toBe(410);

    const portal = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: friendToken })).json(),
    );
    expect(portal.person).toBe('Lena B.');
    expect(portal.games.map((x) => x.game.name)).toEqual(['survival']);
    expect(portal.invitations).toEqual([
      expect.objectContaining({ kind: 'game', target: 'survival', active: true }),
    ]);
    const list = inviteListResponseSchema.parse(
      (await gameRequest(s, 'GET', '/api/invites')).json(),
    );
    expect(list.invites[0]).toMatchObject({ state: 'redeemed', friend: 'Lena B.' });
    const audit = s.t.db.sqlite
      .prepare("SELECT action, details_json AS d FROM audit_log WHERE action LIKE 'invite.%'")
      .all() as { action: string; d: string }[];
    expect(audit.map((a) => a.action)).toEqual(['invite.created', 'invite.redeemed']);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(JSON.stringify(audit)).not.toContain(friendToken);
  });

  it('parallel accepts: exactly one friend', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const { token } = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['power'] });
    const res = await Promise.all([
      accept(s, token, 'A'),
      accept(s, token, 'B'),
      accept(s, token, 'C'),
    ]);
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 410, 410]);
    const friends = (await gameRequest(s, 'GET', '/api/friends')).json<{ friends: unknown[] }>();
    expect(friends.friends).toHaveLength(1);
  });

  it('an existing friend redeems on the portal: an own grant, never merged', async () => {
    const s = await setup();
    const g = await readyGame(s, { name: 'survival' });
    const max = await createFriend(s, g.id, ['power']);
    const { token } = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      perms: ['restart', 'wish'],
    });
    const r = await friend(s, 'POST', 'friend/invite', {
      token: max.token,
      payload: { invite: token },
    });
    expect(r.statusCode, r.body).toBe(200);
    const p = friendPortalSchema.parse(r.json());
    expect(p.games.map((x) => x.perms)).toEqual([['power'], ['restart', 'wish']]);
    // Once only, also for the same friend.
    const again = await friend(s, 'POST', 'friend/invite', {
      token: max.token,
      payload: { invite: token },
    });
    expect(again.statusCode).toBe(410);
  });

  it('revoking a redeemed invitation takes only its own right; the earlier grant stays', async () => {
    const s = await setup();
    const g = await readyGame(s, { name: 'survival' });
    const max = await createFriend(s, g.id, ['power']);
    const inv = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      perms: ['restart'],
      access: '1d',
    });
    const redeem = await friend(s, 'POST', 'friend/invite', {
      token: max.token,
      payload: { invite: inv.token },
    });
    expect(redeem.statusCode).toBe(200);
    const portal = async () =>
      friendPortalSchema.parse(
        (await friend(s, 'GET', 'friend/portal', { token: max.token })).json(),
      );
    // Editing the friend leaves the invitation's grant alone.
    await stepUp(s.t, s.secret, s.cookie);
    const put = await gameRequest(s, 'PUT', `/api/friends/${max.id}`, {
      autoWhitelist: false,
      grants: [{ gameId: g.id, perms: ['power'] }],
    });
    expect(put.statusCode, put.body).toBe(200);
    expect((await portal()).games.map((x) => x.perms)).toEqual([['power'], ['restart']]);

    const rv = await gameRequest(s, 'POST', `/api/invites/${inv.id}/revoke`, {});
    expect(rv.statusCode).toBe(200);
    const after = await portal();
    expect(after.games.map((x) => x.perms)).toEqual([['power']]);
    expect(after.games.flatMap((x) => x.perms)).not.toContain('restart');
    expect(after.invitations[0]).toMatchObject({ kind: 'game', active: false });
  });

  it("the invitation's right ends with its own access time, the earlier grant stays", async () => {
    const s = await setup();
    const g = await readyGame(s, { name: 'survival' });
    const max = await createFriend(s, g.id, ['power']);
    const inv = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      perms: ['restart'],
      access: '1d',
    });
    await friend(s, 'POST', 'friend/invite', { token: max.token, payload: { invite: inv.token } });
    s.t.clock.advance(2 * 24 * 3_600_000);
    const p = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: max.token })).json(),
    );
    expect(p.games.map((x) => x.perms)).toEqual([['power']]);
  });

  it('revoked while the grant is being created: the new grant is taken away at once', async () => {
    const s = await setup();
    const g = await readyGame(s, { name: 'survival' });
    const max = await createFriend(s, g.id, ['power']);
    const inv = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['restart'] });
    const friends = s.t.app.hzCore.friends;
    const original = friends.addInviteGrant.bind(friends);
    const spy = vi.spyOn(friends, 'addInviteGrant').mockImplementation(async (...args) => {
      const key = await original(...args);
      await gameRequest(s, 'POST', `/api/invites/${inv.id}/revoke`, {});
      return key;
    });
    const r = await friend(s, 'POST', 'friend/invite', {
      token: max.token,
      payload: { invite: inv.token },
    });
    spy.mockRestore();
    expect(r.statusCode).toBe(410);
    const p = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: max.token })).json(),
    );
    expect(p.games.map((x) => x.perms)).toEqual([['power']]);
  });

  it('expired or revoked before redeeming: 410; revoked after: the right is gone at once', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const old = await createInvite(s, {
      kind: 'game',
      gameId: g.id,
      perms: ['power'],
      expires: '1h',
    });
    s.t.clock.advance(3_600_000);
    expect((await accept(s, old.token)).statusCode).toBe(410);

    const gone = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['power'] });
    expect((await gameRequest(s, 'POST', `/api/invites/${gone.id}/revoke`, {})).statusCode).toBe(
      200,
    );
    const r = await accept(s, gone.token);
    expect(r.statusCode).toBe(410);
    expect(shareErrorResponseSchema.parse(r.json()).error).toBe('revoked');

    const used = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['power'] });
    const ft = inviteAcceptResponseSchema.parse((await accept(s, used.token)).json()).token;
    const before = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: ft })).json(),
    );
    const key = before.games[0]?.key ?? '';
    expect((await gameRequest(s, 'POST', `/api/invites/${used.id}/revoke`, {})).statusCode).toBe(
      200,
    );
    const after = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: ft })).json(),
    );
    expect(after.games).toEqual([]);
    expect(after.invitations[0]?.active).toBe(false);
    const st = await s.t.app.inject({
      method: 'GET',
      url: '/s/api/status',
      headers: {
        host: HOST,
        'x-forwarded-for': nextIp(),
        authorization: `Share ${ft}`,
        'x-share-game': key,
      },
    });
    expect(st.statusCode).toBe(403);
  });

  it('tokens of one kind find nothing on the routes of another', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const max = await createFriend(s, g.id, ['power']);
    const inv = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['power'] });
    for (const path of ['friend', 'friend/portal', 'status', 'door', 'print', 'wishes']) {
      const r = await friend(s, 'GET', path, { token: inv.token });
      expect(r.statusCode, path).toBe(404);
    }
    expect((await friend(s, 'GET', 'invite', { token: max.token })).statusCode).toBe(404);
    expect((await accept(s, max.token)).statusCode).toBe(404);
    // An invitation pasted as the friend's own token is not a friend.
    const r = await friend(s, 'POST', 'friend/invite', {
      token: inv.token,
      payload: { invite: max.token },
    });
    expect(r.statusCode).toBe(404);
  });

  it('accept: strict name, wrong origin refused', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const { token } = await createInvite(s, { kind: 'game', gameId: g.id, perms: ['power'] });
    for (const name of ['', '<script>', 'x'.repeat(41)]) {
      expect((await accept(s, token, name)).statusCode, name).toBe(400);
    }
    const cross = await friend(s, 'POST', 'invite/accept', {
      token,
      payload: { name: 'Lena', username: 'lena', password: 'correct horse 42' },
      origin: 'https://evil.example',
    });
    expect(cross.statusCode).toBe(403);
    // Still redeemable after refused attempts.
    expect((await accept(s, token)).statusCode).toBe(200);
  });
});

describe('print access', () => {
  it('the own print access shows in the portal; upload only in the tailnet', async () => {
    const s = await setup();
    s.t.app.hzCore.modules.set({ printer: true });
    const { token } = await createInvite(s, { kind: 'print' });
    const ft = inviteAcceptResponseSchema.parse((await accept(s, token)).json()).token;
    const p = friendPortalSchema.parse(
      (await friend(s, 'GET', 'friend/portal', { token: ft })).json(),
    );
    expect(p.games).toEqual([]);
    expect(p.print).toMatchObject({ own: true });
    expect(p.invitations[0]).toMatchObject({ kind: 'print', target: '3D-Drucker', active: true });
    expect((await friend(s, 'GET', 'friend/print', { token: ft })).statusCode).toBe(200);

    const gw = await enableGateway(s);
    const viaGw = friendPortalSchema.parse(
      (await gateway(s, 'GET', 'friend/portal', { gatewayToken: gw, token: ft })).json(),
    );
    expect(viaGw.print?.canUpload).toBe(false);
  });

  it('module printer off: no own print access; revoking withdraws waiting jobs', async () => {
    const s = await setup();
    s.t.app.hzCore.modules.set({ printer: true });
    const first = await createInvite(s, { kind: 'print' });
    const ft = inviteAcceptResponseSchema.parse((await accept(s, first.token)).json()).token;
    s.t.app.hzCore.modules.set({ printer: false });
    expect((await friend(s, 'GET', 'friend/print', { token: ft })).statusCode).toBe(403);
    s.t.app.hzCore.modules.set({ printer: true });
    expect((await friend(s, 'GET', 'friend/print', { token: ft })).statusCode).toBe(200);

    const jobs = s.t.app.hzCore.features.printer.jobs;
    if (!jobs) throw new Error('no print jobs');
    const spy = vi.spyOn(jobs, 'withdrawPending').mockResolvedValue(0);
    const rv = await gameRequest(s, 'POST', `/api/invites/${first.id}/revoke`, {});
    expect(rv.statusCode).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0].id).toMatch(/^fp-/);
    expect((await friend(s, 'GET', 'friend/print', { token: ft })).statusCode).toBe(403);
    spy.mockRestore();
  });

  it('a friend without print access gets 403 on friend/print', async () => {
    const s = await setup();
    const g = await readyGame(s);
    const max = await createFriend(s, g.id, ['power']);
    expect((await friend(s, 'GET', 'friend/print', { token: max.token })).statusCode).toBe(403);
  });
});

describe('project links', () => {
  it('only plain public https URLs reach the friend', () => {
    expect(publicProjectUrl('https://blog.example.org/')).toBe('https://blog.example.org/');
    for (const bad of [
      'http://blog.example.org/',
      'https://blog.tail1234.ts.net/',
      'https://100.64.1.2:21000/',
      'https://user:pw@blog.example.org/',
      'https://[fd7a:115c:a1e0::1]/',
      'https://localhost/',
      'https://intranet/',
      'https://192.168.1.10/',
      'https://10.0.0.5/',
      'https://172.20.1.1/',
      'https://127.0.0.1/',
      'https://169.254.1.1/',
      'https://nas.local/',
      'https://nas.lan/',
      'https://router.home.arpa/',
      'https://app.corp.internal/',
      'https://app.localhost./',
      'not a url',
    ]) {
      expect(publicProjectUrl(bad), bad).toBeNull();
    }
  });

  it('a project invitation for an unknown project is 404', async () => {
    const s = await setup();
    s.t.app.hzCore.modules.set({ projects: true });
    await stepUp(s.t, s.secret, s.cookie);
    const r = await gameRequest(s, 'POST', '/api/invites', {
      kind: 'project',
      label: 'Lena',
      expires: '7d',
      access: '30d',
      projectId: 'Zz9_unknown-p',
    });
    expect(r.statusCode).toBe(404);
  });
});

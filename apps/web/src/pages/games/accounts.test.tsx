import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Friend, FriendServerOverview, Role } from '@hz/shared';
import { configureApi } from '../../lib/api.js';
import {
  accountLine,
  accountState,
  accountSub,
  createRole,
  deleteAccount,
  disableFriend,
  draftOfRole,
  emptyRoleDraft,
  enableFriend,
  fetchFriendServers,
  friendServerState,
  friendServersKey,
  logoutFriend,
  printChoiceOf,
  printOf,
  removeFriendServer,
  resetFriendLogin,
  roleOwnServersLine,
  rolesKey,
  setFriendServerAcl,
  setFriendAccess,
  validateRole,
} from '../../lib/accounts.js';
import { errorText } from '../../lib/errors.js';
import { friendsKey } from '../../lib/friends.js';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { bodyOf, json, mockFetch } from '../../test-m14.js';
import {
  AccountConfirm,
  AccountRow,
  AccountsPage,
  FriendServersTile,
  needsConfirm,
  RoleDialog,
} from './AccountsPage.js';

/* M44 "Konten & Rechte": admin page for accounts and roles. */

let reset: (() => void) | undefined;
afterEach(() => {
  reset?.();
  reset = undefined;
  vi.unstubAllGlobals();
  resetLanguageForTests('de');
});

const NOW = new Date('2026-12-01T22:00:00.000Z');

function friend(over: Partial<Friend> = {}, account: Partial<Friend['account']> = {}): Friend {
  return {
    id: 'fr_lena0001',
    name: 'Lena',
    discordId: null,
    hasPin: true,
    state: 'active',
    autoWhitelist: false,
    minecraftName: null,
    grants: [],
    create: null,
    account: {
      username: 'lena',
      roleId: 'friend',
      print: null,
      disabled: false,
      sessions: 2,
      lastLoginAt: '2026-12-01T21:56:00.000Z',
      loginLockedUntil: null,
      ...account,
    },
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    lockedUntil: null,
    createdAt: '2026-11-30T09:00:00.000Z',
    ...over,
  };
}

const roles: Role[] = [
  {
    id: 'guest',
    name: 'Gast',
    builtin: true,
    gamePerms: [],
    print: false,
    create: null,
    ownServers: 0,
    members: 0,
  },
  {
    id: 'friend',
    name: 'Freund',
    builtin: true,
    gamePerms: ['power', 'restart'],
    print: false,
    create: {
      maxServers: 1,
      maxRamGb: 4,
      templateIds: [],
      serverIds: [],
      approval: 'confirm',
      connect: { address: 'spiele.example.org', ingressServerId: null, portForward: false },
    },
    ownServers: 1,
    members: 1,
  },
  {
    id: 'lan-party',
    name: 'LAN-Party',
    builtin: false,
    gamePerms: ['power'],
    print: true,
    create: null,
    ownServers: 0,
    members: 0,
  },
];

function html(el: ReactElement, seed: (qc: QueryClient) => void = () => {}): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

describe('accounts page', () => {
  it('lists users and roles with state, login, role select and the door rule', () => {
    const list = [
      friend(),
      friend({ id: 'fr_max00001', name: 'Max' }, { username: null, roleId: null, sessions: 0 }),
      friend({ id: 'fr_tom00001', name: 'Tom' }, { disabled: true, sessions: 0 }),
    ];
    const out = html(<AccountsPage />, (qc) => {
      qc.setQueryData(friendsKey, list);
      qc.setQueryData(rolesKey, roles);
    });
    expect(out).toContain('Konten melden sich unter /s/login an');
    expect(out).toContain('Die Tür ist nie ein Recht eines Kontos');
    expect(out.match(/data-testid="account"/g)).toHaveLength(3);
    expect(out).toContain('lena · 2 Sitzungen · zuletzt angemeldet');
    expect(out).toContain('kein Login, nur Link');
    expect(out).toContain('aria-label="Rolle von Lena"');
    expect(out).toContain('<option value="" selected="">Ohne Rolle</option>');
    expect(out).toContain('<option value="friend" selected="">Freund</option>');
    expect(out).toContain('Druck: von Rolle');
    // Status with shape and text.
    expect(out).toContain('AKTIV');
    expect(out).toContain('GESPERRT');
    expect(out).toContain('aria-label="Tom entsperren"');
    expect(out).toContain('aria-label="Lena sperren"');
    expect(out).toContain('Login-Link');
    // Roles: built-in ones marked, own role without members can be deleted.
    expect(out.match(/data-testid="role"/g)).toHaveLength(3);
    expect(out).toContain('FEST');
    expect(out).toContain('1 Konto');
    expect(out).toContain('aria-label="Rolle LAN-Party löschen"');
    expect(out).not.toContain('aria-label="Rolle Gast löschen"');
    // Amber only for the one main action.
    expect(out.match(/hz-btn-primary/g)).toHaveLength(1);
  });

  it('shows the password lock and that unlocking clears it', () => {
    const f = friend({}, { loginLockedUntil: '2026-12-01T22:14:00.000Z' });
    const st = accountState(f, NOW);
    expect(st.status).toBe('warn');
    expect(st.tag).toBe('LOGIN GESPERRT');
    // The row reads the clock itself: pin it, or the lock is over once NOW is past.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const out = html(<AccountRow friend={f} roles={roles} onConfirm={() => {}} />);
    vi.useRealTimers();
    expect(out).toContain('Nach falschen Passwörtern gesperrt bis');
    expect(out).toContain('„Entsperren“ hebt auch die Passwort-Sperre auf.');
    expect(out).toContain('aria-label="Lena entsperren"');
  });

  it('revoked accounts only offer delete', () => {
    const f = friend({ state: 'revoked', revokedAt: '2026-12-01T20:00:00.000Z' });
    expect(accountState(f, NOW).tag).toBe('WIDERRUFEN');
    const out = html(<AccountRow friend={f} roles={roles} onConfirm={() => {}} />);
    expect(out).not.toContain('<select');
    expect(out).toContain('aria-label="Konto von Lena löschen"');
    expect(out).not.toContain('sperren');
  });

  it('change role: PUT /access with role and print override (step-up retried)', async () => {
    const onStepUp = vi.fn(() => Promise.resolve(true));
    reset = configureApi({ onStepUp });
    const updated = friend({}, { roleId: 'lan-party', print: false });
    const fetchMock = mockFetch(
      json(403, { ok: false, error: 'step_up_required' }),
      json(200, { friend: updated }),
    );
    const res = await setFriendAccess('fr_lena0001', {
      roleId: 'lan-party',
      print: printOf('off'),
    });
    expect(onStepUp).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/friends/fr_lena0001/access');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('PUT');
    expect(bodyOf(fetchMock, 1)).toEqual({ roleId: 'lan-party', print: false });
    expect(res.account.roleId).toBe('lan-party');
    expect(printChoiceOf(null)).toBe('role');
    expect(printChoiceOf(true)).toBe('on');
    expect(printOf('role')).toBeNull();
  });

  it('lock, unlock and sign out call their endpoints', async () => {
    const fetchMock = mockFetch(
      json(200, { friend: friend({}, { disabled: true, sessions: 0 }) }),
      json(200, { friend: friend() }),
      json(200, { friend: friend({}, { sessions: 0 }) }),
    );
    expect((await disableFriend('fr_lena0001')).account.disabled).toBe(true);
    await enableFriend('fr_lena0001');
    await logoutFriend('fr_lena0001');
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ['/api/friends/fr_lena0001/disable', 'POST'],
      ['/api/friends/fr_lena0001/enable', 'POST'],
      ['/api/friends/fr_lena0001/logout', 'POST'],
    ]);
    // Locking needs no confirmation, it runs at once.
    expect(needsConfirm('disable')).toBe(false);
    expect(needsConfirm('logout')).toBe(false);
  });

  it('delete asks first, then revokes and deletes', async () => {
    expect(needsConfirm('delete')).toBe(true);
    expect(needsConfirm('reset')).toBe(true);
    const dialog = html(
      <AccountConfirm
        confirm={{ kind: 'delete', friend: friend() }}
        onClose={() => {}}
        onLink={() => {}}
      />,
    );
    expect(dialog).toContain('Konto von Lena löschen?');
    expect(dialog).toContain('Nicht umkehrbar.');
    expect(dialog).toContain('hz-btn-danger');
    const fetchMock = mockFetch(
      json(200, { friend: friend({ state: 'revoked', revokedAt: NOW.toISOString() }) }),
      json(200, { ok: true }),
    );
    await deleteAccount(friend());
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ['/api/friends/fr_lena0001/revoke', 'POST'],
      ['/api/friends/fr_lena0001', 'DELETE'],
    ]);
    // Already revoked: only the delete.
    const again = mockFetch(json(200, { ok: true }));
    await deleteAccount({ id: 'fr_lena0001', state: 'revoked' });
    expect(again.mock.calls).toHaveLength(1);
  });

  it('password link: POST /reset returns the one-time url', async () => {
    const fetchMock = mockFetch(
      json(200, {
        friend: friend(),
        urls: { tailnet: 'https://hz.example.ts.net/s/abc', public: null },
      }),
    );
    const res = await resetFriendLogin('fr_lena0001');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/friends/fr_lena0001/reset');
    expect(res.urls.tailnet).toBe('https://hz.example.ts.net/s/abc');
  });

  it('account line on the friends page', () => {
    expect(accountLine(friend(), roles)).toBe('Login lena · Rolle Freund');
    expect(accountLine(friend({}, { username: null, roleId: null }), roles)).toBe(
      'kein Login · Ohne Rolle',
    );
    expect(accountSub(friend({}, { sessions: 1, lastLoginAt: null }), NOW)).toBe(
      'lena · 1 Sitzung · noch nie angemeldet',
    );
  });
});

describe('role editor', () => {
  it('keeps connect and empty lists (all games, all servers)', () => {
    const { errors, body } = validateRole(draftOfRole(roles[1] as Role));
    expect(errors).toEqual({});
    expect(body).toEqual({
      name: 'Freund',
      gamePerms: ['power', 'restart'],
      print: false,
      create: {
        maxServers: 1,
        maxRamGb: 4,
        templateIds: [],
        serverIds: [],
        approval: 'confirm',
        connect: { address: 'spiele.example.org', ingressServerId: null, portForward: false },
      },
      ownServers: 1,
    });
  });

  it('needs a name and a RAM limit from 1 to 64', () => {
    const d = { ...emptyRoleDraft(), canCreate: true, maxRamGb: '65' };
    expect(validateRole(d).errors).toEqual({
      name: 'Namen eingeben.',
      maxRamGb: 'Ganze Zahl von 1 bis 64.',
    });
    expect(validateRole({ ...emptyRoleDraft(), name: ' Clan ' }).body).toEqual({
      name: 'Clan',
      gamePerms: ['power'],
      print: false,
      create: null,
      ownServers: 0,
    });
  });

  it('forces "confirm" when the role uses an ingress', () => {
    const d = {
      ...draftOfRole(roles[1] as Role),
      approval: 'auto' as const,
      connect: { address: '', ingressServerId: 'srv_cloud001', portForward: false },
    };
    expect(validateRole(d).body?.create?.approval).toBe('confirm');
  });

  it('built-in role: name locked, rights as checkboxes', () => {
    const out = html(<RoleDialog role={roles[1] as Role} onClose={() => {}} />);
    expect(out).toContain('Feste Rolle: Der Name bleibt.');
    expect(out).toMatch(/<input[^>]*disabled=""[^>]*value="Freund"|value="Freund"[^>]*disabled=""/);
    expect(out).toContain('data-testid="role-perms"');
    expect(out).toContain('Eigener Druckzugang');
    expect(out).toContain('data-testid="role-quota"');
    expect(out).toContain('Nichts gewählt: alle Spiele.');
    expect(out).toContain('Adresse spiele.example.org');
  });

  it('own servers: field in the editor, range check, sent on create and in the summary', async () => {
    const out = html(<RoleDialog role={roles[1] as Role} onClose={() => {}} />);
    expect(out).toContain('Eigene Server');
    expect(out).toMatch(/type="number"[^>]*min="0"[^>]*max="5"/);
    expect(out).toContain('value="1"');
    const d = { ...emptyRoleDraft(), name: 'Clan', ownServers: '3' };
    expect(validateRole(d).body?.ownServers).toBe(3);
    expect(validateRole({ ...d, ownServers: '6' }).errors).toEqual({
      ownServers: 'Ganze Zahl von 0 bis 5.',
    });
    expect(validateRole({ ...d, ownServers: '-1' }).body).toBeNull();
    const created = { ...(roles[2] as Role), id: 'clan', name: 'Clan', ownServers: 3 };
    const fetchMock = mockFetch(json(201, { role: created }));
    const body = validateRole(d).body;
    if (!body) throw new Error('no body');
    await createRole(body);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/accounts/roles');
    expect(bodyOf(fetchMock, 0)).toMatchObject({ name: 'Clan', ownServers: 3 });
    expect(roleOwnServersLine(roles[1] as Role)).toBe('Eigene Server: 1');
    expect(roleOwnServersLine(roles[0] as Role)).toBe('Eigene Server: keine');
    const page = html(<AccountsPage />, (qc) => {
      qc.setQueryData(friendsKey, []);
      qc.setQueryData(rolesKey, roles);
    });
    expect(page).toContain('Eigene Server: 1');
  });

  it('speaks English', () => {
    resetLanguageForTests('en');
    expect(accountLine(friend(), roles)).toBe('login lena · role Friend');
    expect(accountState(friend({}, { disabled: true }), NOW).tag).toBe('LOCKED');
    expect(roleOwnServersLine(roles[0] as Role)).toBe('Own servers: none');
    expect(friendServerState({ state: 'waiting', online: false }).note).toBe(
      'waiting for installation',
    );
  });
});

describe("friends' servers", () => {
  const overview = (over: Partial<FriendServerOverview> = {}): FriendServerOverview => ({
    servers: [
      {
        id: 'onb_lena0001',
        serverId: null,
        name: 'lena-pi',
        friendId: 'fr_lena0001',
        friendName: 'Lena',
        state: 'waiting',
        online: false,
      },
      {
        id: 'fsv_max00001',
        serverId: 'srv_maxbox01',
        name: 'max-box',
        friendId: 'fr_max00001',
        friendName: 'Max',
        state: 'connected',
        online: true,
      },
      {
        id: 'fsv_tom00001',
        serverId: 'srv_tombox01',
        name: 'tom-nas',
        friendId: 'fr_tom00001',
        friendName: 'Tom',
        state: 'connected',
        online: false,
      },
    ],
    acl: 'missing',
    snippet: '"grants": [{ "src": ["tag:nookbase-friend"], "dst": ["100.64.0.1"], "ip": ["443"] }]',
    ...over,
  });
  const tile = (o: FriendServerOverview): string =>
    html(<FriendServersTile onRemove={() => {}} />, (qc) => qc.setQueryData(friendServersKey, o));

  it('missing rule: set button, snippet to copy and "I pasted it"; rows with state', () => {
    const out = tile(overview());
    expect(out).toContain('Server von Freunden');
    expect(out).toContain('tag:nookbase-friend');
    expect(out).toContain('darf nur Nookbase erreichen (Port 443)');
    expect(out).toContain('Tailnet-Regel setzen');
    expect(out).toContain('<details');
    expect(out).toContain('Habe ich eingefügt');
    expect(out).toContain('tag:nookbase-friend&quot;], &quot;dst&quot;');
    expect(out.match(/data-testid="friend-server"/g)).toHaveLength(3);
    expect(out).toContain('von Lena · wartet auf Installation');
    expect(out).toContain('WARTET');
    // Shape and text, never colour alone.
    expect(out).toContain('hz-status-ok');
    expect(out).toContain('>UP<');
    expect(out).toContain('>OFF<');
    expect(out).toContain('aria-label="Server max-box von Max entfernen"');
  });

  it('ready and no Tailscale', () => {
    const ready = tile(overview({ acl: 'ready', servers: [] }));
    expect(ready).toContain('Tailnet-Regel gesetzt');
    expect(ready).not.toContain('Tailnet-Regel setzen');
    expect(ready).toContain('Noch hat kein Freund einen Server verbunden.');
    const none = tile(overview({ acl: 'no_tailscale', snippet: null }));
    expect(none).toContain('Tailscale ist nicht verbunden');
    expect(none).toContain('href="/settings#tailscale"');
    expect(none).not.toContain('Tailnet-Regel setzen');
  });

  it('remove asks first', () => {
    const s = overview().servers[1];
    if (!s) throw new Error('no server');
    const dialog = html(
      <AccountConfirm
        confirm={{ kind: 'serverRemove', server: s }}
        onClose={() => {}}
        onLink={() => {}}
      />,
    );
    expect(dialog).toContain('Server max-box entfernen?');
    expect(dialog).toContain('hz-btn-danger');
  });

  it('calls list, acl (step-up retried, 409 message) and remove endpoints', async () => {
    const onStepUp = vi.fn(() => Promise.resolve(true));
    reset = configureApi({ onStepUp });
    const ok = overview({ acl: 'ready' });
    const fetchMock = mockFetch(
      json(200, overview()),
      json(403, { ok: false, error: 'step_up_required' }),
      json(200, ok),
      json(200, ok),
      json(200, ok),
      json(200, ok),
    );
    expect((await fetchFriendServers()).acl).toBe('missing');
    expect((await setFriendServerAcl('auto')).acl).toBe('ready');
    expect(onStepUp).toHaveBeenCalledOnce();
    await setFriendServerAcl('manual');
    const [waiting, connected] = overview().servers;
    if (!waiting || !connected) throw new Error('no servers');
    await removeFriendServer(waiting);
    await removeFriendServer(connected);
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1]?.method ?? 'GET'])).toEqual([
      ['/api/accounts/servers', 'GET'],
      ['/api/accounts/servers/acl', 'POST'],
      ['/api/accounts/servers/acl', 'POST'],
      ['/api/accounts/servers/acl', 'POST'],
      ['/api/accounts/servers/onb_lena0001', 'DELETE'],
      ['/api/accounts/servers/srv_maxbox01', 'DELETE'],
    ]);
    expect(bodyOf(fetchMock, 2)).toEqual({ mode: 'auto' });
    expect(bodyOf(fetchMock, 3)).toEqual({ mode: 'manual' });
    // A 409 keeps its German reason for the page.
    mockFetch(
      json(409, {
        ok: false,
        error: 'conflict',
        message: 'Adresse der Zentrale im Tailnet unbekannt',
      }),
    );
    const err: unknown = await setFriendServerAcl('auto').catch((e: unknown) => e);
    expect(errorText(err)).toBe('Adresse der Zentrale im Tailnet unbekannt');
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Friend, Role } from '@hz/shared';
import { configureApi } from '../../lib/api.js';
import {
  accountLine,
  accountState,
  accountSub,
  deleteAccount,
  disableFriend,
  draftOfRole,
  emptyRoleDraft,
  enableFriend,
  logoutFriend,
  printChoiceOf,
  printOf,
  resetFriendLogin,
  rolesKey,
  setFriendAccess,
  validateRole,
} from '../../lib/accounts.js';
import { friendsKey } from '../../lib/friends.js';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { bodyOf, json, mockFetch } from '../../test-m14.js';
import {
  AccountConfirm,
  AccountRow,
  AccountsPage,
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
    members: 1,
  },
  {
    id: 'lan-party',
    name: 'LAN-Party',
    builtin: false,
    gamePerms: ['power'],
    print: true,
    create: null,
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
    const out = html(<AccountRow friend={f} roles={roles} onConfirm={() => {}} />);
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

  it('speaks English', () => {
    resetLanguageForTests('en');
    expect(accountLine(friend(), roles)).toBe('login lena · role Friend');
    expect(accountState(friend({}, { disabled: true }), NOW).tag).toBe('LOCKED');
  });
});

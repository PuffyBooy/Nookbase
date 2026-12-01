import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AdminFriendCreateRequest, Friend } from '@hz/shared';
import { bodyOf, json, mockFetch } from '../../test-m14.js';
import { configureApi } from '../../lib/api.js';
import {
  connectAddressError,
  createFriend,
  decideCreateRequest,
  draftOfFriend,
  emptyFriendDraft,
  emptyQuotaDraft,
  friendQuotaText,
  ownGameIds,
  PIN_FOR_CREATE,
  sortCreateRequests,
  validateFriend,
  validateFriendUpdate,
  type FriendDraft,
} from '../../lib/friends.js';
import { game, ingress } from '../../test-fixtures.js';
import { ConnectFields, CreateQuotaFields, toggleId } from './FriendCreateParts.js';
import { GrantsFieldset } from './FriendsPage.js';

/* M26b: friends may create own game servers (invite/edit dialog and approvals). */

let reset: (() => void) | undefined;
afterEach(() => {
  reset?.();
  reset = undefined;
  vi.unstubAllGlobals();
});

const withCreate = (over: Partial<FriendDraft> = {}): FriendDraft => ({
  ...emptyFriendDraft(),
  name: 'Lena',
  canCreate: true,
  pin: '1234',
  quota: {
    ...emptyQuotaDraft(),
    templateIds: ['minecraft-java'],
    serverIds: ['srv_heim0001', 'srv_cloud001'],
  },
  ...over,
});

const request: AdminFriendCreateRequest = {
  id: 'req_abcdefgh',
  friendId: 'fr_abcdefgh',
  friendName: 'Lena',
  templateId: 'minecraft-java',
  templateName: 'Minecraft Java',
  name: 'lenas-welt',
  memoryGb: 2,
  state: 'pending',
  createdAt: '2026-11-30T10:00:00.000Z',
  decidedAt: null,
  gameId: null,
  serverName: null,
  reason: null,
};

const quota: NonNullable<Friend['create']> = {
  maxServers: 1,
  maxRamGb: 4,
  templateIds: ['minecraft-java'],
  serverIds: ['srv_heim0001'],
  approval: 'confirm',
  connect: { address: '', ingressServerId: null, portForward: false },
};

const friend: Friend = {
  id: 'fr_abcdefgh',
  name: 'Lena',
  discordId: null,
  hasPin: true,
  state: 'active',
  autoWhitelist: false,
  minecraftName: null,
  grants: [],
  create: quota,
  account: {
    username: null,
    roleId: null,
    print: null,
    disabled: false,
    sessions: 0,
    lastLoginAt: null,
    loginLockedUntil: null,
  },
  expiresAt: null,
  revokedAt: null,
  lastUsedAt: null,
  lockedUntil: null,
  createdAt: '2026-11-30T09:00:00.000Z',
};

describe('invite with "Darf Server erstellen"', () => {
  it('sends create and allows empty grants', async () => {
    const { errors, body } = validateFriend(withCreate());
    expect(errors).toEqual({});
    expect(body).toEqual({
      name: 'Lena',
      expires: '30d',
      autoWhitelist: false,
      grants: [],
      pin: '1234',
      create: {
        maxServers: 1,
        maxRamGb: 4,
        templateIds: ['minecraft-java'],
        serverIds: ['srv_heim0001', 'srv_cloud001'],
        approval: 'confirm',
        connect: { address: '', ingressServerId: null, portForward: false },
      },
    });
    const fetchMock = mockFetch(json(403, { ok: false, error: 'step_up_required' }));
    if (!body) throw new Error('no body');
    await createFriend(body).catch(() => undefined);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/friends');
    expect(bodyOf(fetchMock, 0)).toMatchObject({ grants: [], create: { maxRamGb: 4 } });
  });

  it('requires a PIN while the toggle is on', () => {
    expect(validateFriend(withCreate({ pin: '' })).errors.pin).toBe('PIN eingeben: 4 Ziffern.');
    expect(validateFriend(withCreate({ pin: '' })).body).toBeNull();
    // Off: PIN optional again, but a game is needed.
    const off = validateFriend(withCreate({ canCreate: false, pin: '' }));
    expect(off.errors.pin).toBeUndefined();
    expect(off.errors.grants).toMatch(/Mindestens einen Gameserver/);
  });

  it('checks the quota: games, servers, RAM', () => {
    const { errors } = validateFriend(
      withCreate({ quota: { ...emptyQuotaDraft(), maxRamGb: '0' } }),
    );
    expect(errors).toMatchObject({
      maxRamGb: 'Ganze Zahl von 1 bis 64.',
      templateIds: 'Mindestens ein Spiel wählen.',
      serverIds: 'Mindestens einen Server wählen.',
    });
  });

  it('keeps the server order as ticked', () => {
    expect(toggleId(['b'], 'a', true)).toEqual(['b', 'a']);
    expect(toggleId(['b', 'a'], 'b', false)).toEqual(['a']);
  });

  it('shows the quota block only while on, with the PIN rule', () => {
    const html = (on: boolean): string =>
      renderToStaticMarkup(
        <CreateQuotaFields
          canCreate={on}
          quota={withCreate().quota}
          errors={{}}
          templates={[]}
          servers={[]}
          onToggle={() => undefined}
          onQuota={() => undefined}
        />,
      );
    expect(html(false)).toContain('Darf Server erstellen');
    expect(html(false)).toContain('braucht eine PIN');
    expect(html(false)).not.toContain('Höchstens Server');
    expect(html(true)).toContain('Höchstens Server');
    expect(html(true)).toContain('Ich bestätige jeden neuen Server');
  });
});

describe('connect: how players reach friend servers', () => {
  it('ingress wins over address and port forward', () => {
    const d = withCreate();
    const viaIngress = validateFriend({
      ...d,
      quota: {
        ...d.quota,
        ingressServerId: 'srv-oracle1',
        address: 'x.example.at',
        portForward: true,
      },
    });
    expect(viaIngress.body?.create?.connect).toEqual({
      address: '',
      ingressServerId: 'srv-oracle1',
      portForward: false,
    });
    expect(viaIngress.body?.create?.approval).toBe('confirm');
    const pf = { ...d, quota: { ...d.quota, address: ' spiele.example.at ', portForward: true } };
    expect(validateFriend(pf, true).body?.create?.connect).toEqual({
      address: 'spiele.example.at',
      ingressServerId: null,
      portForward: true,
    });
  });

  it('port forward only with module fritzbox and an address; forces confirm', () => {
    const d = withCreate();
    const auto = { ...d.quota, approval: 'auto' as const, portForward: true };
    // Module off: no port forward, "Sofort" stays.
    const off = validateFriend({ ...d, quota: { ...auto, address: 'spiele.example.at' } }, false);
    expect(off.body?.create?.connect.portForward).toBe(false);
    expect(off.body?.create?.approval).toBe('auto');
    // No address: no port forward.
    const noAddr = validateFriend({ ...d, quota: auto }, true);
    expect(noAddr.body?.create?.connect.portForward).toBe(false);
    expect(noAddr.body?.create?.approval).toBe('auto');
    // Module on and address: port forward, approval forced to confirm.
    const on = validateFriend({ ...d, quota: { ...auto, address: 'spiele.example.at' } }, true);
    expect(on.body?.create?.connect.portForward).toBe(true);
    expect(on.body?.create?.approval).toBe('confirm');
  });

  it('Freigabe "Sofort" is disabled with an ingress', () => {
    const html = (ingressServerId: string): string =>
      renderToStaticMarkup(
        <CreateQuotaFields
          canCreate
          quota={{ ...withCreate().quota, approval: 'auto', ingressServerId }}
          errors={{}}
          templates={[]}
          servers={[]}
          ingresses={[ingress()]}
          onToggle={() => undefined}
          onQuota={() => undefined}
        />,
      );
    expect(html('srv-oracle1')).toContain('<option value="auto" disabled="">');
    expect(html('srv-oracle1')).toContain('bestätigst du jeden neuen Server selbst');
    expect(html('')).not.toContain('<option value="auto" disabled="">');
  });

  it('rejects tailnet and odd addresses', () => {
    expect(connectAddressError('')).toBeNull();
    expect(connectAddressError('203.0.113.7')).toBeNull();
    expect(connectAddressError('box.tail1234.ts.net')).toMatch(/Keine Tailnet-Adresse/);
    expect(connectAddressError('100.101.1.2')).toMatch(/Keine Tailnet-Adresse/);
    expect(connectAddressError('http://x')).toMatch(/Nur ein Name/);
    for (const home of [
      '192.168.1.10',
      '10.0.0.5',
      '172.20.1.1',
      '127.0.0.1',
      '169.254.3.4',
      '0.0.0.0',
      'nas.local',
      'box.lan',
      'srv.internal',
      'fritz.home.arpa',
      'localhost',
    ]) {
      expect(connectAddressError(home)).toMatch(/Keine Heimnetz-Adresse/);
    }
    expect(connectAddressError('minecraft')).toMatch(/Ganzer Name/);
    expect(connectAddressError('172.32.0.1')).toBeNull();
    expect(connectAddressError('spiele.example.at.')).toMatch(/Nur ein Name/);
    const d = withCreate();
    expect(
      validateFriend({ ...d, quota: { ...d.quota, address: 'a.ts.net' } }).errors.address,
    ).toBeDefined();
  });

  it('edit keeps the connect settings', () => {
    const f = {
      ...friend,
      create: {
        ...quota,
        connect: { address: 'spiele.example.at', ingressServerId: null, portForward: true },
      },
    };
    expect(validateFriendUpdate(draftOfFriend(f), true, true).body?.create?.connect).toEqual(
      f.create.connect,
    );
  });

  it('fields: ingress select, address, FRITZ!Box only with the module', () => {
    const html = (fritzbox: boolean, ingressServerId = ''): string =>
      renderToStaticMarkup(
        <ConnectFields
          quota={{ ...withCreate().quota, ingressServerId }}
          errors={{}}
          ingresses={[
            ingress(),
            ingress({ serverId: 'srv-off00001', serverName: 'aus', enabled: false }),
          ]}
          fritzbox={fritzbox}
          onQuota={() => undefined}
        />,
      );
    expect(html(false)).toContain('So verbinden sich Spieler');
    expect(html(false)).toContain('oracle-a1 · 203.0.113.7 · Ports 25565–25600');
    expect(html(false)).not.toContain('>aus');
    expect(html(false)).toContain('Adresse (optional)');
    expect(html(false)).not.toContain('FRITZ!Box');
    expect(html(true)).toContain('Ports am Router öffnen (FRITZ!Box)');
    // Without an address the checkbox is disabled, with a hint.
    expect(html(true)).toContain('Portfreigabe geht nur mit einer Adresse oben.');
    expect(html(true)).toMatch(/type="checkbox" disabled=""/);
    expect(html(true, 'srv-oracle1')).not.toContain('Adresse (optional)');
  });
});

describe('edit friend', () => {
  it('switching it off sends create: null', () => {
    const d = draftOfFriend(friend);
    expect(d.canCreate).toBe(true);
    // No game and no create right is fine now: the role decides what the account may do.
    expect(validateFriendUpdate({ ...d, canCreate: false }, true).body).toMatchObject({
      grants: [],
      create: null,
    });
    const withGame = { ...d, canCreate: false, grants: { game_abcdefgh: ['power' as const] } };
    expect(validateFriendUpdate(withGame, true).body).toEqual({
      autoWhitelist: false,
      grants: [{ gameId: 'game_abcdefgh', perms: ['power'] }],
      create: null,
    });
  });

  it('turning it on needs a PIN the friend already has', () => {
    expect(validateFriendUpdate(draftOfFriend(friend), false).errors.pin).toBe(PIN_FOR_CREATE);
    expect(validateFriendUpdate(draftOfFriend(friend), true).body?.create).toEqual(friend.create);
  });

  it('quota text on the friend row', () => {
    expect(friendQuotaText(quota)).toBe('Darf erstellen: 1 Server, 4 GB · du bestätigst');
  });
});

describe('own servers in the edit dialog', () => {
  it('finds the approved requests of this friend', () => {
    const own = ownGameIds(
      [
        { ...request, state: 'approved', gameId: 'game_own00001' },
        { ...request, state: 'approved', gameId: 'game_other001', friendId: 'fr_other001' },
        { ...request, state: 'failed', gameId: 'game_fail0001' },
        request,
      ],
      'fr_abcdefgh',
    );
    expect([...own]).toEqual(['game_own00001']);
  });

  it('shows an own server locked, with its rights as text only', () => {
    const html = renderToStaticMarkup(
      <GrantsFieldset
        games={[
          game({ id: 'game_own00001', name: 'lenas-welt' }),
          game({ id: 'game_abcdefgh', name: 'survival' }),
        ]}
        grants={{ game_own00001: ['power', 'restart'] }}
        optional
        own={new Set(['game_own00001'])}
        error={undefined}
        onGrant={() => undefined}
      />,
    );
    const own = html.slice(html.indexOf('data-testid="own-grant"'), html.indexOf('survival'));
    expect(own).toContain('eigener Server');
    expect(own).toMatch(
      /role="switch"[^>]*aria-checked="true"[^>]*disabled=""|disabled=""[^>]*aria-checked="true"/,
    );
    // Rights are not editable: no per-right switches for the own server.
    expect(own.match(/role="switch"/g)).toHaveLength(1);
  });
});

describe('server requests', () => {
  it('approve calls the route with step-up', async () => {
    const onStepUp = vi.fn(() => Promise.resolve(true));
    reset = configureApi({ onStepUp });
    const fetchMock = mockFetch(
      json(403, { ok: false, error: 'step_up_required' }),
      json(200, { request: { ...request, state: 'approved', serverName: 'heimserver' } }),
    );
    const res = await decideCreateRequest('req_abcdefgh', 'approve');
    expect(onStepUp).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/friends/create-requests/req_abcdefgh/approve');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(res.state).toBe('approved');
  });

  it('reject calls its route', async () => {
    const fetchMock = mockFetch(json(200, { request: { ...request, state: 'rejected' } }));
    await decideCreateRequest('req_abcdefgh', 'reject');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/friends/create-requests/req_abcdefgh/reject');
  });

  it('lists pending first, then newest', () => {
    const old = { ...request, id: 'req_old00000', state: 'approved' as const };
    const newer = {
      ...request,
      id: 'req_new00000',
      state: 'rejected' as const,
      createdAt: '2026-11-30T11:00:00.000Z',
    };
    expect(sortCreateRequests([old, newer, request]).map((r) => r.id)).toEqual([
      'req_abcdefgh',
      'req_new00000',
      'req_old00000',
    ]);
  });
});

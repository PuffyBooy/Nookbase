import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { Invite } from '@hz/shared';
import {
  DOOR_HINT,
  emptyInviteDraft,
  inviteActive,
  inviteState,
  inviteSub,
  validateInvite,
} from '../../lib/invites.js';
import { InvitesTile } from './InvitesTile.js';

/* M39 Teil 2: invitation links on the page Freunde (form and texts). */

const base: Invite = {
  id: 'inv_abcdefgh',
  kind: 'door',
  label: 'Oma',
  target: 'Haustür',
  roleId: null,
  perms: [],
  state: 'redeemed',
  createdAt: '2026-11-30T10:00:00.000Z',
  expiresAt: '2026-11-30T14:00:00.000Z',
  access: null,
  redeemedAt: null,
  friend: null,
  revokedAt: null,
  opens: 2,
  windowUntil: '2026-11-30T10:05:00.000Z',
};

describe('invite form', () => {
  it('builds the request per kind', () => {
    // Default: a sign-up link with the role friend, nothing else.
    expect(validateInvite({ ...emptyInviteDraft(), label: 'Lena' }).body).toEqual({
      kind: 'account',
      label: 'Lena',
      expires: '7d',
      roleId: 'friend',
    });
    const d = {
      ...emptyInviteDraft(),
      kind: 'game' as const,
      label: 'Lena',
      gameId: 'game_abcdef',
      perms: ['wish', 'power'] as const,
    };
    // Without the exception the role decides: no rights in the request.
    expect(validateInvite({ ...d, perms: [...d.perms] }).body).toEqual({
      kind: 'game',
      label: 'Lena',
      expires: '7d',
      access: '30d',
      roleId: 'friend',
      gameId: 'game_abcdef',
    });
    expect(
      validateInvite({ ...d, perms: [...d.perms], except: true, roleId: 'guest' }).body,
    ).toMatchObject({ roleId: 'guest', perms: ['power', 'wish'] });
    expect(
      validateInvite({ ...emptyInviteDraft(), kind: 'door', label: 'Oma', hours: '99' }).body,
    ).toEqual({
      kind: 'door',
      label: 'Oma',
      hours: 24,
    });
    expect(
      validateInvite({ ...emptyInviteDraft(), kind: 'print', label: 'Max' }).body,
    ).toMatchObject({
      kind: 'print',
    });
  });

  it('errors: name, target, rights', () => {
    expect(validateInvite(emptyInviteDraft()).errors).toEqual({
      label: 'Für wen? Namen eingeben.',
    });
    expect(validateInvite({ ...emptyInviteDraft(), kind: 'game' }).errors).toMatchObject({
      label: 'Für wen? Namen eingeben.',
      target: 'Gameserver wählen.',
    });
    const game = {
      ...emptyInviteDraft(),
      kind: 'game' as const,
      label: 'Lena',
      gameId: 'g_abcdefgh',
    };
    expect(validateInvite({ ...game, perms: [] }).errors.perms).toBeUndefined();
    expect(validateInvite({ ...game, perms: [], except: true }).errors.perms).toBe(
      'Mindestens ein Recht wählen.',
    );
    expect(
      validateInvite({ ...emptyInviteDraft(), kind: 'project', label: 'Lena' }).errors.target,
    ).toBe('Projekt wählen.');
  });
});

describe('invite texts', () => {
  it('state with form and text, door opens counted', () => {
    expect(inviteState(base).tag).toBe('BENUTZT');
    expect(inviteSub(base)).toBe('Haustür (Gast-Link): Haustür · 2× geöffnet');
    expect(inviteActive(base)).toBe(true);
    expect(inviteState({ ...base, state: 'used' }).tag).toBe('VERBRAUCHT');
    const reg = { ...base, kind: 'account' as const, target: 'Freund', roleId: 'friend' };
    expect(inviteSub(reg)).toBe('Konto (Registrierungslink): Freund');
    expect(inviteState({ ...reg, state: 'used', friend: 'Lena' })).toMatchObject({
      tag: 'EINGELÖST',
      when: 'von Lena',
    });
    expect(inviteActive({ ...base, state: 'revoked' })).toBe(false);
    expect(inviteState({ ...base, kind: 'game', state: 'redeemed', friend: 'Lena' }).when).toBe(
      'von Lena',
    );
  });
});

describe('invites tile', () => {
  it('is called Einladungen (ROADMAP), the door hint names the camera condition', () => {
    const out = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <InvitesTile games={[]} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(out).toContain('Einladungen');
    expect(out).not.toContain('Einladungslinks');
    expect(DOOR_HINT).toContain('mit Bild, wenn eine Kamera eingestellt ist');
    expect(DOOR_HINT).not.toContain('Push mit Bild');
  });
});

import { describe, expect, it } from 'vitest';
import { doorFailure, doorStateText, doorTokenFromPath, isDoorGuestState } from './door-logic.js';
import { tokenFromPath } from './logic.js';
import {
  inviteFailure,
  inviteRole,
  inviteTerms,
  inviteTokenFromPath,
  inviteTokenFromText,
  inviteWhat,
  isInviteAccepted,
  isInviteInfo,
  personError,
  type InviteInfo,
} from './portal-logic.js';

/* M39 Teil 2: invitation page, redeeming on the portal, guest door page. */

const T = 'T'.repeat(43);

describe('paths', () => {
  it('each page takes only its own path', () => {
    expect(inviteTokenFromPath(`/s/e/${T}`)).toBe(T);
    expect(inviteTokenFromPath(`/s/${T}`)).toBeNull();
    expect(doorTokenFromPath(`/s/d/${T}`)).toBe(T);
    expect(doorTokenFromPath(`/s/e/${T}`)).toBeNull();
    expect(doorTokenFromPath(`/s/d/${T}x`)).toBeNull();
    expect(tokenFromPath(`/s/d/${T}`)).toBeNull();
    expect(tokenFromPath(`/s/e/${T}`)).toBeNull();
  });

  it('a pasted invitation: whole link or token, never a friend or door link', () => {
    expect(inviteTokenFromText(`https://hz-share.example.ts.net/s/e/${T}`)).toBe(T);
    expect(inviteTokenFromText(`  ${T} `)).toBe(T);
    expect(inviteTokenFromText(`https://x.org/s/${T}`)).toBeNull();
    expect(inviteTokenFromText(`https://x.org/s/d/${T}`)).toBeNull();
    expect(inviteTokenFromText('hallo')).toBeNull();
  });
});

const info: InviteInfo = {
  kind: 'game',
  label: 'Lena',
  target: 'survival',
  perms: ['power', 'wish'],
  expiresAt: '2026-12-01T10:00:00.000Z',
  access: '30d',
  roleId: null,
  role: null,
};

describe('invitation', () => {
  it('guards', () => {
    expect(isInviteInfo(info)).toBe(true);
    expect(isInviteInfo({ ...info, kind: 'door' })).toBe(false);
    expect(isInviteInfo({ ...info, perms: ['admin'] })).toBe(false);
    expect(isInviteInfo({ ...info, access: 'forever' })).toBe(false);
    expect(isInviteInfo({ ...info, kind: 'account', role: 'Freund' })).toBe(true);
    expect(isInviteInfo({ ...info, role: 7 })).toBe(false);
    expect(isInviteAccepted({ token: T })).toBe(true);
    expect(isInviteAccepted({ token: 'short' })).toBe(false);
  });

  it('texts', () => {
    expect(inviteWhat(info)).toBe('Gameserver survival: Starten und Stoppen · Wünsche');
    expect(inviteWhat({ ...info, kind: 'print', perms: [] })).toContain('3D-Drucker');
    expect(inviteTerms(info)).toContain('Das Recht gilt für 30 Tage.');
    expect(inviteTerms({ ...info, access: 'never' })).toContain('ohne Ende');
    const reg: InviteInfo = {
      ...info,
      kind: 'account',
      perms: [],
      roleId: 'friend',
      role: 'Freund',
    };
    expect(inviteRole({ ...reg, roleId: 'crew', role: 'Crew' })).toBe(
      'Deine Rolle: Crew. Sie legt fest, was du darfst.',
    );
    expect(inviteWhat(reg)).toContain('eigenes Konto');
    expect(inviteRole(reg)).toBe('Deine Rolle: Freund. Sie legt fest, was du darfst.');
    expect(inviteRole(info)).toBeNull();
    expect(inviteTerms(reg)).toMatch(/^Einmal nutzbar, bis /);
    expect(personError('')).toBe('Name eingeben.');
    expect(personError('<b>')).not.toBeNull();
    expect(personError('Lena B.')).toBeNull();
    expect(inviteFailure({ status: 410, error: 'expired' }).final).toBe(true);
    expect(inviteFailure({ status: 429, error: 'rate_limited' }).final).toBe(false);
  });
});

describe('guest door page', () => {
  const ready = {
    state: 'ready',
    expiresAt: '2026-12-01T10:00:00.000Z',
    windowUntil: null,
    openedAt: null,
  } as const;

  it('guard refuses anything that is not the guest state', () => {
    expect(isDoorGuestState(ready)).toBe(true);
    expect(isDoorGuestState({ ...ready, state: 'open' })).toBe(false);
    expect(isDoorGuestState({ ...ready, windowUntil: 5 })).toBe(false);
  });

  it('texts and failures', () => {
    expect(doorStateText(ready)).toContain('Gilt einmal');
    expect(
      doorStateText({
        ...ready,
        state: 'window',
        windowUntil: '2026-12-01T09:05:00.000Z',
        openedAt: '2026-12-01T09:00:00.000Z',
      }),
    ).toContain('noch einmal drücken');
    expect(doorFailure({ status: 410, error: 'expired' })).toMatchObject({
      final: true,
      title: 'Dieser Link gilt nicht mehr.',
    });
    expect(doorFailure({ status: 429, error: 'rate_limited', retryAfter: 7 }).text).toBe(
      'Noch einmal in 7 s.',
    );
  });
});

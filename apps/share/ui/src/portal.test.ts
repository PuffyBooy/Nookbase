import { describe, expect, it } from 'vitest';
import {
  canStart,
  hasMore,
  isFriendPortal,
  quotaText,
  rightsText,
  safeProjectUrl,
  untilText,
  type FriendPortal,
  type PortalGame,
} from './portal-logic.js';

/* M38 Freunde-Portal: pure logic of the friend's page. */

const game: PortalGame = {
  key: 'Grant_key-0001',
  perms: ['power'],
  whitelist: 'none',
  own: false,
  game: {
    name: 'survival',
    game: 'Minecraft Java',
    version: null,
    status: 'off',
    statusText: 'Gestoppt',
    address: null,
    players: null,
    whitelist: true,
    sleeping: false,
  },
};

const portal: FriendPortal = {
  person: 'Max',
  account: { username: null, roleId: null, role: null, servers: 0 },
  expiresAt: null,
  minecraftName: null,
  games: [game],
  quota: null,
  print: {
    available: true,
    perWeek: 3,
    usedThisWeek: 1,
    canUpload: false,
    own: false,
    jobs: [],
  },
  projects: [{ name: 'blog', status: 'up', statusText: 'Läuft', url: null, expiresAt: null }],
  invitations: [
    {
      kind: 'print',
      target: '3D-Drucker',
      redeemedAt: '2026-11-30T10:00:00.000Z',
      expiresAt: null,
      active: true,
    },
  ],
};

describe('portal guard', () => {
  it('accepts the portal and refuses junk', () => {
    expect(isFriendPortal(portal)).toBe(true);
    expect(isFriendPortal({ ...portal, print: null })).toBe(true);
    expect(isFriendPortal({ ...portal, projects: undefined })).toBe(false);
    expect(isFriendPortal({ ...portal, print: { ...portal.print, own: 'yes' } })).toBe(false);
    expect(
      isFriendPortal({ ...portal, projects: [{ ...portal.projects[0], status: 'great' }] }),
    ).toBe(false);
    expect(
      isFriendPortal({
        ...portal,
        projects: [{ ...portal.projects[0], url: 'javascript:alert(1)' }],
      }),
    ).toBe(false);
    expect(
      isFriendPortal({ ...portal, invitations: [{ ...portal.invitations[0], kind: 'door' }] }),
    ).toBe(false);
  });

  it('only plain https project links', () => {
    expect(safeProjectUrl('https://blog.example.org/')).toBe('https://blog.example.org/');
    for (const bad of [
      'http://blog.example.org',
      'javascript:alert(1)',
      'https://user:pw@x.org',
      'data:text/html,x',
    ]) {
      expect(safeProjectUrl(bad), bad).toBeNull();
    }
  });
});

describe('portal texts', () => {
  it('rights, start button, more', () => {
    expect(rightsText(['power', 'console_read', 'console_write', 'wish'])).toBe(
      'Starten und Stoppen · Konsole · Wünsche',
    );
    expect(rightsText([])).toBe('Nur ansehen');
    expect(canStart(game)).toBe(true);
    expect(canStart({ ...game, game: { ...game.game, status: 'ok' } })).toBe(false);
    expect(canStart({ ...game, perms: ['restart'] })).toBe(false);
    expect(canStart({ ...game, game: { ...game.game, status: 'off', sleeping: true } })).toBe(true);
    expect(hasMore(game)).toBe(false);
    expect(hasMore({ ...game, perms: ['power', 'wish'] })).toBe(true);
  });

  it('quota and until', () => {
    expect(quotaText(portal.print as NonNullable<FriendPortal['print']>)).toBe(
      'Diese Woche 1 von 3 Aufträgen.',
    );
    expect(
      quotaText({ ...(portal.print as NonNullable<FriendPortal['print']>), available: false }),
    ).toBe('Der 3D-Drucker nimmt gerade keine Aufträge an.');
    expect(untilText(null, true)).toBe('ohne Ende');
    expect(untilText('2026-12-01T10:00:00.000Z', false)).toBe('beendet');
  });
});

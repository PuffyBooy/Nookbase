import { describe, expect, it } from 'vitest';
import {
  canAddPlayers,
  inviteShareText,
  isFriendPortal,
  portalQuotaText,
  type FriendPortal,
  type PortalGame,
} from './portal-logic.js';
import { encodeQr as webEncodeQr } from '../../../web/src/lib/qr.js';
import { encodeQr, qrPath } from './qr.js';

/* M26c: own servers on the friend portal (address, QR, invite players, quota line). */

const own: PortalGame = {
  key: 'Grant_key-0002',
  perms: ['power', 'restart', 'console_read', 'whitelist', 'world_download'],
  whitelist: 'none',
  own: true,
  game: {
    name: 'lenas-welt',
    game: 'Minecraft',
    version: '1.21.4',
    status: 'ok',
    statusText: 'Läuft',
    address: 'spiele.example.at:25565',
    players: null,
    whitelist: true,
    sleeping: false,
  },
};

const portal: FriendPortal = {
  person: 'Lena',
  account: { username: null, roleId: null, role: null, servers: 0 },
  expiresAt: null,
  minecraftName: null,
  games: [own],
  quota: { maxServers: 2, usedServers: 1, maxRamGb: 4, usedRamGb: 2 },
  print: null,
  projects: [],
  invitations: [],
};

describe('portal quota line', () => {
  it('free servers and RAM with real numbers', () => {
    expect(portalQuotaText({ maxServers: 2, usedServers: 1, maxRamGb: 4, usedRamGb: 2 })).toBe(
      'Noch 1 von 2 Servern frei, 2 von 4 GB RAM frei.',
    );
    expect(portalQuotaText({ maxServers: 1, usedServers: 0, maxRamGb: 4, usedRamGb: 0 })).toBe(
      'Noch 1 von 1 Server frei, 4 von 4 GB RAM frei.',
    );
    expect(portalQuotaText({ maxServers: 2, usedServers: 2, maxRamGb: 4, usedRamGb: 4 })).toBe(
      'Kein Server mehr frei, 0 von 4 GB RAM frei.',
    );
  });

  it('guard: own flag and quota (or null)', () => {
    expect(isFriendPortal(portal)).toBe(true);
    expect(isFriendPortal({ ...portal, quota: null })).toBe(true);
    expect(isFriendPortal({ ...portal, quota: { maxServers: 'x' } })).toBe(false);
    expect(isFriendPortal({ ...portal, games: [{ ...own, own: undefined }] })).toBe(false);
  });
});

describe('invite players to an own server', () => {
  it('share text with game and address', () => {
    expect(inviteShareText(own)).toBe('Komm auf meinen Minecraft-Server: spiele.example.at:25565');
    expect(inviteShareText({ ...own, game: { ...own.game, address: null } })).toBeNull();
  });

  it('player form only on own servers with whitelist right', () => {
    expect(canAddPlayers(own)).toBe(true);
    expect(canAddPlayers({ ...own, own: false })).toBe(false);
    expect(canAddPlayers({ ...own, perms: ['power'] })).toBe(false);
    expect(canAddPlayers({ ...own, game: { ...own.game, whitelist: false } })).toBe(false);
  });
});

describe('address QR code', () => {
  it('encodes the address', () => {
    const qr = encodeQr('spiele.example.at:25565');
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules).toHaveLength(qr.size);
    // Finder pattern corner is dark; the path draws inside the 4-module quiet zone.
    expect(qr.modules[0]?.[0]).toBe(true);
    expect(qrPath(qr).startsWith('M4 4h1v1h-1z')).toBe(true);
  });

  it('is the same encoder as apps/web (kept in sync)', () => {
    for (const text of ['spiele.example.at:25565', '203.0.113.7:2456', 'x'.repeat(120)]) {
      expect(encodeQr(text)).toEqual(webEncodeQr(text));
    }
  });
});

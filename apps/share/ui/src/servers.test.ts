import { describe, expect, it } from 'vitest';
import {
  isFriendServerEnroll,
  isFriendServerList,
  serverFailure,
  serverName,
  valuesLine,
} from './servers-logic.js';

const server = {
  id: 'abcdefgh1234',
  name: 'max-pi',
  state: 'connected',
  expiresAt: null,
  status: 'ok',
  online: true,
  lastSeen: null,
  cpu: 12.4,
  ramPct: 40,
  diskPct: null,
  games: 1,
};

describe('M45 own servers on the share page', () => {
  it('checks the answers', () => {
    expect(isFriendServerList({ servers: [server], max: 1, ready: true })).toBe(true);
    expect(isFriendServerList({ servers: [{ ...server, id: '../x' }], max: 1, ready: true })).toBe(
      false,
    );
    expect(isFriendServerList({ servers: [], max: 1 })).toBe(false);
    expect(
      isFriendServerEnroll({
        id: 'abcdefgh1234',
        name: 'max-pi',
        command: 'sh -c true',
        expiresAt: '2026-12-01T18:00:00.000Z',
      }),
    ).toBe(true);
    expect(
      isFriendServerEnroll({ id: 'abcdefgh1234', name: 'x', command: '', expiresAt: 'x' }),
    ).toBe(false);
  });

  it('normalises the name like the core', () => {
    expect(serverName('  Pi-4 ')).toBe('pi-4');
    expect(serverName('-pi')).toBeNull();
    expect(serverName('pi.home')).toBeNull();
    expect(serverName('a'.repeat(25))).toBeNull();
  });

  it('has a line for each own-server error', () => {
    for (const error of [
      'limit_reached',
      'not_ready',
      'name_taken',
      'busy',
      'unavailable',
    ] as const) {
      expect(serverFailure({ status: 409, error })).toBeTruthy();
    }
    expect(serverFailure({ status: 404, error: 'not_found' })).toBeNull();
    expect(valuesLine(server)).toContain('12 %');
    expect(valuesLine(server)).toContain('–');
  });
});

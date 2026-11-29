import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  controlsFor,
  isShareStatus,
  isShareWishes,
  settingValue,
  wishError,
  wishNoteError,
} from './logic.js';

const wish = (over: Record<string, unknown> = {}) => ({
  id: 'w'.repeat(16),
  target: { kind: 'mod', projectId: 'gvQqBUqZ', title: 'Lithium' },
  label: 'Mod Lithium',
  note: '<img src=x onerror=alert(1)>',
  votes: 1,
  own: true,
  voted: false,
  state: 'open',
  reply: null,
  createdAt: '2026-11-29T10:00:00.000Z',
  ...over,
});
const wishes = (list: unknown[]) => ({
  wishes: list,
  options: { settings: [], templates: [], mods: true },
  openMax: 20,
});

describe('share page wish list (M24 extra)', () => {
  it('the wish right shows the wish list, and only with it', () => {
    const game = {
      name: 'mc',
      game: 'Minecraft',
      status: 'ok' as const,
      statusText: 'Läuft',
      version: null,
      address: null,
      players: null,
      whitelist: false,
      sleeping: false,
    };
    expect(controlsFor({ perms: ['wish'], game } as never).wish).toBe(true);
    expect(controlsFor({ perms: ['power'], game } as never).wish).toBe(false);
    expect(
      isShareStatus({
        person: 'Anna',
        perms: ['wish'],
        expiresAt: null,
        game,
        whitelistRequests: [],
      }),
    ).toBe(true);
  });

  it('checks the answer shape', () => {
    expect(isShareWishes(wishes([wish()]))).toBe(true);
    expect(isShareWishes(wishes([wish({ state: 'hacked' })]))).toBe(false);
    expect(isShareWishes(wishes([wish({ target: { kind: 'x' } })]))).toBe(false);
  });

  it('note limits and error lines', () => {
    expect(wishNoteError('x'.repeat(280))).toBeNull();
    expect(wishNoteError('x'.repeat(281))).not.toBeNull();
    expect(wishNoteError('a‮b')).not.toBeNull();
    expect(wishError({ status: 429, error: 'rate_limited' })).toContain('5 neue Wünsche');
    expect(wishError({ status: 409, error: 'busy' })).toContain('20 offene');
    expect(settingValue({ type: 'boolean' }, 'true')).toBe(true);
    expect(settingValue({ type: 'number' }, '')).toBeNull();
    expect(settingValue({ type: 'number' }, '12')).toBe(12);
  });

  it('the page has no HTML sink: friend text is always set as text', () => {
    for (const f of ['main.ts', 'dom.ts']) {
      const src = readFileSync(fileURLToPath(new URL(`./${f}`, import.meta.url)), 'utf8');
      expect(src, f).not.toMatch(
        /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser/,
      );
    }
  });
});

import type { Wish } from '@hz/shared';
import { describe, expect, it } from 'vitest';
import { countsText, ramText, recipeTooLarge } from './recipes.js';
import { planSummary, sortWishes, votesText } from './wishes.js';

const wish = (over: Partial<Wish>): Wish => ({
  id: 'w'.repeat(16),
  target: { kind: 'game', templateId: 'valheim' },
  label: 'Neues Spiel: Valheim',
  note: '',
  votes: 1,
  state: 'open',
  reply: null,
  createdAt: '2026-11-29T10:00:00.000Z',
  person: 'Anna',
  shareId: 'share-1',
  ...over,
});

describe('M24 extras helpers', () => {
  it('recipe texts', () => {
    expect(countsText({ apps: 3, games: 1, tasks: 2, selfheal: 0, priorities: 0, stacks: 0 })).toBe(
      '3 Apps · 1 Spiel · 2 Aufgaben',
    );
    expect(ramText({ ramNeedMb: 1536, ramFreeMb: 3277 })).toBe('1,5 GB RAM nötig, 3,2 GB frei');
    expect(ramText({ ramNeedMb: 1024, ramFreeMb: null })).toBe('1 GB RAM nötig');
    expect(recipeTooLarge('x'.repeat(10))).toBe(false);
    expect(recipeTooLarge('x'.repeat(600 * 1024))).toBe(true);
  });

  it('wishes: open first, then by votes', () => {
    const list = sortWishes([
      wish({ id: 'a'.repeat(16), state: 'rejected', votes: 9 }),
      wish({ id: 'b'.repeat(16), votes: 1 }),
      wish({ id: 'c'.repeat(16), votes: 4 }),
    ]);
    expect(list.map((w) => w.id[0])).toEqual(['c', 'b', 'a']);
    expect(votesText(1)).toBe('1 Stimme');
    expect(votesText(3)).toBe('3 Stimmen');
  });

  it('modpack summary', () => {
    expect(planSummary({ mods: [], totalBytes: 0 })).toMatch(/^0 Mods · /);
  });
});

import type { CatalogEntry } from '@hz/shared';
import { describe, expect, it } from 'vitest';
import { coverColors } from '../../components/GameCover.js';
import { filterCatalog } from './CatalogGrid.js';

const entry = (over: Partial<CatalogEntry>): CatalogEntry =>
  ({
    id: 'valheim',
    name: 'Valheim',
    summary: 'Wikinger-Survival',
    players: 10,
    ramRecommendedGb: 4,
    runsOn: ['heimserver'],
    placements: [],
    presets: [],
    ...over,
  }) as unknown as CatalogEntry;

describe('game store', () => {
  it('searches name and summary, case-insensitive', () => {
    const list = [entry({}), entry({ id: 'rust', name: 'Rust', summary: 'Hartes PvP' })];
    expect(filterCatalog(list, 'wiKinger', false).map((e) => e.id)).toEqual(['valheim']);
    expect(filterCatalog(list, 'rust', false).map((e) => e.id)).toEqual(['rust']);
    expect(filterCatalog(list, '  ', false)).toHaveLength(2);
  });

  it('gives every game stable cover colours, also unknown ones', () => {
    expect(coverColors('valheim')).toEqual(coverColors('valheim'));
    expect(coverColors('my-own-game')).toEqual(coverColors('my-own-game'));
    expect(coverColors('my-own-game')).not.toEqual(coverColors('other-game'));
  });
});

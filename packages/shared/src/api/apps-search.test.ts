import { describe, expect, it } from 'vitest';
import { filterTemplates, searchTokens, type StoreItem } from './apps-search.js';

const item = (over: Partial<StoreItem> & Pick<StoreItem, 'id' | 'name'>): StoreItem => ({
  description: '',
  category: 'werkzeuge',
  keywords: [],
  arch: ['amd64', 'arm64'],
  minRamMb: 64,
  installed: 0,
  exceptions: [],
  source: 'builtin',
  added: null,
  rank: 0,
  ...over,
});

const ITEMS: StoreItem[] = [
  item({
    id: 'vaultwarden',
    name: 'Vaultwarden',
    category: 'sicherheit',
    keywords: ['password', 'passwort', 'bitwarden'],
    rank: 1,
  }),
  item({
    id: 'jellyfin',
    name: 'Jellyfin',
    category: 'medien',
    keywords: ['film', 'media'],
    rank: 2,
  }),
  item({
    id: 'immich',
    name: 'Immich',
    category: 'medien',
    keywords: ['fotos', 'photos'],
    rank: 3,
  }),
];

const ids = (q: string) => filterTemplates(ITEMS, { q }).map((x) => x.id);

describe('store search', () => {
  it('drops filler words, but not when nothing else is left', () => {
    expect(searchTokens('password manager')).toEqual(['password']);
    expect(searchTokens('self hosted password manager for the family')).toEqual([
      'password',
      'family',
    ]);
    expect(searchTokens('manager')).toEqual(['manager']);
  });

  it('"password manager" finds Vaultwarden', () => {
    expect(ids('password manager')[0]).toBe('vaultwarden');
    expect(ids('Passwort-Manager')[0]).toBe('vaultwarden');
  });

  it('needs all tokens while some entry matches all of them', () => {
    expect(ids('medien fotos')).toEqual(['immich']);
  });

  it('falls back to entries matching at least half of the tokens, most hits first', () => {
    // No entry matches all three; Immich has two, Jellyfin one (below ceil(3/2)).
    expect(ids('medien fotos zzzzqqqq')).toEqual(['immich']);
    // Two tokens: one hit is enough; both media apps come back.
    expect(ids('medien zzzzqqqq').sort()).toEqual(['immich', 'jellyfin']);
    expect(ids('zzzzqqqq yyyyxxxx')).toEqual([]);
  });
});

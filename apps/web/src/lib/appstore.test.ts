import type { AppTemplateSummary } from '@hz/shared';
import { describe, expect, it } from 'vitest';
import {
  EMPTY_FILTER,
  applyStoreFilter,
  backupLabel,
  isDefaultFilter,
  monogram,
  ownArchs,
} from './appstore.js';

function t(over: Partial<AppTemplateSummary>): AppTemplateSummary {
  return {
    id: 'x',
    source: 'builtin',
    name: 'X',
    description: '',
    category: 'werkzeuge',
    version: '1.0',
    arch: ['amd64', 'arm64'],
    minRamMb: 128,
    installed: 0,
    keywords: [],
    related: [],
    exceptions: [],
    added: null,
    rank: 0,
    catalog: null,
    blocked: null,
    ...over,
  };
}

const list = [
  t({
    id: 'vaultwarden',
    name: 'Vaultwarden',
    category: 'sicherheit',
    keywords: ['passwort'],
    rank: 1,
  }),
  t({
    id: 'immich',
    name: 'Immich',
    category: 'medien',
    keywords: ['fotos'],
    minRamMb: 2048,
    rank: 0,
  }),
  t({ id: 'mattermost', name: 'Mattermost', category: 'kommunikation', arch: ['amd64'], rank: 2 }),
  t({
    id: 'wg-easy',
    name: 'WireGuard Easy',
    category: 'netzwerk',
    rank: 3,
    exceptions: [{ kind: 'cap_add', value: 'NET_ADMIN', reason: 'VPN' }],
    installed: 1,
  }),
];

describe('store filter', () => {
  it('searches in German and English with typos', () => {
    expect(applyStoreFilter(list, { ...EMPTY_FILTER, q: 'password' }, []).map((x) => x.id)).toEqual(
      ['vaultwarden'],
    );
    expect(applyStoreFilter(list, { ...EMPTY_FILTER, q: 'photos' }, [])[0]?.id).toBe('immich');
    expect(applyStoreFilter(list, { ...EMPTY_FILTER, q: 'vaultwardn' }, [])[0]?.id).toBe(
      'vaultwarden',
    );
  });

  it('filters by own architectures, RAM, exceptions and installed', () => {
    const ids = (f: Partial<typeof EMPTY_FILTER>, own: ('amd64' | 'arm64')[] = []) =>
      applyStoreFilter(list, { ...EMPTY_FILTER, ...f }, own).map((x) => x.id);
    expect(ids({ arch: 'own' }, ['arm64'])).not.toContain('mattermost');
    expect(ids({ arch: 'arm64' })).toEqual(['immich', 'vaultwarden', 'wg-easy']);
    expect(ids({ maxRamMb: 512 })).not.toContain('immich');
    expect(ids({ noExceptions: true })).not.toContain('wg-easy');
    expect(ids({ installed: true })).toEqual(['wg-easy']);
    expect(ids({ sort: 'name' })).toEqual(['immich', 'mattermost', 'vaultwarden', 'wg-easy']);
    expect(isDefaultFilter(EMPTY_FILTER)).toBe(true);
    expect(isDefaultFilter({ ...EMPTY_FILTER, q: 'a' })).toBe(false);
  });

  it('own architectures from the servers', () => {
    expect(ownArchs([{ arch: 'x86_64' }, { arch: 'aarch64' }, { arch: null }])).toEqual([
      'amd64',
      'arm64',
    ]);
  });

  it('monogram and backup label', () => {
    expect(monogram('Home Assistant')).toBe('HA');
    expect(monogram('n8n')).toBe('N8');
    expect(monogram('Stirling-PDF')).toBe('SP');
    expect(
      backupLabel({
        fileName: 'a-20261130-030000.tar.zst',
        sizeBytes: 8_178_892,
        createdAt: Date.UTC(2026, 10, 30, 3),
        restorable: true,
      }),
    ).toMatch(/2026.*7,8 MB/);
  });
});

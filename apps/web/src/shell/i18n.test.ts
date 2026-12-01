import { afterEach, describe, expect, it } from 'vitest';
import type { Alert, ServerSummary } from '@hz/shared';
import { componentsDict } from '../components/i18n.js';
import type { Dict } from '../i18n/dict.js';
import { resetLanguageForTests } from '../i18n/lang.js';
import { SOURCE_LABEL } from '../lib/alerts.js';
import { mountLine } from '../lib/nas.js';
import { vulnscanSentence } from '../lib/ops.js';
import { pageMetaDict, paletteDict, toastsDict } from './i18n.js';
import { pageMeta } from './pageMeta.js';
import { staticActions } from './CommandPalette.js';

afterEach(() => resetLanguageForTests('de'));

/** Dictionaries outside pages/*, not covered by the glob in i18n/i18n.test.ts. */
const DICTS: Record<string, Dict<string>> = {
  componentsDict,
  pageMetaDict,
  paletteDict,
  toastsDict,
};

describe('shell and component dictionaries (M42 part 2)', () => {
  it('have the same keys and placeholders in en and de, and no empty text', () => {
    const vars = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort();
    for (const [name, d] of Object.entries(DICTS)) {
      const en = d.en as Record<string, string>;
      const de = d.de as Record<string, string>;
      expect(Object.keys(de).sort(), name).toEqual(Object.keys(en).sort());
      for (const k of Object.keys(en)) {
        expect(en[k]?.trim(), `${name}.en.${k}`).not.toBe('');
        expect(de[k]?.trim(), `${name}.de.${k}`).not.toBe('');
        expect(vars(de[k] ?? ''), `${name}.${k}`).toEqual(vars(en[k] ?? ''));
      }
    }
  });

  it('page headers follow the language', () => {
    const alerts = [
      { id: 'a1', state: 'open', serverId: null } as unknown as Alert,
      { id: 'a2', state: 'open', serverId: null } as unknown as Alert,
    ];
    const servers: ServerSummary[] = [];
    expect(pageMeta('/alerts', { servers, alerts }).title.em).toBe('2 offene Meldungen');
    resetLanguageForTests('en');
    expect(pageMeta('/alerts', { servers, alerts }).title.em).toBe('2 open alerts');
    expect(pageMeta('/alerts', { servers, alerts: [] }).title.rest).toBe('No open alerts.');
    expect(pageMeta('/nowhere').title.rest).toBe('Page not found.');
  });

  it('palette actions and lib labels read the language at access time', () => {
    resetLanguageForTests('en');
    expect(staticActions.find((a) => a.id === 'wall')?.label).toBe('Open wall mode');
    expect(SOURCE_LABEL.ha).toBe('Home');
    expect(
      vulnscanSentence({ results: [], skippedServers: [] } as unknown as Parameters<
        typeof vulnscanSentence
      >[0]),
    ).toBe('no result yet');
    expect(
      mountLine({ online: false, status: null } as unknown as Parameters<typeof mountLine>[0]),
    ).toBe('Server offline');
    resetLanguageForTests('de');
    expect(staticActions.find((a) => a.id === 'wall')?.label).toBe('Wandmodus öffnen');
    expect(SOURCE_LABEL.ha).toBe('Wohnung');
  });
});

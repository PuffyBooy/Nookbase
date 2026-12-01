import { afterEach, describe, expect, it } from 'vitest';
import { uiLanguage, uiText } from '@hz/ui';
import { MODULES } from '@hz/shared';
import {
  formatAgo,
  formatBytes,
  formatGrouped,
  formatNumber,
  formatTime,
  formatUptime,
} from '../lib/format.js';
import { errorText } from '../lib/errors.js';
import { ApiError } from '../lib/api.js';
import { moduleLabels } from '../lib/modules.js';
import { statusSentence } from '../lib/servers.js';
import { navItems } from '../nav.js';
import { common, errorsDict } from './common.js';
import { defineDict, interpolate, translator, tr } from './dict.js';
import {
  getLang,
  localeOf,
  previewLanguage,
  resetLanguageForTests,
  setDeviceLanguage,
  setInstallLanguage,
} from './lang.js';
import { MODULE_HINT_EN, MODULE_LABEL_EN, MODULE_PAGE_EN } from './modules.js';
import { navDict, shellDict } from './shell.js';
import type { Dict } from './dict.js';

afterEach(() => resetLanguageForTests('de'));

/** Every page folder's i18n.ts, found by glob, so part-2 folders are covered too. */
const PAGE_DICTS = Object.fromEntries(
  Object.entries(
    import.meta.glob<Record<string, unknown>>('../pages/*/i18n.ts', { eager: true }),
  ).flatMap(([file, mod]) =>
    Object.entries(mod)
      .filter(([, v]) => typeof v === 'object' && v !== null && 'en' in v && 'de' in v)
      .map(([name, v]) => [`${file}:${name}`, v as Dict<string>]),
  ),
);

const DICTS: Record<string, Dict<string>> = {
  common,
  errorsDict,
  navDict,
  shellDict,
  ...PAGE_DICTS,
};

describe('dictionaries', () => {
  it('cover every page folder dictionary', () => {
    expect(Object.keys(PAGE_DICTS).length).toBeGreaterThanOrEqual(9);
  });

  it('have the same keys in en and de, and no empty text', () => {
    for (const [name, d] of Object.entries(DICTS)) {
      expect(Object.keys(d.de).sort(), name).toEqual(Object.keys(d.en).sort());
      for (const lang of ['en', 'de'] as const) {
        for (const [k, v] of Object.entries(d[lang] as Record<string, string>)) {
          expect(v.trim(), `${name}.${lang}.${k}`).not.toBe('');
        }
      }
    }
  });

  it('use the same placeholders in both languages', () => {
    const vars = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort();
    for (const [name, d] of Object.entries(DICTS)) {
      const en = d.en as Record<string, string>;
      const de = d.de as Record<string, string>;
      for (const k of Object.keys(en)) {
        expect(vars(de[k] ?? ''), `${name}.${k}`).toEqual(vars(en[k] ?? ''));
      }
    }
  });

  it('English module texts cover every module', () => {
    for (const m of MODULES) {
      expect(MODULE_LABEL_EN[m]).toBeTruthy();
      expect(MODULE_HINT_EN[m]).toBeTruthy();
      expect(MODULE_PAGE_EN[m]).toBeTruthy();
    }
  });

  it('interpolates and leaves unknown placeholders alone', () => {
    expect(interpolate('{n} of {total}', { n: 3, total: '4 servers' })).toBe('3 of 4 servers');
    expect(interpolate('hi {who}', {})).toBe('hi {who}');
    const d = defineDict({ en: { a: 'A {x}' }, de: { a: 'Ä {x}' } });
    expect(translator(d, 'en')('a', { x: 1 })).toBe('A 1');
    expect(translator(d, 'de')('a', { x: 1 })).toBe('Ä 1');
  });

  it('never interprets text as markup (plain strings only)', () => {
    const d = defineDict({ en: { a: 'Name: {n}' }, de: { a: 'Name: {n}' } });
    expect(translator(d, 'en')('a', { n: '<img src=x onerror=alert(1)>' })).toBe(
      'Name: <img src=x onerror=alert(1)>',
    );
  });
});

describe('language', () => {
  it('follows the installation, a device choice wins', () => {
    resetLanguageForTests('en');
    expect(getLang()).toBe('en');
    setInstallLanguage('de');
    expect(getLang()).toBe('de');
    setDeviceLanguage('en');
    expect(getLang()).toBe('en');
    setDeviceLanguage(null);
    expect(getLang()).toBe('de');
  });

  it('a wizard preview wins for the moment and ends without a trace', () => {
    resetLanguageForTests('en');
    setDeviceLanguage('en');
    previewLanguage('de');
    expect(getLang()).toBe('de');
    previewLanguage(null);
    expect(getLang()).toBe('en');
    setDeviceLanguage(null);
    expect(getLang()).toBe('en');
  });

  it('switches the component texts of @hz/ui too', () => {
    resetLanguageForTests('en');
    expect(uiLanguage()).toBe('en');
    expect(uiText().status.ok).toBe('Running');
    expect(uiText().switchOn).toBe('ON');
    resetLanguageForTests('de');
    expect(uiText().status.ok).toBe('Läuft');
  });

  it('uses de-AT for German and en-GB for English', () => {
    expect(localeOf('de')).toBe('de-AT');
    expect(localeOf('en')).toBe('en-GB');
  });
});

describe('formats follow the language', () => {
  const d = new Date(Date.UTC(2026, 10, 30, 22, 4));

  it('German stays Austrian: 7,8 GB, 23:04, 1.234,5', () => {
    resetLanguageForTests('de');
    expect(formatBytes(7.8 * 1024 ** 3)).toBe('7,8 GB');
    expect(formatNumber(21.4)).toBe('21,4');
    expect(formatGrouped(1234.5, 1, 1)).toBe('1.234,5');
    expect(formatTime(d)).toMatch(/^\d{2}:04$/);
    expect(formatAgo(new Date(0), new Date(4 * 60_000))).toBe('vor 4 Min');
    expect(formatUptime(90_000)).toBe('1 T 1 h');
  });

  it('English: 7.8 GB, 24-hour clock, 1,234.5', () => {
    resetLanguageForTests('en');
    expect(formatBytes(7.8 * 1024 ** 3)).toBe('7.8 GB');
    expect(formatNumber(21.4)).toBe('21.4');
    expect(formatGrouped(1234.5, 1, 1)).toBe('1,234.5');
    expect(formatTime(d)).toMatch(/^\d{2}:04$/);
    expect(formatAgo(new Date(0), new Date(4 * 60_000))).toBe('4 min ago');
    expect(formatUptime(90_000)).toBe('1 d 1 h');
  });
});

describe('translated core flows', () => {
  it('nav labels follow the language', () => {
    resetLanguageForTests('en');
    expect(navItems.map((i) => i.label).slice(0, 3)).toEqual(['Overview', 'Servers', 'Containers']);
    resetLanguageForTests('de');
    expect(navItems[0]?.label).toBe('Übersicht');
  });

  it('error texts and module names', () => {
    resetLanguageForTests('en');
    expect(errorText(new ApiError(401, 'invalid_credentials'))).toBe(
      'Sign-in refused. User, password or code is wrong.',
    );
    expect(errorText(new Error('x'))).toBe('Unexpected error. Reload the page and try again.');
    expect(moduleLabels(['vulnscan', 'fail2ban'])).toBe('Vulnerability scan and Fail2ban');
    expect(tr(common)('on')).toBe('on');
  });

  it('the status sentence', () => {
    resetLanguageForTests('en');
    expect(statusSentence([])).toEqual({ em: null, rest: 'Nothing connected yet.' });
  });
});

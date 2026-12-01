import { afterEach, describe, expect, it } from 'vitest';
import { doorStateText } from './door-logic.js';
import {
  htmlLang,
  installLangOf,
  loadShareLang,
  setShareLang,
  shareLang,
  shareLocale,
  type ShareDict,
} from './i18n.js';
import { errorLine, formatBytes, messageFor, PRINT_STATE_TEXT } from './logic.js';
import { rightsText } from './portal-logic.js';
import * as texts from './texts.js';
import { remainingText } from './upload-logic.js';

afterEach(() => setShareLang('de'));

const placeholders = (s: string): string[] =>
  [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();

describe('share page dictionaries (M42)', () => {
  for (const [name, dict] of Object.entries(texts) as [string, ShareDict<string>][]) {
    it(`${name}: same keys and placeholders in en and de, nothing empty`, () => {
      expect(Object.keys(dict.en).sort()).toEqual(Object.keys(dict.de).sort());
      for (const key of Object.keys(dict.en)) {
        const en = dict.en[key] ?? '';
        const de = dict.de[key] ?? '';
        expect(en.trim(), `${name}.${key} en`).not.toBe('');
        expect(de.trim(), `${name}.${key} de`).not.toBe('');
        expect(placeholders(en), `${name}.${key}`).toEqual(placeholders(de));
      }
    });
  }
});

describe('share page language', () => {
  it('speaks English with English number formats', () => {
    setShareLang('en');
    expect(htmlLang()).toBe('en');
    expect(shareLocale()).toBe('en-GB');
    expect(messageFor({ kind: 'expired' })?.title).toBe('Link expired.');
    expect(errorLine({ status: 429, error: 'rate_limited', retryAfter: 120 })).toBe(
      'Too many requests. Possible again in 2 min.',
    );
    expect(formatBytes(7.8 * 1024 ** 3)).toBe('7.8 GB');
    expect(PRINT_STATE_TEXT.finished.text).toBe('done, please pick up');
    expect(rightsText(['power', 'wish'])).toBe('Start and stop · Wishes');
    expect(remainingText(3)).toBe('3 files left');
  });

  it('keeps the German texts and Austrian formats in German', () => {
    setShareLang('de');
    expect(htmlLang()).toBe('de-AT');
    expect(formatBytes(7.8 * 1024 ** 3)).toBe('7,8 GB');
    expect(PRINT_STATE_TEXT.finished.text).toBe('fertig, bitte abholen');
    const at = new Date(2026, 10, 30, 23, 4);
    expect(
      doorStateText({
        state: 'ready',
        expiresAt: at.toISOString(),
        windowUntil: null,
        openedAt: null,
      }),
    ).toBe('Gilt einmal, bis 23:04. Nach dem ersten Drücken noch 5 Minuten.');
  });
});

describe('installation language', () => {
  it('reads ui.language from the public auth state', () => {
    expect(installLangOf({ ui: { language: 'de', accent: 'amber', theme: null } })).toBe('de');
    expect(installLangOf({ ui: { language: 'en' } })).toBe('en');
    expect(installLangOf({ ui: { language: 'fr' } })).toBeNull();
    expect(installLangOf(null)).toBeNull();
  });

  it('asks the core without cookie and applies the answer', async () => {
    setShareLang('de');
    const calls: [string, RequestInit][] = [];
    await loadShareLang((input, init) => {
      calls.push([input, init]);
      return Promise.resolve(Response.json({ ui: { language: 'en' } }));
    });
    expect(shareLang()).toBe('en');
    expect(calls[0]?.[0]).toBe('/api/auth/state');
    expect(calls[0]?.[1].credentials).toBe('omit');
  });

  it('keeps the current language when the gateway has no auth state', async () => {
    setShareLang('de');
    await loadShareLang(() => Promise.resolve(new Response('not found', { status: 404 })));
    expect(shareLang()).toBe('de');
    await loadShareLang(() => Promise.reject(new Error('offline')));
    expect(shareLang()).toBe('de');
  });
});

import { languageSchema, type Language } from '@hz/shared';
import { setUiLanguage } from '@hz/ui';

/**
 * M42: the language of the UI. Order: an unsaved preview in the setup wizard (memory
 * only), this device's own choice (Einstellungen → Darstellung, localStorage), else the
 * language of the installation (GET /api/auth/state), else the last known one (first
 * paint), else English.
 */

export type Lang = Language;
export const DEVICE_LANG_KEY = 'hz-lang';
const INSTALL_LANG_KEY = 'hz-lang-install';

function readKey(key: string): Lang | null {
  try {
    const v = languageSchema.safeParse(window.localStorage.getItem(key));
    return v.success ? v.data : null;
  } catch {
    return null;
  }
}

function writeKey(key: string, value: Lang | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Private mode or no window (tests): the choice lasts for this page only.
  }
}

let install: Lang | null = null;
let device: Lang | null = null;
let preview: Lang | null = null;
let loaded = false;
let current: Lang = 'en';
const listeners = new Set<() => void>();

function load(): void {
  if (loaded) return;
  loaded = true;
  device = readKey(DEVICE_LANG_KEY);
  install = readKey(INSTALL_LANG_KEY);
}

function apply(): void {
  load();
  const next = preview ?? device ?? install ?? 'en';
  setUiLanguage(next);
  if (typeof document !== 'undefined') document.documentElement.lang = htmlLang(next);
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
}

/** Call once before the first render. */
export function initLanguage(): void {
  apply();
}

export function getLang(): Lang {
  load();
  return current;
}

/** The installation's language from the auth state (also before login). */
export function setInstallLanguage(lang: Lang): void {
  load();
  if (install !== lang) {
    install = lang;
    writeKey(INSTALL_LANG_KEY, lang);
  }
  apply();
}

/**
 * Setup wizard preview: shows a language before it is saved. Never written to
 * localStorage; null ends the preview.
 */
export function previewLanguage(lang: Lang | null): void {
  load();
  preview = lang;
  apply();
}

/** This device's own choice; null follows the installation. */
export function setDeviceLanguage(lang: Lang | null): void {
  load();
  device = lang;
  writeKey(DEVICE_LANG_KEY, lang);
  apply();
}

export function deviceLanguage(): Lang | null {
  load();
  return device;
}

export function subscribeLang(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Locale for Intl: Austrian German (7,8 GB, 23:04) or English with a 24-h clock. */
export function localeOf(lang: Lang): string {
  return lang === 'de' ? 'de-AT' : 'en-GB';
}

export function htmlLang(lang: Lang): string {
  return lang === 'de' ? 'de-AT' : 'en';
}

/** Tests: start from a known state. */
export function resetLanguageForTests(lang: Lang): void {
  loaded = true;
  device = null;
  preview = null;
  install = lang;
  current = lang === 'en' ? 'de' : 'en';
  apply();
}

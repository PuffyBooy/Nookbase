/**
 * M42: language of the public share pages (user link, friend portal, invitation, guest
 * door and upload page). English is the default, German keeps the texts of the admin app.
 *
 * Order: the installation language from the core's public auth state (GET
 * /api/auth/state, `ui.language`, no cookie). The public gateway only forwards /s/api/*,
 * so there that call fails and the browser language decides (de* German, else English).
 */

export type ShareLang = 'en' | 'de';

function detect(): ShareLang {
  const nav = typeof navigator !== 'undefined' ? (navigator.language ?? '') : '';
  return /^de(?:-|$)/i.test(nav) ? 'de' : 'en';
}

let current: ShareLang = detect();

export function shareLang(): ShareLang {
  return current;
}

/** Installation language (or a test); also sets `<html lang>`. */
export function setShareLang(lang: ShareLang): void {
  current = lang;
  if (typeof document !== 'undefined') document.documentElement.lang = htmlLang(lang);
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/** The installation language from a public auth state answer, or null. */
export function installLangOf(body: unknown): ShareLang | null {
  const lang = isObj(body) && isObj(body.ui) ? body.ui.language : undefined;
  return lang === 'de' || lang === 'en' ? lang : null;
}

export type LangFetch = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Asks the core for the installation language (public, no cookie, no token) and applies
 * it; otherwise the browser language stays. Never throws, gives up after `timeoutMs`.
 */
export async function loadShareLang(
  fetchImpl: LangFetch = (input, init) => fetch(input, init),
  timeoutMs = 2000,
): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl('/api/auth/state', {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: ctrl.signal,
    });
    const lang = res.ok ? installLangOf(await res.json()) : null;
    setShareLang(lang ?? current);
  } catch {
    setShareLang(current);
  } finally {
    clearTimeout(timer);
  }
}

export function htmlLang(lang: ShareLang = current): string {
  return lang === 'de' ? 'de-AT' : 'en';
}

/** Locale for Intl formatters: Austrian formats only in German. */
export function shareLocale(): string {
  return current === 'de' ? 'de-AT' : 'en-GB';
}

export interface ShareDict<K extends string> {
  en: Record<K, string>;
  de: Record<K, string>;
}

export function defineDict<K extends string>(d: ShareDict<K>): ShareDict<K> {
  return d;
}

export type Vars = Readonly<Record<string, string | number>>;
export type T<K extends string> = (key: K, vars?: Vars) => string;

/** Translator that reads the language at call time. `{name}` placeholders. */
export function tr<K extends string>(d: ShareDict<K>): T<K> {
  return (key, vars) => {
    const s = d[current][key];
    if (!vars) return s;
    return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  };
}

/** A record whose values are getters, so they follow the language. */
export function lazyRecord<R extends string, V>(build: () => Record<R, V>): Record<R, V> {
  const keys = Object.keys(build()) as R[];
  const out = {} as Record<R, V>;
  for (const k of keys) {
    Object.defineProperty(out, k, { get: () => build()[k], enumerable: true });
  }
  return out;
}

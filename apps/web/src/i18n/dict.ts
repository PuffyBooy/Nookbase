import { useSyncExternalStore } from 'react';
import { getLang, subscribeLang, type Lang } from './lang.js';

/**
 * M42: small typed dictionaries, no i18n library.
 *
 *   // pages/<folder>/i18n.ts
 *   export const d = defineDict({
 *     en: { title: 'Servers', count: '{n} running' },
 *     de: { title: 'Server', count: '{n} laufen' },
 *   });
 *   // in a component
 *   const t = useT(d);
 *   t('count', { n: formatNumber(3, 0) });
 *
 * `en` is the source of the keys; `de` must have exactly the same keys (typecheck).
 * Every page folder owns one dictionary file, so folders can be translated in parallel
 * without touching a shared file. Vite bundles each dictionary with the page that
 * imports it (lazy pages carry their own texts).
 */

export type Vars = Record<string, string | number>;

export interface Dict<K extends string> {
  en: Record<K, string>;
  de: Record<K, string>;
}

export function defineDict<K extends string>(d: {
  en: Record<K, string>;
  de: NoInfer<Record<K, string>>;
}): Dict<K> {
  return d;
}

/** Replaces `{name}` with vars.name; unknown placeholders stay as they are. */
export function interpolate(text: string, vars?: Vars): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, k: string) => {
    const v = vars[k];
    return v === undefined ? m : String(v);
  });
}

export type T<K extends string> = (key: K, vars?: Vars) => string;

export function translator<K extends string>(dict: Dict<K>, lang: Lang): T<K> {
  const table = dict[lang];
  return (key, vars) => interpolate(table[key], vars);
}

/** Outside React (lib functions, pageMeta): reads the language at call time. */
export function tr<K extends string>(dict: Dict<K>): T<K> {
  return (key, vars) => interpolate(dict[getLang()][key], vars);
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribeLang, getLang, getLang);
}

/** Re-renders the component when the language changes. */
export function useT<K extends string>(dict: Dict<K>): T<K> {
  return translator(dict, useLang());
}

import { tr, type Dict } from './dict.js';

/**
 * A lookup table whose values are dictionary texts, read in the current language on
 * every access (enumerable getters). Lets lib code keep exporting
 * `Record<Status, string>` tables while the language can change at runtime.
 */
export function trRecord<K extends string, R extends string>(
  dict: Dict<K>,
  keys: Record<R, K>,
): Readonly<Record<R, string>> {
  const t = tr(dict);
  const out = {} as Record<R, string>;
  for (const r of Object.keys(keys) as R[]) {
    const k = keys[r];
    Object.defineProperty(out, r, { enumerable: true, get: () => t(k) });
  }
  return Object.freeze(out);
}

/** A list of dictionary texts, read in the current language on every access. */
export function trList<K extends string>(dict: Dict<K>, keys: readonly K[]): readonly string[] {
  const t = tr(dict);
  const out: string[] = [];
  keys.forEach((k, i) => {
    Object.defineProperty(out, i, { enumerable: true, configurable: false, get: () => t(k) });
  });
  return Object.freeze(out);
}

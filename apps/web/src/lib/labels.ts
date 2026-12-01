import { tr, type Dict } from '../i18n/dict.js';

/**
 * M42: a label table (`Record<id, string>`) whose values follow the language. Each value
 * is a getter that reads the dictionary at access time, so module-level tables like
 * `SOURCE_LABEL[a.source]` keep working without a hook.
 */
export function trLabels<K extends string, D extends string>(
  dict: Dict<D>,
  keys: Record<K, D>,
): Record<K, string> {
  const t = tr(dict);
  const out = {} as Record<K, string>;
  for (const id of Object.keys(keys) as K[]) {
    Object.defineProperty(out, id, { enumerable: true, get: () => t(keys[id]) });
  }
  return out;
}

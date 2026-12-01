import type { T } from '../i18n/dict.js';

/**
 * M42: a label record (`STATE_TEXT[state]`) whose values follow the current language.
 * Every property is a getter that translates at read time, so call sites keep the
 * plain record access and switch language without a reload.
 */
export function lazyLabels<R extends string, K extends string>(
  t: T<K>,
  keys: Record<R, K>,
): Record<R, string> {
  const out = {} as Record<R, string>;
  for (const [name, key] of Object.entries(keys) as [R, K][]) {
    Object.defineProperty(out, name, { get: () => t(key), enumerable: true });
  }
  return out;
}

/** Select options in the given order whose labels follow the current language. */
export function lazyOptions<V extends string, K extends string>(
  t: T<K>,
  entries: readonly (readonly [V, K])[],
): { value: V; label: string }[] {
  return entries.map(([value, key]) => ({
    value,
    get label() {
      return t(key);
    },
  }));
}

/** A read-only list of labels (weekday names) that follows the current language. */
export function lazyList<K extends string>(t: T<K>, keys: readonly K[]): readonly string[] {
  return new Proxy([] as string[], {
    get(_target, prop) {
      const list = keys.map((k) => t(k));
      const v: unknown = Reflect.get(list, prop);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(list) : v;
    },
    has(_target, prop) {
      return Reflect.has(
        keys.map((k) => t(k)),
        prop,
      );
    },
  });
}

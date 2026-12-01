import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';

export const THEME_KEY = 'hz-theme';

/** Look on top of dark/light (design/glass.css). Glass is the default, classic is quiet. */
export type Look = 'glass' | 'classic';

export const LOOK_KEY = 'hz-look';

export function parseStoredLook(value: string | null | undefined): Look {
  return value === 'classic' ? 'classic' : 'glass';
}

export function otherLook(look: Look): Look {
  return look === 'glass' ? 'classic' : 'glass';
}

export function parseStoredTheme(value: string | null | undefined): Theme | null {
  return value === 'dark' || value === 'light' ? value : null;
}

/** An explicit choice wins, otherwise the system preference. Dark is the default. */
export function resolveTheme(stored: Theme | null, prefersLight: boolean): Theme {
  return stored ?? (prefersLight ? 'light' : 'dark');
}

export function otherTheme(theme: Theme): Theme {
  return theme === 'dark' ? 'light' : 'dark';
}

const LIGHT_QUERY = '(prefers-color-scheme: light)';
const listeners = new Set<() => void>();
/** The wall view pins `data-theme="wall"` while it is shown (SPEC 12). */
let forced: 'wall' | null = null;
/** M42: default theme of the installation (wizard); null follows the system. */
let instance: 'dark' | 'light' | 'wall' | null = null;

function readStored(): Theme | null {
  try {
    return parseStoredTheme(window.localStorage.getItem(THEME_KEY));
  } catch {
    return null;
  }
}

function readLook(): Look {
  try {
    return parseStoredLook(window.localStorage.getItem(LOOK_KEY));
  } catch {
    return 'glass';
  }
}

/** Dark or light for the theme button (the wall theme counts as dark). */
function currentTheme(): Theme {
  const stored = readStored();
  if (stored) return stored;
  if (instance === 'light') return 'light';
  if (instance === 'dark' || instance === 'wall') return 'dark';
  return resolveTheme(null, window.matchMedia(LIGHT_QUERY).matches);
}

/** What the page shows: wall view, then this device's choice, then the installation. */
export function shownTheme(
  stored: Theme | null,
  installation: 'dark' | 'light' | 'wall' | null,
  prefersLight: boolean,
): 'dark' | 'light' | 'wall' {
  return stored ?? installation ?? (prefersLight ? 'light' : 'dark');
}

function apply(): void {
  document.documentElement.dataset.theme =
    forced ?? shownTheme(readStored(), instance, window.matchMedia(LIGHT_QUERY).matches);
  // The wall theme ignores the look (design/glass.css only styles dark and light).
  document.documentElement.dataset.look = readLook();
  for (const l of listeners) l();
}

/** M42: the installation's default theme from the auth state. */
export function setInstanceTheme(theme: 'dark' | 'light' | 'wall' | null): void {
  if (theme === instance) return;
  instance = theme;
  apply();
}

/** Call once before the first render, so the page does not flash. */
export function initTheme(): void {
  apply();
  window.matchMedia(LIGHT_QUERY).addEventListener('change', apply);
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY || e.key === LOOK_KEY) apply();
  });
}

export function setTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
  apply();
}

/** Pins a theme regardless of the stored choice; `null` goes back to it. */
export function forceTheme(theme: 'wall' | null): void {
  forced = theme;
  apply();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const theme = useSyncExternalStore(subscribe, currentTheme, () => 'dark' as const);
  return [theme, setTheme];
}

export function setLook(look: Look): void {
  try {
    window.localStorage.setItem(LOOK_KEY, look);
  } catch {
    // Private mode: the choice lasts for this page only.
  }
  apply();
}

export function useLook(): [Look, (l: Look) => void] {
  const look = useSyncExternalStore(subscribe, readLook, () => 'glass' as const);
  return [look, setLook];
}

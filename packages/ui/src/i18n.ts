import { useSyncExternalStore } from 'react';
import type { Status } from './types.js';

/**
 * M42: the few built-in texts of the components. The app sets the language with
 * setUiLanguage(); components read it through useUiText(). Default `de`, so the
 * component tests and the reference previews stay as they were.
 */
export type UiLanguage = 'en' | 'de';

const TEXT = {
  de: {
    status: {
      ok: 'Läuft',
      warn: 'Warnung',
      crit: 'Ausgefallen',
      off: 'Gestoppt',
      info: 'Info',
      busy: 'Startet',
    } satisfies Record<Status, string>,
    players: 'Spieler',
    copyAddress: 'Adresse kopieren',
    mainNav: 'Hauptnavigation',
    servers: 'Server',
    month: 'Monat',
    shareFor: 'Benutzerlink für ',
    switchOn: 'AN',
    switchOff: 'AUS',
  },
  en: {
    status: {
      ok: 'Running',
      warn: 'Warning',
      crit: 'Down',
      off: 'Stopped',
      info: 'Info',
      busy: 'Starting',
    } satisfies Record<Status, string>,
    players: 'Players',
    copyAddress: 'Copy address',
    mainNav: 'Main navigation',
    servers: 'Servers',
    month: 'Month',
    shareFor: 'User link for ',
    switchOn: 'ON',
    switchOff: 'OFF',
  },
} as const;

export type UiText = (typeof TEXT)['de'] | (typeof TEXT)['en'];

let current: UiLanguage = 'de';
const listeners = new Set<() => void>();

export function setUiLanguage(lang: UiLanguage): void {
  if (lang === current) return;
  current = lang;
  for (const l of listeners) l();
}

export function uiLanguage(): UiLanguage {
  return current;
}

export function uiText(): UiText {
  return TEXT[current];
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useUiText(): UiText {
  const lang = useSyncExternalStore(subscribe, uiLanguage, uiLanguage);
  return TEXT[lang];
}

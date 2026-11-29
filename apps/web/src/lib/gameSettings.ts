import {
  checkSettingValue,
  gameResponseSchema,
  gameSettingsResponseSchema,
  gameSettingsUpdateResponseSchema,
  gameSuggestionsResponseSchema,
  type GameSetting,
  type GameSettingsResponse,
  type GameSettingsUpdateResponse,
  type GameSuggestion,
  type GameSuggestionsResponse,
  type GameSummary,
  type SettingValue,
} from '@hz/shared';
import { api } from './api.js';

/**
 * M24 "Gameserver interaktiv": settings form and stage-1 suggestions of a game.
 * Routes and shapes: packages/shared/src/api/game-settings.ts.
 */

const enc = encodeURIComponent;

export const gameSettingsKey = (id: string) => ['games', 'settings', id] as const;
export const gameSuggestionsKey = (id: string) => ['games', 'suggestions', id] as const;

export type { GameSettingsResponse, GameSuggestion, GameSuggestionsResponse };

export function fetchGameSettings(id: string, signal?: AbortSignal): Promise<GameSettingsResponse> {
  return api(`/api/games/${enc(id)}/settings`, { schema: gameSettingsResponseSchema, signal });
}

/** Whitelist changes need step-up; the dialog comes from api(). */
export function saveGameSettings(
  id: string,
  values: Record<string, SettingValue>,
): Promise<GameSettingsUpdateResponse> {
  return api(`/api/games/${enc(id)}/settings`, {
    method: 'PUT',
    body: { values },
    schema: gameSettingsUpdateResponseSchema,
  });
}

export function fetchGameSuggestions(
  id: string,
  signal?: AbortSignal,
): Promise<GameSuggestionsResponse> {
  return api(`/api/games/${enc(id)}/suggestions`, {
    schema: gameSuggestionsResponseSchema,
    signal,
  });
}

/** A suggestion's RAM or sleep change: PUT /api/games/:id with only that key. */
export async function patchGame(
  id: string,
  body: { values: { MEMORY: string } } | { autoStopMinutes: number },
): Promise<GameSummary> {
  const res = await api(`/api/games/${enc(id)}`, {
    method: 'PUT',
    body,
    schema: gameResponseSchema,
  });
  return res.game;
}

/** Draft value of an input: text as typed, booleans as is. */
export type SettingDraft = string | boolean;

export function draftOf(s: GameSetting, v: SettingValue | null): SettingDraft {
  const value = v ?? s.default;
  return typeof value === 'boolean' ? value : String(value);
}

/** Draft -> value, or a German error. */
export function parseDraft(
  s: GameSetting,
  d: SettingDraft,
): { ok: true; value: SettingValue } | { ok: false; error: string } {
  let raw: unknown = d;
  if (s.type === 'number') {
    const t = typeof d === 'string' ? d.trim() : '';
    raw = /^-?\d{1,9}$/.test(t) ? Number(t) : Number.NaN;
  }
  const v = checkSettingValue(s, raw);
  if (v !== null) return { ok: true, value: v };
  switch (s.type) {
    case 'number':
      return { ok: false, error: `Ganze Zahl von ${s.min} bis ${s.max}` };
    case 'text':
      return {
        ok: false,
        error: `Höchstens ${s.maxLength} Zeichen, keine Anführungszeichen, kein ; \\ = oder Zeilenumbruch`,
      };
    default:
      return { ok: false, error: 'Ungültiger Wert' };
  }
}

/** Settings grouped by `group`, in template order. */
export function groupSettings<T extends { setting: GameSetting }>(
  list: readonly T[],
): { group: string; items: T[] }[] {
  const out: { group: string; items: T[] }[] = [];
  for (const item of list) {
    const g = out.find((x) => x.group === item.setting.group);
    if (g) g.items.push(item);
    else out.push({ group: item.setting.group, items: [item] });
  }
  return out;
}

/** German label of a select option. */
export function optionLabel(s: GameSetting, option: string): string {
  if (s.type !== 'select') return option;
  const i = s.options.indexOf(option);
  return s.optionLabels?.[i] ?? option;
}

/** Button text of a suggestion action. */
export function actionLabel(a: NonNullable<GameSuggestion['action']>): string {
  switch (a.kind) {
    case 'game.setRam':
      return `RAM auf ${a.memory.replace('G', ' GB')} setzen`;
    case 'game.setSleep':
      return `Schlaf nach ${a.autoStopMinutes} Min`;
    case 'game.installMod':
      return `${a.title} installieren`;
    case 'game.setSetting':
      return 'Einstellung übernehmen';
    case 'game.move':
      return 'Umziehen …';
  }
}

/** What happens when the admin confirms (shown in the dialog before anything runs). */
export function actionConfirmText(a: NonNullable<GameSuggestion['action']>): string {
  switch (a.kind) {
    case 'game.setRam':
      return `Die RAM-Grenze wird ${a.memory.replace('G', ' GB')}. Ein laufender Server startet dafür neu.`;
    case 'game.setSleep':
      return `Der Server schläft nach ${a.autoStopMinutes} Minuten ohne Spieler.`;
    case 'game.installMod':
      return `${a.title} wird von Modrinth installiert und wirkt nach dem nächsten Neustart.`;
    case 'game.setSetting':
      return `${a.key} wird auf ${String(a.value)} gesetzt.`;
    case 'game.move':
      return 'Öffnet den Umzug mit Welt und Einstellungen.';
  }
}

export const SKIPPED_RULE_TEXT: Record<GameSuggestionsResponse['skipped'][number]['rule'], string> =
  {
    ram: 'RAM',
    sleep: 'Schlafmodus',
    schedule: 'Zeitplan',
    version: 'Version',
    mods: 'Mods',
    host: 'Server-Vergleich',
  };

import {
  checkSettingValue,
  gameSettingsResponseSchema,
  gameSettingsUpdateResponseSchema,
  gameSuggestionsResponseSchema,
  type GameSetting,
  type GameSettingsResponse,
  type GameSettingsUpdateResponse,
  type GameSuggestionsResponse,
  type SettingValue,
} from '@hz/shared';
import { api } from './api.js';
import { tr } from '../i18n/dict.js';
import { gameExtrasDict } from '../pages/games/i18n.js';
import { lazyLabels } from './lazyLabels.js';

const gx = tr(gameExtrasDict);

/**
 * M24 "Gameserver interaktiv": settings form and stage-1 suggestions of a game.
 * Routes and shapes: packages/shared/src/api/game-settings.ts.
 */

const enc = encodeURIComponent;

export const gameSettingsKey = (id: string) => ['games', 'settings', id] as const;
/** Under 'suggestions': applying or hiding a suggestion anywhere refetches it. */
export const gameSuggestionsKey = (id: string) => ['suggestions', 'game', id] as const;

export type { GameSettingsResponse, GameSuggestionsResponse };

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

/** Draft value of an input: text as typed, booleans as is. */
export type SettingDraft = string | boolean;

export function draftOf(s: GameSetting, v: SettingValue | null): SettingDraft {
  const value = v ?? s.default;
  return typeof value === 'boolean' ? value : String(value);
}

/** Draft -> value, or an error text. */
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
      return { ok: false, error: gx('intRange', { min: s.min, max: s.max }) };
    case 'text':
      return { ok: false, error: gx('textRule', { n: s.maxLength }) };
    default:
      return { ok: false, error: gx('invalidValue') };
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

export const SKIPPED_RULE_TEXT: Record<GameSuggestionsResponse['skipped'][number]['rule'], string> =
  lazyLabels(gx, {
    ram: 'ruleRam',
    sleep: 'ruleSleep',
    schedule: 'ruleSchedule',
    version: 'ruleVersion',
    mods: 'ruleMods',
    host: 'ruleHost',
  });

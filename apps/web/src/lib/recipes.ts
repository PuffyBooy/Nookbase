import {
  RECIPE_MAX_BYTES,
  recipeApplyResponseSchema,
  recipeExportResponseSchema,
  recipePreviewSchema,
  type RecipeApplyResponse,
  type RecipeExportResponse,
  type RecipePreview,
} from '@hz/shared';
import { api } from './api.js';
import { formatNumber } from './format.js';
import { tr } from '../i18n/dict.js';
import { serverExtrasDict } from '../pages/servers/i18n.js';

/**
 * Server-Rezept (M24 extra 3): export as YAML (no secrets), import with a preview and
 * one request per step. Each step goes through the same route as by hand.
 */

const enc = encodeURIComponent;

export function fetchRecipe(serverId: string, signal?: AbortSignal): Promise<RecipeExportResponse> {
  return api(`/api/servers/${enc(serverId)}/recipe`, {
    schema: recipeExportResponseSchema,
    signal,
  });
}

export function previewRecipe(serverId: string, yaml: string): Promise<RecipePreview> {
  return api('/api/recipes/preview', {
    method: 'POST',
    body: { serverId, yaml },
    schema: recipePreviewSchema,
  });
}

export function applyRecipeStep(
  serverId: string,
  yaml: string,
  step: number,
): Promise<RecipeApplyResponse> {
  return api('/api/recipes/apply', {
    method: 'POST',
    body: { serverId, yaml, step },
    schema: recipeApplyResponseSchema,
  });
}

/** Saves the YAML as a file in the browser. */
export function downloadText(text: string, fileName: string): void {
  const blob = new Blob([text], { type: 'application/yaml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Too large for the core: say so before sending. */
export function recipeTooLarge(text: string): boolean {
  return new TextEncoder().encode(text).length > RECIPE_MAX_BYTES;
}

/** "3 Apps · 1 Spiel · 2 Aufgaben". */
export function countsText(c: RecipeExportResponse['counts']): string {
  const t = tr(serverExtrasDict);
  const part = (n: number, one: string, many: string) =>
    `${formatNumber(n, 0)} ${n === 1 ? one : many}`;
  return [
    part(c.apps, t('appOne'), t('appMany')),
    part(c.games, t('gameOne'), t('gameMany')),
    part(c.tasks, t('taskOne'), t('taskMany')),
  ].join(' · ');
}

/** "1,5 GB RAM nötig, 3,2 GB frei" (MB in, GB out). */
export function ramText(p: Pick<RecipePreview, 'ramNeedMb' | 'ramFreeMb'>): string {
  const t = tr(serverExtrasDict);
  const gb = (mb: number) => `${formatNumber(mb / 1024, 1)} GB`;
  const need = t('ramNeed', { gb: gb(p.ramNeedMb) });
  return p.ramFreeMb == null ? need : t('ramFree', { need, gb: gb(Math.max(p.ramFreeMb, 0)) });
}

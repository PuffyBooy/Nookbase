import {
  modpackInstallResponseSchema,
  modpackPlanResponseSchema,
  wishAcceptResponseSchema,
  wishListResponseSchema,
  wishResponseSchema,
  type ModpackInstallResponse,
  type ModpackPlanRequest,
  type ModpackPlanResponse,
  type Wish,
} from '@hz/shared';
import { api } from './api.js';
import { formatBytes, formatNumber } from './format.js';
import { tr } from '../i18n/dict.js';
import { gameTabsDict } from '../pages/games/i18n.js';
import { lazyLabels } from './lazyLabels.js';

const wt = tr(gameTabsDict);

/** M24 extras on the game detail: friends' wishes (share right `wish`) and the modpack assistant. */

const enc = encodeURIComponent;

export const wishesKey = (gameId: string) => ['games', 'wishes', gameId] as const;

export function fetchWishes(gameId: string, signal?: AbortSignal): Promise<Wish[]> {
  return api(`/api/games/${enc(gameId)}/wishes`, { schema: wishListResponseSchema, signal }).then(
    (r) => r.wishes,
  );
}

/** Accepting turns the wish into a normal suggestion; nothing is changed yet. */
export function acceptWish(gameId: string, wishId: string) {
  return api(`/api/games/${enc(gameId)}/wishes/${enc(wishId)}/accept`, {
    method: 'POST',
    body: {},
    schema: wishAcceptResponseSchema,
  });
}

export function rejectWish(gameId: string, wishId: string, reply: string): Promise<Wish> {
  return api(`/api/games/${enc(gameId)}/wishes/${enc(wishId)}/reject`, {
    method: 'POST',
    body: { reply },
    schema: wishResponseSchema,
  }).then((r) => r.wish);
}

export const WISH_STATE_TEXT: Record<Wish['state'], string> = lazyLabels(wt, {
  open: 'wishOpen',
  accepted: 'wishAccepted',
  rejected: 'wishRejected',
  done: 'wishDone',
});

/** Open first, then by votes, then newest. */
export function sortWishes(list: readonly Wish[]): Wish[] {
  const rank = (w: Wish) => (w.state === 'open' ? 0 : 1);
  return [...list].sort(
    (a, b) => rank(a) - rank(b) || b.votes - a.votes || b.createdAt.localeCompare(a.createdAt),
  );
}

export function votesText(n: number): string {
  return wt(n === 1 ? 'voteOne' : 'voteMany', { n: formatNumber(n, 0) });
}

export function planModpack(
  gameId: string,
  body: ModpackPlanRequest,
): Promise<ModpackPlanResponse> {
  return api(`/api/games/${enc(gameId)}/modpack/plan`, {
    method: 'POST',
    body,
    schema: modpackPlanResponseSchema,
  });
}

/** Backup first (in the core), then one install per mod. */
export function installModpack(
  gameId: string,
  projectIds: string[],
): Promise<ModpackInstallResponse> {
  return api(`/api/games/${enc(gameId)}/modpack/install`, {
    method: 'POST',
    body: { projectIds, confirm: true },
    schema: modpackInstallResponseSchema,
  });
}

/** "12 Mods · 4,2 MB". */
export function planSummary(p: Pick<ModpackPlanResponse, 'mods' | 'totalBytes'>): string {
  const n = p.mods.length;
  return wt(n === 1 ? 'modOne' : 'modMany', {
    n: formatNumber(n, 0),
    size: formatBytes(p.totalBytes),
  });
}

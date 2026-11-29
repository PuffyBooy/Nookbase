import {
  briefingResponseSchema,
  type BriefingItem,
  type BriefingResponse,
  type BriefingTodo,
} from '@hz/shared';
import { api } from './api.js';

/** M35 "Briefing auf der Startseite" (packages/shared/src/api/briefing.ts). */

export type { BriefingItem, BriefingResponse, BriefingTodo };

export const briefingKey = ['briefing'] as const;

/** Polled while the overview is open; each fetch also keeps the visit marker fresh. */
export const BRIEFING_REFRESH_MS = 60_000;

export function fetchBriefing(signal?: AbortSignal): Promise<BriefingResponse> {
  return api('/api/briefing', { schema: briefingResponseSchema, signal });
}

/** "Gelesen": marks everything up to the briefing on screen as read. */
export function markBriefingRead(at: string): Promise<BriefingResponse> {
  return api('/api/briefing/read', {
    method: 'POST',
    body: { at },
    schema: briefingResponseSchema,
  });
}

/**
 * Collapsed when nothing is new (after "Gelesen" or a quiet night) and nothing needs
 * attention right now. An open crit todo always shows the briefing.
 */
export function briefingCollapsed(b: BriefingResponse): boolean {
  return !b.unread && !b.todos.some((t) => t.tone === 'crit');
}

/** Problems first: crit, warn, then the rest in server order. */
export function sortByTone<T extends { tone: string }>(rows: T[]): T[] {
  const rank = (t: string): number => (t === 'crit' ? 0 : t === 'warn' ? 1 : 2);
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r.tone) - rank(b.r.tone) || a.i - b.i)
    .map((x) => x.r);
}

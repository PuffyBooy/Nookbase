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

export type BriefingAction = 'open' | 'read' | 'close' | null;

/**
 * The one button in the tile head: "Anzeigen" while collapsed, "Gelesen" when there is
 * something unread, "Einklappen" after a manual "Anzeigen", and none while a crit todo
 * keeps it open with nothing to mark as read.
 */
export function briefingAction(b: BriefingResponse, collapsed: boolean): BriefingAction {
  if (collapsed) return 'open';
  if (b.unread) return 'read';
  return briefingCollapsed(b) ? 'close' : null;
}

/** "OK" instead of the service tag "UP": the rows report results, not running services. */
export function briefingStatusLabel(tone: string): string | undefined {
  return tone === 'ok' ? 'OK' : undefined;
}

/** Problems first: crit, warn, then the rest in server order. */
export function sortByTone<T extends { tone: string }>(rows: T[]): T[] {
  const rank = (t: string): number => (t === 'crit' ? 0 : t === 'warn' ? 1 : 2);
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r.tone) - rank(b.r.tone) || a.i - b.i)
    .map((x) => x.r);
}

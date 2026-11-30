import {
  aiAnalyzeResponseSchema,
  aiAskResponseSchema,
  aiExplainResponseSchema,
  aiPaletteResponseSchema,
  alertExplainResponseSchema,
  aiHistoryResponseSchema,
  aiPreviewSchema,
  aiSettingsSchema,
  aiTestResponseSchema,
  aiUsageSchema,
  suggestionApplyResponseSchema,
  suggestionListResponseSchema,
  suggestionPreviewSchema,
  suggestionResponseSchema,
  type AiAnalyzeResponse,
  type AiAskResponse,
  type AiExplainResponse,
  type AiPaletteResponse,
  type AlertExplainResponse,
  type AiPreview,
  type AiProvider,
  type AiSettings,
  type AiSettingsUpdate,
  type AiUsage,
  type Suggestion,
  type SuggestionArea,
  type SuggestionListResponse,
  type SuggestionPreview,
  type SuggestionSeverity,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatEur } from './cloud.js';
import { formatNumber } from './format.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { suggestionsDict } from '../pages/suggestions/i18n.js';

/**
 * M24 (docs/M24-KI-PLAN.md): stage-1 suggestions (always on, no key) and the optional
 * AI module (stage 2). Pure helpers are unit tested; fetchers go through api().
 */

const enc = encodeURIComponent;

export const suggestionsKey = (serverId?: string, all = false) =>
  ['suggestions', serverId ?? 'all', all ? 'with-hidden' : 'open'] as const;
export const aiSettingsKey = ['ai', 'settings'] as const;
export const aiUsageKey = ['ai', 'usage'] as const;

// ---------------------------------------------------------------------------
// Fetchers

export function fetchSuggestions(
  opts: { serverId?: string; all?: boolean } = {},
  signal?: AbortSignal,
): Promise<SuggestionListResponse> {
  const q = new URLSearchParams();
  if (opts.serverId) q.set('serverId', opts.serverId);
  if (opts.all) q.set('all', '1');
  const qs = q.size ? `?${q.toString()}` : '';
  return api(`/api/suggestions${qs}`, { schema: suggestionListResponseSchema, signal });
}

export function refreshSuggestions(): Promise<SuggestionListResponse> {
  return api('/api/suggestions/refresh', {
    method: 'POST',
    body: {},
    schema: suggestionListResponseSchema,
  });
}

export function changeSuggestion(
  id: string,
  verb: 'dismiss' | 'snooze' | 'restore',
): Promise<Suggestion> {
  return api(`/api/suggestions/${enc(id)}/${verb}`, {
    method: 'POST',
    body: {},
    schema: suggestionResponseSchema,
  }).then((r) => r.suggestion);
}

export function fetchSuggestionPreview(
  id: string,
  signal?: AbortSignal,
): Promise<SuggestionPreview> {
  return api(`/api/suggestions/${enc(id)}/preview`, { schema: suggestionPreviewSchema, signal });
}

/** Step-up (reboot) is asked by api() and the request retried. */
export function applySuggestion(id: string, confirmName?: string): Promise<{ ok: true }> {
  return api(`/api/suggestions/${enc(id)}/apply`, {
    method: 'POST',
    body: confirmName === undefined ? {} : { confirmName },
    schema: suggestionApplyResponseSchema,
  });
}

export function fetchAiSettings(signal?: AbortSignal): Promise<AiSettings> {
  return api('/api/ai/settings', { schema: aiSettingsSchema, signal });
}

/** Step-up when provider or Ollama URL change (where the data goes). */
export function saveAiSettings(body: AiSettingsUpdate): Promise<AiSettings> {
  return api('/api/ai/settings', { method: 'PUT', body, schema: aiSettingsSchema });
}

export function saveAiKey(key: string): Promise<AiSettings> {
  return api('/api/ai/key', { method: 'PUT', body: { key }, schema: aiSettingsSchema });
}

export function deleteAiKey(): Promise<AiSettings> {
  return api('/api/ai/key', { method: 'DELETE', schema: aiSettingsSchema });
}

export function testAi(): Promise<{ ok: boolean; message: string }> {
  return api('/api/ai/test', { method: 'POST', body: {}, schema: aiTestResponseSchema });
}

export function fetchAiUsage(signal?: AbortSignal): Promise<AiUsage> {
  return api('/api/ai/usage', { schema: aiUsageSchema, signal });
}

export function fetchAiHistory(signal?: AbortSignal) {
  return api('/api/ai/history', { schema: aiHistoryResponseSchema, signal });
}

export function previewAi(question?: string): Promise<AiPreview> {
  return api('/api/ai/preview', {
    method: 'POST',
    body: question === undefined ? {} : { question },
    schema: aiPreviewSchema,
  });
}

export function analyzeAi(): Promise<AiAnalyzeResponse> {
  return api('/api/ai/analyze', { method: 'POST', body: {}, schema: aiAnalyzeResponseSchema });
}

export function askAi(question: string): Promise<AiAskResponse> {
  return api('/api/ai/ask', { method: 'POST', body: { question }, schema: aiAskResponseSchema });
}

// M24 extras: "Warum?" on alerts and the AI row in the command palette.

/** Stage 1 (no key): hints, next step and the next step as a suggestion. */
export function fetchAlertExplain(id: string, signal?: AbortSignal): Promise<AlertExplainResponse> {
  return api(`/api/alerts/${enc(id)}/explain`, { schema: alertExplainResponseSchema, signal });
}

/** "Was geht raus?" for the explain request: exactly what would leave the core. */
export function previewExplain(id: string): Promise<AiPreview> {
  return api(`/api/ai/explain/${enc(id)}/preview`, {
    method: 'POST',
    body: {},
    schema: aiPreviewSchema,
  });
}

export function explainAi(id: string): Promise<AiExplainResponse> {
  return api(`/api/ai/explain/${enc(id)}`, {
    method: 'POST',
    body: {},
    schema: aiExplainResponseSchema,
  });
}

/** Only on a click in the palette; the answer's buttons open the normal preview. */
export function askPalette(text: string): Promise<AiPaletteResponse> {
  return api('/api/ai/palette', {
    method: 'POST',
    body: { text },
    schema: aiPaletteResponseSchema,
  });
}

// ---------------------------------------------------------------------------
// Pure helpers

export const AREA_LABEL: Readonly<Record<SuggestionArea, string>> = trRecord(suggestionsDict, {
  security: 'areaSecurity',
  server: 'areaServer',
  docker: 'areaDocker',
  game: 'areaGame',
  setup: 'areaSetup',
});

/** Order of the groups on the page: security first, setup last. */
export const AREA_ORDER: readonly SuggestionArea[] = [
  'security',
  'server',
  'docker',
  'game',
  'setup',
];

/** Shape + text, never colour alone (design/README.md). */
export function severityStatus(s: SuggestionSeverity): { status: Status; label: string } {
  if (s === 'crit') return { status: 'crit', label: 'CRIT' };
  if (s === 'warn') return { status: 'warn', label: 'WARN' };
  return { status: 'info', label: 'INFO' };
}

/** Groups by area in AREA_ORDER; the core already sorts by severity inside. */
export function groupByArea(
  list: readonly Suggestion[],
): { area: SuggestionArea; label: string; items: Suggestion[] }[] {
  return AREA_ORDER.map((area) => ({
    area,
    label: AREA_LABEL[area],
    items: list.filter((s) => s.area === area),
  })).filter((g) => g.items.length > 0);
}

/** "2 CRIT · 3 WARN · 1 INFO", "keine offenen". */
export function countsLine(c: SuggestionListResponse['counts']): string {
  const parts: string[] = [];
  if (c.crit) parts.push(`${formatNumber(c.crit, 0)} CRIT`);
  if (c.warn) parts.push(`${formatNumber(c.warn, 0)} WARN`);
  if (c.info) parts.push(`${formatNumber(c.info, 0)} INFO`);
  return parts.length ? parts.join(' · ') : tr(suggestionsDict)('noneOpenShort');
}

/** Worst open severity as tile status, undefined when none. */
export function worstStatus(c: SuggestionListResponse['counts']): Status | undefined {
  if (c.crit) return 'crit';
  if (c.warn) return 'warn';
  if (c.info) return 'info';
  return undefined;
}

export const PROVIDER_LABEL: Record<AiProvider, string> = {
  anthropic: 'Anthropic (Claude)',
  openai: 'OpenAI',
  ollama: 'Ollama (lokal)',
};

/** "1,20 € von 5,00 € (24 %)". */
export function usageLine(u: AiUsage): string {
  return `${formatEur(u.costEur)} von ${formatEur(u.budgetEur)} (${formatNumber(Math.min(u.percent, 999), 0)} %)`;
}

export function usageStatus(u: AiUsage): { status: Status; label: string } {
  if (u.state === 'exhausted') return { status: 'crit', label: 'AUS' };
  if (u.state === 'warn') return { status: 'warn', label: 'WARN' };
  return { status: 'ok', label: 'OK' };
}

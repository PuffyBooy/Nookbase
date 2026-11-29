import type { AiSettings, Suggestion, SuggestionListResponse } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySuggestion,
  countsLine,
  groupByArea,
  severityStatus,
  suggestionsKey,
  usageLine,
} from '../../lib/suggestions.js';
import { parseBudget, settingsPatch } from '../settings/AiTile.js';
import { ServerSuggestionsTile } from './ServerSuggestionsTile.js';
import { SuggestionRow } from './SuggestionRow.js';
import { SuggestionsPage } from './SuggestionsPage.js';

function html(el: ReactElement, client = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

afterEach(() => vi.unstubAllGlobals());

const TS = '2026-11-26T22:04:00.000Z';

function sug(over: Partial<Suggestion> = {}): Suggestion {
  return {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    source: 'rule',
    ruleId: 'docker.no-limit',
    area: 'docker',
    severity: 'warn',
    title: 'lernplattform auf heimserver ohne CPU-Limit',
    why: 'Ohne Limit kann ein Container alle Kerne belegen und den Rest bremsen.',
    evidence: ['CPU-Limit: keins', '8 Kerne'],
    serverId: 'srv-000001',
    serverName: 'heimserver',
    target: { kind: 'container', id: 'c1', name: 'lernplattform' },
    action: { type: 'container.setCpuLimit', params: { containerId: 'c1', cpus: 4 } },
    firstSeenAt: TS,
    state: 'open',
    snoozedUntil: null,
    ...over,
  } as Suggestion;
}

const list = (suggestions: Suggestion[]): SuggestionListResponse => ({
  suggestions,
  counts: { crit: 0, warn: suggestions.length, info: 0 },
  hidden: 0,
  evaluatedAt: TS,
});

describe('M24 Vorschläge', () => {
  it('shows what and where, severity as shape and text, why and evidence', () => {
    const out = html(<SuggestionRow s={sug()} />);
    expect(out).toContain('lernplattform auf heimserver ohne CPU-Limit');
    expect(out).toContain('heimserver · lernplattform');
    expect(out).toContain('hz-status-warn');
    expect(out).toContain('WARN');
    expect(out).toContain('Ohne Limit kann');
    expect(out).toContain('<li>CPU-Limit: keins</li>');
    expect(out).toContain('Anwenden');
    expect(out).toContain('Später');
    expect(out).toContain('Ausblenden');
    // The row itself has no amber button: amber is only "Anwenden" inside the preview.
    expect(out).not.toContain('hz-btn-primary');
  });

  it('no "Anwenden" without an action, "Wieder zeigen" for a hidden one', () => {
    expect(html(<SuggestionRow s={sug({ action: null })} />)).not.toContain('Anwenden');
    const hidden = html(<SuggestionRow s={sug({ state: 'dismissed' })} />);
    expect(hidden).toContain('Wieder zeigen');
    expect(hidden).toContain('ausgeblendet');
    expect(html(<SuggestionRow s={sug({ source: 'ai', ruleId: null })} />)).toContain('von der KI');
  });

  it('groups by area, security first; counts line and severity', () => {
    const g = groupByArea([
      sug({ area: 'docker' }),
      sug({ id: 'bbbbbbbbbbbbbbbbbbbbbbbb', area: 'security' }),
    ]);
    expect(g.map((x) => x.label)).toEqual(['Sicherheit', 'Docker']);
    expect(countsLine({ crit: 1, warn: 2, info: 0 })).toBe('1 CRIT · 2 WARN');
    expect(countsLine({ crit: 0, warn: 0, info: 0 })).toBe('keine offenen');
    expect(severityStatus('crit')).toEqual({ status: 'crit', label: 'CRIT' });
  });

  it('the page works without the AI module: hint instead of buttons', () => {
    const client = new QueryClient();
    client.setQueryData(suggestionsKey(undefined, false), list([sug()]));
    const out = html(<SuggestionsPage />, client);
    expect(out).toContain('Docker');
    expect(out).toContain('lernplattform auf heimserver ohne CPU-Limit');
    expect(out).toContain('Modul „KI-Vorschläge“');
    expect(out).not.toContain('KI-Analyse');
    expect(out).not.toContain('Frag die Zentrale');
  });

  it('server detail shows the suggestions of the server', () => {
    const client = new QueryClient();
    client.setQueryData(suggestionsKey('srv-000001'), list([]));
    expect(html(<ServerSuggestionsTile serverId="srv-000001" />, client)).toContain(
      'Keine offenen Vorschläge für diesen Server.',
    );
  });

  it('apply posts the typed name only when given', async () => {
    const fn = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ ok: true, actionType: 'server.reboot' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fn);
    await applySuggestion('aaaaaaaaaaaaaaaaaaaaaaaa', 'heimserver');
    await applySuggestion('aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(fn.mock.calls[0]?.[0]).toBe('/api/suggestions/aaaaaaaaaaaaaaaaaaaaaaaa/apply');
    expect(fn.mock.calls[0]?.[1]?.body).toBe('{"confirmName":"heimserver"}');
    expect(fn.mock.calls[1]?.[1]?.body).toBe('{}');
  });
});

describe('M24 Einstellungen → KI', () => {
  const s: AiSettings = {
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    keySet: false,
    ollamaUrl: null,
    budgetEur: 5,
    pseudonymize: true,
    autoAnalysis: { enabled: false, time: '03:30' },
    prices: {},
  };
  const form = {
    provider: 'anthropic' as const,
    model: 'claude-sonnet-5-5',
    ollamaUrl: '',
    budgetEur: 5,
    pseudonymize: true,
    autoEnabled: false,
    autoTime: '03:30',
  };

  it('parses an Austrian budget', () => {
    expect(parseBudget('5')).toBe(5);
    expect(parseBudget('2,50 €')).toBe(2.5);
    expect(parseBudget('-1')).toBeNull();
    expect(parseBudget('1001')).toBeNull();
    expect(parseBudget('abc')).toBeNull();
  });

  it('sends only what changed; a provider switch leaves the model to the core', () => {
    expect(settingsPatch(s, form)).toBeNull();
    expect(settingsPatch(s, { ...form, pseudonymize: false })).toEqual({ pseudonymize: false });
    expect(settingsPatch(s, { ...form, provider: 'openai', model: 'x' })).toEqual({
      provider: 'openai',
    });
    expect(
      settingsPatch(s, { ...form, provider: 'ollama', ollamaUrl: 'http://192.168.1.20:11434' }),
    ).toEqual({ provider: 'ollama', ollamaUrl: 'http://192.168.1.20:11434' });
  });

  it('usage line in euro', () => {
    expect(
      usageLine({
        month: '2026-11',
        costEur: 1.2,
        budgetEur: 5,
        percent: 24,
        state: 'ok',
        requests: 3,
        inputTokens: 0,
        outputTokens: 0,
        requestsLastHour: 1,
        maxRequestsPerHour: 30,
      }),
    ).toBe('1,20 € von 5,00 € (24 %)');
  });
});

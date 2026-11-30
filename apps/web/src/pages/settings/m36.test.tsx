import {
  LOCAL_AI_MODELS,
  type LocalAiModelId,
  type LocalAiStatus,
  type ServerSummary,
} from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  dataLine,
  localAiKey,
  localBusy,
  localStateStatus,
  mbText,
  modelLine,
  verdictStatus,
} from '../../lib/ai-local.js';
import { serversKey } from '../../lib/servers.js';
import { AiLocalSection } from './AiLocalSection.js';

function html(el: ReactElement, client: QueryClient): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

const models = LOCAL_AI_MODELS.map((m) => ({
  id: m.id as LocalAiModelId,
  label: m.label,
  params: m.params,
  sizeBytes: m.sizeBytes,
  ramMb: m.ramMb,
}));

function status(over: Partial<LocalAiStatus> = {}): LocalAiStatus {
  return {
    state: 'none',
    serverId: null,
    serverName: null,
    appId: null,
    model: null,
    pulled: [],
    routing: 'local_then_cloud',
    cloudReady: true,
    cloudHost: 'api.anthropic.com',
    host: null,
    benchmark: null,
    lastError: null,
    models,
    busy: false,
    ...over,
  };
}

function client(s: LocalAiStatus): QueryClient {
  const qc = new QueryClient();
  qc.setQueryData(localAiKey, s);
  qc.setQueryData<Partial<ServerSummary>[]>(serversKey, [
    { id: 'srv-1', name: 'thinkcentre', agentVersion: '0.2.0' },
  ]);
  return qc;
}

describe('M36 Lokale KI helpers', () => {
  it('state and verdict always with text', () => {
    expect(localStateStatus('ready')).toEqual({ status: 'ok', label: 'BEREIT' });
    expect(localStateStatus('error').label).toBe('FEHLER');
    expect(verdictStatus('too_weak')).toEqual({ status: 'crit', label: 'ZU SCHWACH' });
    expect(localBusy('pulling')).toBe(true);
    expect(localBusy('ready')).toBe(false);
  });

  it('Austrian number format', () => {
    expect(mbText(6144)).toBe('6 GB');
    expect(mbText(3584)).toBe('3,5 GB');
    expect(mbText(null)).toBe('unbekannt');
    const m = models.find((x) => x.id === 'qwen2.5:3b-instruct-q4_K_M');
    expect(m && modelLine(m)).toBe('Qwen 2.5 3B · 1,8 GB · 3,5 GB RAM');
  });
});

describe('M36 data line', () => {
  it('claims "Heimnetz" only when the cloud never gets the text', () => {
    const c = { cloudReady: true, cloudHost: 'api.anthropic.com' };
    expect(dataLine({ routing: 'local_only', ...c })).toBe('bleiben im Heimnetz');
    expect(dataLine({ routing: 'local_then_cloud', cloudReady: false, cloudHost: null })).toBe(
      'bleiben im Heimnetz',
    );
    expect(dataLine({ routing: 'local_then_cloud', ...c })).toContain('bei Ausfall an die Cloud');
    expect(dataLine({ routing: 'cloud_only', ...c })).toBe('an die Cloud (api.anthropic.com)');
  });
});

describe('M36 Einstellungen → KI → Lokale KI', () => {
  it('not installed: explains, server choice and check button, no install yet', () => {
    const out = html(<AiLocalSection />, client(status()));
    expect(out).toContain('Lokale KI');
    expect(out).toContain('Optional');
    expect(out).toContain('thinkcentre');
    expect(out).toContain('Leistung prüfen');
    expect(out).not.toContain('Installieren');
  });

  it('ready: state with text, target, home note, benchmark, routing and remove', () => {
    const out = html(
      <AiLocalSection />,
      client(
        status({
          state: 'ready',
          serverId: 'srv-1',
          serverName: 'thinkcentre',
          appId: 'ki-ollama',
          model: 'qwen2.5:3b-instruct-q4_K_M',
          pulled: ['qwen2.5:3b-instruct-q4_K_M'],
          host: '100.64.0.5:11434',
          benchmark: {
            model: 'qwen2.5:3b-instruct-q4_K_M',
            at: '2026-11-30T20:04:00.000Z',
            tokensPerSec: 8.4,
            promptTokensPerSec: 40,
            firstTokenSec: 3,
            verdict: 'ok',
            text: '8,4 Tokens/s: gut für Vorschläge und kurze Fragen.',
          },
        }),
      ),
    );
    expect(out).toContain('BEREIT');
    expect(out).toContain('hz-status-ok');
    expect(out).toContain('100.64.0.5:11434');
    expect(out).toContain('im Heimnetz, bei Ausfall an die Cloud (api.anthropic.com)');
    expect(out).toContain('8,4 Tokens/s');
    expect(out).toContain('Lokal, dann Cloud');
    expect(out).toContain('Nur lokal');
    expect(out).toContain('Nur Cloud');
    expect(out).toContain('Lokale KI entfernen');
    expect(out).toContain('Geschwindigkeit messen');
  });

  it('error: shows the fixed text', () => {
    const out = html(
      <AiLocalSection />,
      client(
        status({
          state: 'error',
          serverId: 'srv-1',
          serverName: 'thinkcentre',
          lastError: 'Modell laden: Ollama ist nicht erreichbar.',
        }),
      ),
    );
    expect(out).toContain('FEHLER');
    expect(out).toContain('Modell laden: Ollama ist nicht erreichbar.');
  });
});

import {
  localAiBenchmarkSchema,
  localAiCheckSchema,
  localAiStatusSchema,
  type LocalAiBenchmark,
  type LocalAiCheck,
  type LocalAiModelId,
  type LocalAiRouting,
  type LocalAiState,
  type LocalAiStatus,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatBytes, formatNumber } from './format.js';
import { tr } from '../i18n/dict.js';
import { settingsAiDict } from '../pages/settings/i18n-ai.js';

/** M36 Lokale KI (docs/M36-LOKALE-KI-PLAN.md): fetchers and pure helpers. */

export const localAiKey = ['ai', 'local'] as const;

export function fetchLocalAi(signal?: AbortSignal): Promise<LocalAiStatus> {
  return api('/api/ai/local', { schema: localAiStatusSchema, signal });
}

export function checkLocalAi(serverId: string): Promise<LocalAiCheck> {
  return api('/api/ai/local/check', {
    method: 'POST',
    body: { serverId },
    schema: localAiCheckSchema,
  });
}

export function installLocalAi(body: {
  serverId: string;
  model: LocalAiModelId;
}): Promise<LocalAiStatus> {
  return api('/api/ai/local/install', { method: 'POST', body, schema: localAiStatusSchema });
}

export function switchLocalModel(model: LocalAiModelId): Promise<LocalAiStatus> {
  return api('/api/ai/local/model', {
    method: 'POST',
    body: { model },
    schema: localAiStatusSchema,
  });
}

export function benchmarkLocalAi(): Promise<LocalAiBenchmark> {
  return api('/api/ai/local/benchmark', {
    method: 'POST',
    body: {},
    schema: localAiBenchmarkSchema,
  });
}

export function saveLocalRouting(routing: LocalAiRouting): Promise<LocalAiStatus> {
  return api('/api/ai/local/routing', {
    method: 'PUT',
    body: { routing },
    schema: localAiStatusSchema,
  });
}

export function removeLocalAi(confirmName: string): Promise<LocalAiStatus> {
  return api('/api/ai/local', {
    method: 'DELETE',
    body: { confirmName },
    schema: localAiStatusSchema,
  });
}

/** Status dot with text (form and text, never only colour). */
export function localStateStatus(state: LocalAiState): { status: Status; label: string } {
  const t = tr(settingsAiDict);
  switch (state) {
    case 'ready':
      return { status: 'ok', label: t('stReady') };
    case 'installing':
      return { status: 'busy', label: t('stInstalling') };
    case 'pulling':
      return { status: 'busy', label: t('stPulling') };
    case 'removing':
      return { status: 'busy', label: t('stRemoving') };
    case 'error':
      return { status: 'crit', label: t('stError') };
    case 'none':
      return { status: 'off', label: t('stOff') };
  }
}

export function verdictStatus(v: LocalAiCheck['verdict']): { status: Status; label: string } {
  const t = tr(settingsAiDict);
  if (v === 'ok') return { status: 'ok', label: t('vOk') };
  if (v === 'weak') return { status: 'warn', label: t('vWeak') };
  return { status: 'crit', label: t('vTooWeak') };
}

export function benchStatus(v: LocalAiBenchmark['verdict']): Status {
  return v === 'ok' ? 'ok' : v === 'slow' ? 'warn' : 'crit';
}

/** "Qwen 2.5 3B · 1,9 GB · 3,5 GB RAM". */
export function modelLine(m: LocalAiStatus['models'][number]): string {
  return `${m.label} · ${formatBytes(m.sizeBytes)} · ${formatNumber(m.ramMb / 1024, 1)} GB RAM`;
}

/** "6,0 GB" from MiB, "unbekannt" for null. */
export function mbText(mb: number | null): string {
  return mb === null ? tr(settingsAiDict)('unknown') : `${formatNumber(mb / 1024, 1)} GB`;
}

/**
 * Where the snapshot goes, honestly: only "im Heimnetz" when the cloud can
 * never get it (local_only, or no cloud key).
 */
export function dataLine(s: Pick<LocalAiStatus, 'routing' | 'cloudReady' | 'cloudHost'>): string {
  const t = tr(settingsAiDict);
  if (s.routing === 'cloud_only') return t('toCloud', { host: s.cloudHost ?? t('noKey') });
  if (s.routing === 'local_then_cloud' && s.cloudReady) {
    return t('homeThenCloud', { host: s.cloudHost ?? '—' });
  }
  return t('stayHome');
}

/** True while the core works in the background (poll the status). */
export function localBusy(state: LocalAiState): boolean {
  return state === 'installing' || state === 'pulling' || state === 'removing';
}

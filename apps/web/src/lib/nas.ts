import {
  nasResponseSchema,
  nasSshScanResponseSchema,
  type NasMountInput,
  type NasMountStatus,
  type NasMountView,
  type NasResponse,
  type NasSshError,
  type NasSshInput,
  type NasSshScanResponse,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatBytes } from './format.js';
import { tr } from '../i18n/dict.js';
import { trLabels } from './labels.js';
import { settingsNasDict } from '../pages/settings/i18n-nas.js';

/** M41 NAS-Integration: /api/storage/nas (api/nas.ts). */
export const nasKey = ['storage', 'nas'] as const;

export function fetchNas(signal?: AbortSignal): Promise<NasResponse> {
  return api('/api/storage/nas', { schema: nasResponseSchema, signal });
}

export function saveNasMount(name: string, body: NasMountInput): Promise<NasResponse> {
  return api(`/api/storage/nas/mounts/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body,
    schema: nasResponseSchema,
  });
}

export function nasMountAction(
  name: string,
  action: 'mount' | 'unmount' | 'remove',
): Promise<NasResponse> {
  const base = `/api/storage/nas/mounts/${encodeURIComponent(name)}`;
  return action === 'remove'
    ? api(base, { method: 'DELETE', schema: nasResponseSchema })
    : api(`${base}/${action}`, { method: 'POST', schema: nasResponseSchema });
}

export function saveNasSsh(body: NasSshInput): Promise<NasResponse> {
  return api('/api/storage/nas/ssh', { method: 'PUT', body, schema: nasResponseSchema });
}

export function nasSshAction(action: 'key' | 'refresh' | 'remove'): Promise<NasResponse> {
  return action === 'remove'
    ? api('/api/storage/nas/ssh', { method: 'DELETE', schema: nasResponseSchema })
    : api(`/api/storage/nas/ssh/${action}`, { method: 'POST', schema: nasResponseSchema });
}

export function scanNasHostKey(): Promise<NasSshScanResponse> {
  return api('/api/storage/nas/ssh/scan', { method: 'POST', schema: nasSshScanResponseSchema });
}

export function trustNasHostKey(fingerprint: string): Promise<NasResponse> {
  return api('/api/storage/nas/ssh/trust', {
    method: 'POST',
    body: { fingerprint },
    schema: nasResponseSchema,
  });
}

export const NAS_MOUNT_ERROR_TEXT: Record<NonNullable<NasMountStatus['error']>, string> = trLabels(
  settingsNasDict,
  {
    cifs_missing: 'mErrCifs',
    auth: 'mErrAuth',
    unreachable: 'errUnreachable',
    busy: 'mErrBusy',
    no_credentials: 'mErrNoCredentials',
    host_exec: 'mErrHostExec',
    failed: 'mErrFailed',
  },
);

export const NAS_SSH_ERROR_TEXT: Record<NasSshError, string> = trLabels(settingsNasDict, {
  not_configured: 'sErrNotConfigured',
  host_key_unknown: 'sErrHostKeyUnknown',
  host_key_mismatch: 'sErrHostKeyMismatch',
  host_key_type: 'sErrHostKeyType',
  auth: 'sErrAuth',
  unreachable: 'errUnreachable',
  timeout: 'sErrTimeout',
  failed: 'sErrFailed',
});

export function mountStatus(m: NasMountView): Status {
  if (!m.online) return 'off';
  const st = m.status?.state;
  if (st === 'mounted') return 'ok';
  if (st === 'read_only') return 'info';
  if (!st) return 'off';
  return 'warn';
}

/** "Eingebunden · 412 GB frei" / "Nicht eingebunden · NAS nicht erreichbar". */
export function mountLine(m: NasMountView): string {
  const s = m.status;
  const t = tr(settingsNasDict);
  if (!s) return m.online ? t('notChecked') : t('serverOffline');
  const state: Record<NasMountStatus['state'], string> = {
    missing: t('notMounted'),
    not_mounted: t('notMounted'),
    mounted: t('mounted'),
    read_only: t('mountedRo'),
    stale: t('stale'),
    foreign: t('foreign'),
  };
  const parts = [state[s.state]];
  if (s.freeBytes !== null) parts.push(t('free', { size: formatBytes(s.freeBytes) }));
  if (s.error) parts.push(NAS_MOUNT_ERROR_TEXT[s.error]);
  return parts.join(' · ');
}

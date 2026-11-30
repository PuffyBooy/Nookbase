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

export const NAS_MOUNT_ERROR_TEXT: Record<NonNullable<NasMountStatus['error']>, string> = {
  cifs_missing: 'cifs-utils fehlt auf dem Server (sudo apt install cifs-utils)',
  auth: 'Benutzer oder Passwort abgelehnt',
  unreachable: 'NAS nicht erreichbar',
  busy: 'Freigabe wird noch benutzt',
  no_credentials: 'Zugangsdaten fehlen, bitte neu speichern',
  host_exec: 'Agent darf keine Host-Befehle ausführen',
  failed: 'Einbinden fehlgeschlagen',
};

export const NAS_SSH_ERROR_TEXT: Record<NasSshError, string> = {
  not_configured: 'SSH ist noch nicht eingerichtet',
  host_key_unknown: 'Host-Schlüssel noch nicht bestätigt',
  host_key_mismatch: 'Host-Schlüssel hat sich geändert, Verbindung abgebrochen',
  host_key_type:
    'NAS bietet keinen ed25519-Host-Schlüssel (in der SSH-Konfiguration des NAS einschalten)',
  auth: 'Schlüssel vom NAS nicht angenommen (authorized_keys prüfen)',
  unreachable: 'NAS nicht erreichbar',
  timeout: 'Zeitüberschreitung',
  failed: 'Abfrage fehlgeschlagen',
};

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
  if (!s) return m.online ? 'Noch nicht geprüft' : 'Server offline';
  const state: Record<NasMountStatus['state'], string> = {
    missing: 'Nicht eingebunden',
    not_mounted: 'Nicht eingebunden',
    mounted: 'Eingebunden',
    read_only: 'Nur lesend eingebunden',
    stale: 'Antwortet nicht',
    foreign: 'Anderer Mount an dieser Stelle',
  };
  const parts = [state[s.state]];
  if (s.freeBytes !== null) parts.push(`${formatBytes(s.freeBytes)} frei`);
  if (s.error) parts.push(NAS_MOUNT_ERROR_TEXT[s.error]);
  return parts.join(' · ');
}

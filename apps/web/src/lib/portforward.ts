import {
  portForwardCheckSchema,
  portForwardViewSchema,
  type PortForwardCheck,
  type PortForwardGame,
  type PortForwardMapping,
  type PortForwardView,
} from '@hz/shared';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { networkDict } from '../pages/network/i18n.js';

const t = tr(networkDict);

/**
 * M32 "Offene Ports" (api/portforward.ts): port mappings the hub opens on the
 * FRITZ!Box for game servers. Step-up routes: api() asks for the code and retries.
 */

export const portForwardKey = ['portforward'] as const;
export const PORTFORWARD_REFRESH_MS = 15_000;

export function fetchPortForward(signal?: AbortSignal): Promise<PortForwardView> {
  return api('/api/portforward', { schema: portForwardViewSchema, signal });
}

export function usePortForward(enabled = true): UseQueryResult<PortForwardView> {
  return useQuery({
    queryKey: portForwardKey,
    queryFn: ({ signal }) => fetchPortForward(signal),
    enabled,
    refetchInterval: PORTFORWARD_REFRESH_MS,
    staleTime: 10_000,
  });
}

export function setPortForwardEnabled(enabled: boolean): Promise<PortForwardView> {
  return api('/api/portforward/settings', {
    method: 'PUT',
    body: { enabled },
    schema: portForwardViewSchema,
  });
}

export function setServerLanIp(serverId: string, lanIp: string | null): Promise<PortForwardView> {
  return api(`/api/portforward/servers/${encodeURIComponent(serverId)}`, {
    method: 'PUT',
    body: { lanIp },
    schema: portForwardViewSchema,
  });
}

export function setGameForward(gameId: string, enabled: boolean): Promise<PortForwardView> {
  return api(`/api/portforward/games/${encodeURIComponent(gameId)}`, {
    method: 'PUT',
    body: { enabled },
    schema: portForwardViewSchema,
  });
}

export function closeMapping(m: Pick<PortForwardMapping, 'proto' | 'externalPort'>) {
  return api(`/api/portforward/mappings/${m.proto}/${m.externalPort}`, {
    method: 'DELETE',
    schema: portForwardViewSchema,
  });
}

export function runPortForwardCheck(): Promise<PortForwardCheck> {
  return api('/api/portforward/check', {
    method: 'POST',
    body: {},
    schema: portForwardCheckSchema,
  });
}

export const GAME_STATE_TEXT: Readonly<Record<PortForwardGame['state'], string>> = trRecord(
  networkDict,
  {
    open: 'gsOpen',
    closed: 'gsClosed',
    off: 'gsOff',
    needs_approval: 'gsNeedsApproval',
    not_eligible: 'gsNotEligible',
    conflict: 'gsConflict',
    error: 'gsError',
  },
);

export function gameStateStatus(s: PortForwardGame['state']): Status {
  switch (s) {
    case 'open':
      return 'ok';
    case 'conflict':
    case 'error':
      return 'crit';
    case 'needs_approval':
      return 'warn';
    default:
      return 'off';
  }
}

export const CHECK_RESULT_STATUS: Record<PortForwardCheck['servers'][number]['result'], Status> = {
  ok: 'ok',
  refused: 'crit',
  conflict: 'warn',
  no_ip: 'warn',
  no_game: 'off',
  error: 'crit',
};

export const CHECK_RESULT_TEXT: Readonly<
  Record<PortForwardCheck['servers'][number]['result'], string>
> = trRecord(networkDict, {
  ok: 'crOk',
  refused: 'crRefused',
  conflict: 'crConflict',
  no_ip: 'crNoIp',
  no_game: 'crNoGame',
  error: 'crError',
});

/** "25565/TCP, 25566/UDP". */
export function portsText(ports: PortForwardGame['ports']): string {
  return ports.map((p) => `${p.port}/${p.proto.toUpperCase()}`).join(', ') || '—';
}

/** Lease in words: "dauerhaft", "1 h", "20 Min", "unbekannt". */
export function leaseText(s: number | null): string {
  if (s === null) return t('leaseUnknown');
  if (s === 0) return t('leasePermanent');
  if (s >= 3600 && s % 3600 === 0) return `${s / 3600} h`;
  return t('min', { n: Math.max(1, Math.round(s / 60)) });
}

/** Hub's own mappings first, then by port. */
export function sortMappings(list: readonly PortForwardMapping[]): PortForwardMapping[] {
  return [...list].sort(
    (a, b) =>
      Number(b.owner === 'zentrale') - Number(a.owner === 'zentrale') ||
      a.externalPort - b.externalPort ||
      a.proto.localeCompare(b.proto),
  );
}

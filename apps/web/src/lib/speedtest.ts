import {
  OOKLA_CLI_VERSION,
  OOKLA_LICENSE_URLS,
  ooklaWithdrawResponseSchema,
  SPEEDTEST_INTERVALS,
  SPEEDTEST_KEEP_DAYS,
  SPEEDTEST_SLOW_STREAK,
  speedtestResponseSchema,
  speedtestSettingsSchema,
  type OoklaWithdrawResponse,
  type ServerSummary,
  type SpeedtestEngine,
  type SpeedtestResponse,
  type SpeedtestResult,
  type SpeedtestSettings,
} from '@hz/shared';
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { api } from './api.js';
import { formatBytes, formatNumber, formatWhen } from './format.js';
import { tr } from '../i18n/dict.js';
import { internetDict } from '../pages/internet/i18n.js';

const tt = tr(internetDict);

/** M20 "Speedtest-Verlauf" (packages/shared/src/api/speedtest.ts). */

export {
  OOKLA_CLI_VERSION,
  OOKLA_LICENSE_URLS,
  SPEEDTEST_INTERVALS,
  SPEEDTEST_KEEP_DAYS,
  SPEEDTEST_SLOW_STREAK,
};
export type { SpeedtestEngine, SpeedtestResponse, SpeedtestResult, SpeedtestSettings };

export type SpeedtestDays = 7 | 30 | 90;
export const SPEEDTEST_RANGES: readonly SpeedtestDays[] = [7, 30, 90];

export const speedtestKey = (days: SpeedtestDays) => ['speedtest', days] as const;
export const speedtestAllKey = ['speedtest'] as const;

const MB = 1024 * 1024;

export function fetchSpeedtest(
  days: SpeedtestDays,
  signal?: AbortSignal,
): Promise<SpeedtestResponse> {
  return api(`/api/speedtest?days=${days}`, { schema: speedtestResponseSchema, signal });
}

export function saveSpeedtestSettings(
  body: Partial<SpeedtestSettings>,
): Promise<SpeedtestSettings> {
  return api('/api/speedtest/settings', {
    method: 'PUT',
    body,
    schema: speedtestSettingsSchema,
  });
}

/** 202 { startedAt }; 409 busy / no_server, 429 within 5 Min of the last start. */
export async function runSpeedtest(): Promise<void> {
  await api('/api/speedtest/run', {
    method: 'POST',
    body: {},
    schema: { parse: (d: unknown): unknown => d },
  });
}

/**
 * Accepts the Ookla license + GDPR terms and installs the CLI on the chosen server.
 * Step-up (TOTP) is asked by api() on `step_up_required`.
 */
export function installOokla(): Promise<SpeedtestSettings> {
  return api('/api/speedtest/ookla/install', {
    method: 'POST',
    body: { acceptLicense: true, acceptGdpr: true },
    schema: speedtestSettingsSchema,
  });
}

/** Withdraws the acceptance; Cloudflare measures again, the server deletes the CLI. */
export function withdrawOokla(): Promise<OoklaWithdrawResponse> {
  return api('/api/speedtest/ookla', { method: 'DELETE', schema: ooklaWithdrawResponseSchema });
}

// ---------------------------------------------------------------------------
// Texts (pure, unit tested)

export function engineName(e: SpeedtestEngine): string {
  return e === 'ookla' ? 'Ookla Speedtest' : 'Cloudflare';
}

/** Second line of a table row: "Zeitplan · Ookla · Magenta · Wien", "von Hand · Cloudflare · VIE". */
export function resultSource(r: SpeedtestResult): string {
  const parts = [r.trigger === 'manual' ? tt('manual') : tt('schedule')];
  parts.push(
    r.fallback ? tt('ooklaFailed', { engineName: engineName(r.engine) }) : engineName(r.engine),
  );
  const where = r.engine === 'ookla' ? r.location : r.colo;
  if (where) parts.push(where);
  return parts.join(' · ');
}

/** Footer of the summary tile. */
export function engineFooter(r: Pick<SpeedtestResponse, 'engine'>): string {
  return r.engine === 'ookla' ? tt('withOoklaSpeedtestSpeedtest') : tt('againstSpeedCloudflareCom');
}

/** State of the Ookla engine in one sentence. */
export function ooklaStatus(
  s: SpeedtestSettings,
  servers: readonly Pick<ServerSummary, 'id' | 'name'>[],
  now: Date,
): { tone: 'ok' | 'info' | 'warn'; text: string } {
  const name = (id: string) => servers.find((x) => x.id === id)?.name ?? tt('unknownServer');
  const { acceptedAt, installed } = s.ookla;
  if (acceptedAt === null) {
    return { tone: 'info', text: tt('notActivatedUntilThen') };
  }
  const accepted = tt('termsAccepted', { when: formatWhen(new Date(acceptedAt), now) });
  if (installed === null) {
    return {
      tone: 'warn',
      text: tt('butNotInstalledUntil', { accepted }),
    };
  }
  if (installed.version !== OOKLA_CLI_VERSION) {
    return {
      tone: 'warn',
      text: tt('versionIsOutdatedPlease', { accepted, version: installed.version }),
    };
  }
  if (s.serverId !== null && installed.serverId !== s.serverId) {
    return {
      tone: 'warn',
      text: tt('installedOnNotOn', { accepted, name: name(installed.serverId) }),
    };
  }
  if (s.engine !== 'ookla') {
    return { tone: 'info', text: tt('installedButCloudflareIs', { accepted }) };
  }
  return {
    tone: 'ok',
    text: tt('versionInstalledOn', {
      accepted,
      version: installed.version,
      name: name(installed.serverId),
    }),
  };
}

/** Parses the optional Ookla server id: empty = nearest server. */
export function parseOoklaServerId(
  raw: string,
): { ok: true; value: number | null } | { ok: false } {
  const t = raw.trim();
  if (!t) return { ok: true, value: null };
  if (!/^[1-9][0-9]{0,9}$/.test(t)) return { ok: false };
  const n = Number(t);
  if (n > 2_147_483_647) return { ok: false };
  return { ok: true, value: n };
}

/** "93,4 Mbit/s", "312 Mbit/s", "1,25 Gbit/s", "—". */
export function formatMbps(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  if (v >= 1000) return `${formatNumber(v / 1000, 2)} Gbit/s`;
  return `${formatNumber(v, v >= 100 ? 0 : 1)} Mbit/s`;
}

/** Number part of formatMbps for Metric (value + unit). */
export function mbpsParts(v: number | null | undefined): { value: string; unit: string } {
  if (v == null || !Number.isFinite(v)) return { value: '—', unit: '' };
  if (v >= 1000) return { value: formatNumber(v / 1000, 2), unit: 'Gbit/s' };
  return { value: formatNumber(v, v >= 100 ? 0 : 1), unit: 'Mbit/s' };
}

/** "12 ms", "4,2 ms". */
export function formatMs(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${formatNumber(v, v >= 10 ? 0 : 1)} ms`;
}

export function intervalLabel(h: number): string {
  return h === 1 ? tt('everyHour') : tt('everyH', { h });
}

/** "bis zu 200 MB pro Messung · bei alle 6 Std bis zu 23,4 GB im Monat". */
export function trafficText(s: Pick<SpeedtestSettings, 'maxMb' | 'intervalHours'>): string {
  const perTest = 2 * s.maxMb * MB;
  const perMonth = perTest * (24 / s.intervalHours) * 30;
  return tt('upToPerMeasurement', {
    bytes: formatBytes(perTest),
    intervalLabel: intervalLabel(s.intervalHours),
    bytes2: formatBytes(perMonth),
  });
}

/** At most `max` bars: averages neighbouring ok results; failed results are left out. */
export function downloadBars(
  results: readonly SpeedtestResult[],
  pick: (r: SpeedtestResult) => number | null = (r) => r.downloadMbps,
  max = 60,
): number[] {
  const values = results
    .filter((r) => r.ok)
    .map(pick)
    .filter((v): v is number => v != null);
  if (values.length <= max) return values;
  const size = values.length / max;
  const out: number[] = [];
  for (let i = 0; i < max; i++) {
    const chunk = values.slice(Math.floor(i * size), Math.floor((i + 1) * size));
    out.push(chunk.reduce((a, b) => a + b, 0) / Math.max(1, chunk.length));
  }
  return out;
}

/** True when the result is below one of the set thresholds. */
export function isSlow(
  r: SpeedtestResult,
  s: Pick<SpeedtestSettings, 'minDownMbps' | 'minUpMbps'>,
): boolean {
  if (!r.ok) return false;
  if (s.minDownMbps != null && r.downloadMbps != null && r.downloadMbps < s.minDownMbps)
    return true;
  return s.minUpMbps != null && r.uploadMbps != null && r.uploadMbps < s.minUpMbps;
}

/** Statussatz: last result first. */
export function speedtestSentence(r: SpeedtestResponse | undefined): {
  em: string | null;
  rest: string;
} {
  if (!r) return { em: null, rest: tt('speedTest') };
  if (!r.settings.serverId) return { em: null, rest: tt('speedTestNoServer') };
  const last = r.results[r.results.length - 1];
  if (!last) return { em: null, rest: tt('noMeasurementYet') };
  if (!last.ok)
    return { em: tt('lastMeasurementFailed'), rest: last.error ? ` · ${last.error}` : '' };
  const text = `${formatMbps(last.downloadMbps)} Download, ${formatMbps(last.uploadMbps)} Upload`;
  if (isSlow(last, r.settings)) {
    const want = r.settings.minDownMbps;
    return {
      em: tt('internetSlow', {
        mbps: formatMbps(last.downloadMbps),
        v: want != null ? tt('insteadOf', { number: formatNumber(want, 1) }) : '',
      }),
      rest: '',
    };
  }
  return { em: null, rest: `${text}.` };
}

/** "23:04 · von Hand" for the table. */
export function resultWhen(r: SpeedtestResult, now: Date): string {
  return formatWhen(new Date(r.at), now);
}

/** Parses a threshold field: empty = no threshold. */
export function parseThreshold(raw: string): { ok: true; value: number | null } | { ok: false } {
  const t = raw.trim().replace(',', '.');
  if (!t) return { ok: true, value: null };
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0 || n > 100_000) return { ok: false };
  return { ok: true, value: n };
}

/** History of the chosen range; polled faster while a test runs. */
export function useSpeedtest(
  days: SpeedtestDays,
  enabled = true,
): UseQueryResult<SpeedtestResponse> {
  return useQuery({
    queryKey: speedtestKey(days),
    queryFn: ({ signal }) => fetchSpeedtest(days, signal),
    enabled,
    placeholderData: keepPreviousData,
    refetchInterval: (q) => (q.state.data?.running ? 3_000 : 60_000),
  });
}

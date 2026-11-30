import {
  errorResponseSchema,
  PRINTER_MODELS,
  PRINTER_UPLOAD_MAX_BYTES,
  printerFilesResponseSchema,
  printerHistoryResponseSchema,
  printerListResponseSchema,
  printerProbeResponseSchema,
  printerViewSchema,
  printerWallResponseSchema,
  printJobListResponseSchema,
  printJobViewSchema,
  type PrintJobApproveRequest,
  type PrintJobListResponse,
  type PrintJobState,
  type PrintJobView,
  type PrinterControlRequest,
  type PrinterCreateRequest,
  type PrinterFilesResponse,
  type PrinterHistoryResponse,
  type PrinterJobState,
  type PrinterListResponse,
  type PrinterModel,
  type PrinterPrintRequest,
  type PrinterProbeResponse,
  type PrinterSpeed,
  type PrinterTrustRequest,
  type PrinterUpdateRequest,
  type PrinterView,
  type PrinterWallResponse,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api, ApiError } from './api.js';
import { formatNumber, formatTime } from './format.js';
import { tr } from '../i18n/dict.js';
import { printerDict } from '../pages/printer/i18n.js';
import { lazyLabels } from './lazyLabels.js';

const t = tr(printerDict);

/** M30 3D-Drucker Bambu Lab (packages/shared/src/api/printer.ts). */

export type { PrinterView, PrinterWallResponse, PrinterHistoryResponse, PrinterFilesResponse };
export { PRINTER_MODELS, PRINTER_UPLOAD_MAX_BYTES };

export const printersKey = ['printer'] as const;
export const printerFilesKey = (id: string) => ['printer', id, 'files'] as const;
export const printerHistoryKey = (id: string) => ['printer', id, 'history'] as const;
export const printerWallKey = ['printer', 'wall'] as const;
export const printJobsKey = ['printer', 'jobs'] as const;
export type { PrintJobView };

const none = { parse: (d: unknown): unknown => d };

export function fetchPrinters(signal?: AbortSignal): Promise<PrinterListResponse> {
  return api('/api/printer', { schema: printerListResponseSchema, signal });
}

export function createPrinter(body: PrinterCreateRequest): Promise<PrinterView> {
  return api('/api/printer', { method: 'POST', body, schema: printerViewSchema });
}

export function updatePrinter(id: string, body: PrinterUpdateRequest): Promise<PrinterView> {
  return api(`/api/printer/${id}`, { method: 'PUT', body, schema: printerViewSchema });
}

export async function deletePrinter(id: string): Promise<void> {
  await api(`/api/printer/${id}`, { method: 'DELETE', schema: none });
}

export function probePrinter(id: string): Promise<PrinterProbeResponse> {
  return api(`/api/printer/${id}/probe`, {
    method: 'POST',
    body: {},
    schema: printerProbeResponseSchema,
  });
}

export function trustPrinter(id: string, body: PrinterTrustRequest): Promise<PrinterView> {
  return api(`/api/printer/${id}/trust`, { method: 'POST', body, schema: printerViewSchema });
}

export async function controlPrinter(id: string, body: PrinterControlRequest): Promise<void> {
  await api(`/api/printer/${id}/control`, { method: 'POST', body, schema: none });
}

/** Step-up (api() asks) plus the printer name. */
export async function stopPrinter(id: string, confirmName: string): Promise<void> {
  await api(`/api/printer/${id}/stop`, { method: 'POST', body: { confirmName }, schema: none });
}

/** Step-up (api() asks). */
export async function startPrint(id: string, body: PrinterPrintRequest): Promise<void> {
  await api(`/api/printer/${id}/print`, { method: 'POST', body, schema: none });
}

export function fetchPrinterFiles(id: string, signal?: AbortSignal): Promise<PrinterFilesResponse> {
  return api(`/api/printer/${id}/files`, { schema: printerFilesResponseSchema, signal });
}

export async function deletePrinterFile(id: string, name: string): Promise<void> {
  await api(`/api/printer/${id}/files/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    schema: none,
  });
}

export function fetchPrinterHistory(
  id: string,
  signal?: AbortSignal,
): Promise<PrinterHistoryResponse> {
  return api(`/api/printer/${id}/history`, { schema: printerHistoryResponseSchema, signal });
}

export function fetchPrintJobs(signal?: AbortSignal): Promise<PrintJobListResponse> {
  return api('/api/printer/jobs', { schema: printJobListResponseSchema, signal });
}

/** Step-up (api() asks). Sends the friend's file to the printer and starts it. */
export function approvePrintJob(id: string, body: PrintJobApproveRequest): Promise<PrintJobView> {
  return api(`/api/printer/jobs/${id}/approve`, {
    method: 'POST',
    body,
    schema: printJobViewSchema,
  });
}

export function rejectPrintJob(id: string): Promise<PrintJobView> {
  return api(`/api/printer/jobs/${id}/reject`, {
    method: 'POST',
    body: {},
    schema: printJobViewSchema,
  });
}

export const JOB_STATE_TEXT: Record<PrintJobState, string> = lazyLabels(t, {
  pending: 'jobPending',
  sending: 'jobSending',
  printing: 'jobPrinting',
  finished: 'jobFinished',
  failed: 'jobFailed',
  rejected: 'jobRejected',
  withdrawn: 'jobWithdrawn',
});

export function fetchPrinterWall(signal?: AbortSignal): Promise<PrinterWallResponse> {
  return api('/api/printer/wall', { schema: printerWallResponseSchema, signal, quiet401: true });
}

/** Same rule as the core (printerFileNameSchema): only .3mf/.gcode, no folders. */
export function uploadNameError(file: { name: string; size: number }): string | null {
  if (!/^[A-Za-z0-9_()-][A-Za-z0-9 _.()-]*\.(?:3mf|gcode)$/i.test(file.name)) {
    return t('uploadName');
  }
  if (file.name.includes('..') || file.name.length > 120) return t('uploadBadName');
  if (file.size < 1) return t('uploadEmpty');
  if (file.size > PRINTER_UPLOAD_MAX_BYTES) return t('uploadTooBig');
  return null;
}

/** Raw upload (application/octet-stream), same origin, cookie session. */
export async function uploadPrinterFile(id: string, file: File): Promise<PrinterFilesResponse> {
  let res: Response;
  try {
    res = await fetch(`/api/printer/${id}/files?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream', accept: 'application/json' },
      body: file,
    });
  } catch {
    throw new ApiError(0, 'network');
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const e = errorResponseSchema.safeParse(data);
    throw new ApiError(
      res.status,
      e.success ? e.data.error : res.status === 413 ? 'invalid_input' : 'internal',
      undefined,
      e.success ? e.data.message : undefined,
    );
  }
  const parsed = printerFilesResponseSchema.safeParse(data);
  if (!parsed.success) throw new ApiError(res.status, 'bad_response');
  return parsed.data;
}

export const STATE_TEXT: Record<PrinterJobState, string> = lazyLabels(t, {
  idle: 'stateIdle',
  prepare: 'statePrepare',
  printing: 'statePrinting',
  paused: 'statePaused',
  finished: 'stateFinished',
  failed: 'stateFailed',
  unknown: 'stateUnknown',
});

export const SPEED_TEXT: Record<PrinterSpeed, string> = lazyLabels(t, {
  silent: 'speedSilent',
  standard: 'speedStandard',
  sport: 'speedSport',
  ludicrous: 'speedLudicrous',
});

export const MODEL_OPTIONS = (Object.keys(PRINTER_MODELS) as PrinterModel[]).map((m) => ({
  value: m,
  label: PRINTER_MODELS[m].label,
}));

const PROBLEM_TEXT: Record<NonNullable<PrinterView['problem']>, string> = lazyLabels(t, {
  agent_offline: 'problemAgentOffline',
  agent_outdated: 'problemAgentOutdated',
  not_trusted: 'problemNotTrusted',
  no_code: 'problemNoCode',
});

const CONNECTION_TEXT: Partial<Record<string, string>> = lazyLabels(t, {
  connecting: 'connConnecting',
  offline: 'connOffline',
  auth_failed: 'connAuthFailed',
  pin_mismatch: 'connPinMismatch',
});

/** Shape and text of the printer status (never color alone). */
export function printerStatus(p: Pick<PrinterView, 'live' | 'problem'>): {
  status: Status;
  label: string;
} {
  if (p.problem)
    return {
      status: p.problem === 'agent_offline' ? 'off' : 'warn',
      label: PROBLEM_TEXT[p.problem],
    };
  const l = p.live;
  if (!l) return { status: 'off', label: t('noData') };
  if (l.connection !== 'online') {
    return {
      status: l.connection === 'connecting' ? 'busy' : l.connection === 'offline' ? 'off' : 'crit',
      label: CONNECTION_TEXT[l.connection] ?? t('notConnected'),
    };
  }
  switch (l.state) {
    case 'printing':
    case 'prepare':
      return { status: 'busy', label: STATE_TEXT[l.state] };
    case 'paused':
      return { status: 'warn', label: STATE_TEXT.paused };
    case 'failed':
      return { status: 'crit', label: STATE_TEXT.failed };
    case 'finished':
    case 'idle':
      return { status: 'ok', label: STATE_TEXT[l.state] };
    default:
      return { status: 'info', label: STATE_TEXT.unknown };
  }
}

/** "1 h 05 min", "12 min". */
export function formatMinutes(min: number | null | undefined): string {
  if (min === null || min === undefined) return '–';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h ${String(min % 60).padStart(2, '0')} min`;
}

/** "fertig um 23:04". */
export function finishText(finishAt: string | null): string | null {
  return finishAt ? t('finishAt', { time: formatTime(new Date(finishAt)) }) : null;
}

/** "219,5 / 220 °C". */
export function tempPair(t: { current: number; target: number } | null): string {
  if (!t) return '–';
  const f = (n: number) => formatNumber(n, 1);
  return t.target > 0 ? `${f(t.current)} / ${f(t.target)} °C` : `${f(t.current)} °C`;
}

export function isActive(p: PrinterView): boolean {
  const s = p.live?.state;
  return s === 'printing' || s === 'paused' || s === 'prepare';
}

export function canControl(p: PrinterView): boolean {
  return p.controlEnabled && p.problem === null && p.live?.connection === 'online';
}

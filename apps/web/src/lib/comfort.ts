import {
  newDevicesResponseSchema,
  problemsResponseSchema,
  tidyPreviewResponseSchema,
  tidyRunResponseSchema,
  type NewDevicesResponse,
  type Problem,
  type ProblemsResponse,
  type TidyOutcome,
  type TidyPreviewResponse,
  type TidyRunRequest,
  type TidyRunResponse,
} from '@hz/shared';
import { api } from './api.js';

/** M39 Komfort (packages/shared/src/api/comfort.ts, docs/M39-KOMFORT-PLAN.md). */

export type { NewDevicesResponse, Problem, ProblemsResponse, TidyPreviewResponse, TidyRunResponse };

export const problemsKey = (serverId?: string) => ['problems', serverId ?? 'all'] as const;
export const newDevicesKey = ['devices', 'new'] as const;

export const PROBLEMS_PATH = '/problems';
export const CLEANUP_PATH = '/cleanup';
export const UPDATE_ASSISTANT_PATH = '/update-assistant';

/** Link with the server preselected ("/cleanup?server=abc"). */
export function withServer(path: string, serverId?: string | null): string {
  return serverId ? `${path}?server=${encodeURIComponent(serverId)}` : path;
}

export function fetchProblems(serverId?: string, signal?: AbortSignal): Promise<ProblemsResponse> {
  const q = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
  return api(`/api/problems${q}`, { schema: problemsResponseSchema, signal });
}

export function fetchNewDevices(signal?: AbortSignal): Promise<NewDevicesResponse> {
  return api('/api/devices/new', { schema: newDevicesResponseSchema, signal });
}

export function dismissDevice(id: string): Promise<NewDevicesResponse> {
  return api(`/api/devices/new/${encodeURIComponent(id)}/dismiss`, {
    method: 'POST',
    body: {},
    schema: newDevicesResponseSchema,
  });
}

export function fetchTidyPreview(serverId: string): Promise<TidyPreviewResponse> {
  return api(`/api/tidy/${encodeURIComponent(serverId)}/preview`, {
    method: 'POST',
    body: {},
    schema: tidyPreviewResponseSchema,
  });
}

/** Step-up is asked by the api layer when the core answers step_up_required. */
export function runTidy(serverId: string, body: TidyRunRequest): Promise<TidyRunResponse> {
  return api(`/api/tidy/${encodeURIComponent(serverId)}`, {
    method: 'POST',
    body,
    schema: tidyRunResponseSchema,
  });
}

/** "2 kritisch, 1 Warnung", "Alles in Ordnung". */
export function problemsSummary(p: Pick<ProblemsResponse, 'counts'>): string {
  const parts: string[] = [];
  if (p.counts.crit > 0) parts.push(`${p.counts.crit} kritisch`);
  if (p.counts.warn > 0)
    parts.push(`${p.counts.warn} ${p.counts.warn === 1 ? 'Warnung' : 'Warnungen'}`);
  return parts.length ? parts.join(', ') : 'Alles in Ordnung';
}

// ---- Aufräumen selection ---------------------------------------------------------------

export interface TidySelection {
  images: ReadonlySet<string>;
  volumes: ReadonlySet<string>;
  containers: ReadonlySet<string>;
  system: ReadonlySet<string>;
}

export const EMPTY_SELECTION: TidySelection = {
  images: new Set(),
  volumes: new Set(),
  containers: new Set(),
  system: new Set(),
};

export type TidyGroup = keyof TidySelection;

export function toggleIn(
  sel: TidySelection,
  group: TidyGroup,
  ref: string,
  on: boolean,
): TidySelection {
  const next = new Set(sel[group]);
  if (on) next.add(ref);
  else next.delete(ref);
  return { ...sel, [group]: next };
}

export function selectionCount(sel: TidySelection): number {
  return sel.images.size + sel.volumes.size + sel.containers.size + sel.system.size;
}

/** Known bytes of the selection (volumes without a size count 0). */
export function selectionBytes(p: TidyPreviewResponse, sel: TidySelection): number {
  return (
    p.images.filter((i) => sel.images.has(i.id)).reduce((n, i) => n + i.sizeBytes, 0) +
    p.volumes.filter((v) => sel.volumes.has(v.name)).reduce((n, v) => n + (v.sizeBytes ?? 0), 0) +
    p.system.filter((s) => sel.system.has(s.kind)).reduce((n, s) => n + s.bytes, 0)
  );
}

/** Only refs that are in the preview go out (a stale selection is dropped). */
export function selectionRequest(p: TidyPreviewResponse, sel: TidySelection): TidyRunRequest {
  return {
    images: p.images.filter((i) => sel.images.has(i.id)).map((i) => i.id),
    volumes: p.volumes.filter((v) => sel.volumes.has(v.name)).map((v) => v.name),
    containers: p.containers.filter((c) => sel.containers.has(c.id)).map((c) => c.id),
    system: p.system.filter((s) => sel.system.has(s.kind)).map((s) => s.kind),
  };
}

/** Lines of the confirm dialog: exactly what will be removed. */
export function selectionEntries(p: TidyPreviewResponse, sel: TidySelection): string[] {
  const r = selectionRequest(p, sel);
  return [
    ...p.containers.filter((c) => r.containers.includes(c.id)).map((c) => `Container ${c.name}`),
    ...p.images.filter((i) => r.images.includes(i.id)).map((i) => `Image ${i.label}`),
    ...p.volumes
      .filter((v) => r.volumes.includes(v.name))
      .map((v) => `Volume ${v.name} (mit Daten)`),
    ...p.system.filter((s) => r.system.includes(s.kind)).map((s) => s.label),
  ];
}

export const TIDY_OUTCOME: Record<
  TidyOutcome,
  { status: 'ok' | 'warn' | 'crit' | 'off'; label: string }
> = {
  done: { status: 'ok', label: 'entfernt' },
  in_use: { status: 'warn', label: 'inzwischen benutzt, bleibt' },
  protected: { status: 'off', label: 'geschützt, bleibt' },
  running: { status: 'warn', label: 'läuft, bleibt' },
  not_offered: { status: 'off', label: 'nicht zum Aufräumen vorgesehen, bleibt' },
  gone: { status: 'off', label: 'schon weg' },
  failed: { status: 'crit', label: 'fehlgeschlagen' },
};

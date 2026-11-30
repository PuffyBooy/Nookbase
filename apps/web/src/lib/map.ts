import {
  MAP_CORE_ID,
  mapResponseSchema,
  type MapEdge,
  type MapEdgeKind,
  type MapNode,
  type MapNodeKind,
  type MapResponse,
  type MapStatus,
} from '@hz/shared';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api } from './api.js';
import { checksKey } from './checks.js';
import { containersKey } from './containers.js';
import { gamesKey } from './games.js';
import { useLiveTopic } from './live.js';
import { serversKey } from './servers.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { mapDict } from '../pages/map/i18n.js';

const t = tr(mapDict);

/** M37 Live-Karte (packages/shared/src/api/map.ts, docs/M37-LIVE-KARTE-PLAN.md). */

export type { MapEdge, MapNode, MapResponse, MapStatus };
export { MAP_CORE_ID };

export const mapKey = ['map'] as const;

export function fetchMap(signal?: AbortSignal): Promise<MapResponse> {
  return api('/api/map', { schema: mapResponseSchema, signal });
}

/** Live topics whose changes move the map. */
const LIVE_KEYS: readonly (readonly string[])[] = [serversKey, containersKey, gamesKey, checksKey];
/** At most one refetch of the map in this interval while live updates arrive. */
export const MAP_REFRESH_MS = 10_000;

/** Fields of the live items that the map shows; other changes (CPU, RAM) do not refetch. */
const MAP_FIELDS = ['id', 'status', 'connected', 'state', 'containersRunning', 'containersTotal'];

/**
 * Signature of a live list: only what changes the map (status, connection, counts,
 * items added or removed). Metrics every 10 s keep the same signature.
 */
export function liveSignature(data: unknown): string {
  if (!Array.isArray(data)) return '';
  return data
    .map((item: unknown) => {
      if (!item || typeof item !== 'object') return '';
      const o = item as Record<string, unknown>;
      return MAP_FIELDS.map((f) => String(o[f] ?? '')).join(':');
    })
    .join('|');
}

/**
 * The map, kept live: the existing live topics write servers, containers, games and
 * checks into the query cache. When their status, connection or counts change, the
 * map is fetched again (leading edge, then at most every 10 s). Integrations and Home
 * Assistant change slowly and come with the 30 s poll.
 */
export function useMap(gamesOn: boolean): UseQueryResult<MapResponse> {
  useLiveTopic('servers');
  useLiveTopic('containers');
  useLiveTopic('checks');
  useLiveTopic(gamesOn ? 'games' : null);
  const qc = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = 0;
    const seen = new Map<string, string>();
    const refetch = () => {
      timer = null;
      last = Date.now();
      void qc.invalidateQueries({ queryKey: mapKey, exact: true });
    };
    const unsub = qc.getQueryCache().subscribe((ev) => {
      if (ev.type !== 'updated' || ev.action.type !== 'success') return;
      const key = ev.query.queryKey;
      const live = LIVE_KEYS.find(
        (k) => k.length === key.length && k.every((p, i) => key[i] === p),
      );
      if (!live) return;
      const name = live.join('/');
      const sig = liveSignature(ev.query.state.data);
      const before = seen.get(name);
      seen.set(name, sig);
      // The first list is the state the map was built from; only changes count.
      if (before === undefined || before === sig || timer) return;
      const wait = last + MAP_REFRESH_MS - Date.now();
      if (wait <= 0) refetch();
      else timer = setTimeout(refetch, wait);
    });
    return () => {
      unsub();
      if (timer) clearTimeout(timer);
    };
  }, [qc]);
  return useQuery({
    queryKey: mapKey,
    queryFn: ({ signal }) => fetchMap(signal),
    refetchInterval: 30_000,
  });
}

// ---- texts ------------------------------------------------------------------------

export const KIND_LABEL: Readonly<Record<MapNodeKind, string>> = trRecord(mapDict, {
  core: 'kCore',
  server: 'kServer',
  cloud: 'kCloud',
  nas: 'kNas',
  stack: 'kStack',
  container: 'kContainer',
  game: 'kGame',
  ingress: 'kIngress',
  integration: 'kIntegration',
  homeassistant: 'kHome',
  backup: 'kBackup',
  check: 'kCheck',
});

export const EDGE_LABEL: Readonly<Record<MapEdgeKind, string>> = trRecord(mapDict, {
  tailscale: 'eTailscale',
  relay: 'eRelay',
  backup: 'eBackup',
  integration: 'eIntegration',
  check: 'eCheck',
});

/** One sentence for the page head; problems first. */
export function mapSentence(map: MapResponse | undefined): string {
  if (!map) return t('sentenceNone');
  const bad = map.nodes.filter((n) => n.status === 'crit').length;
  const warn = map.nodes.filter((n) => n.status === 'warn').length;
  const down = map.edges.filter((e) => !e.up).length;
  if (bad > 0) return t(bad === 1 ? 'downOne' : 'downMany', { n: bad });
  if (warn > 0) return t(warn === 1 ? 'warnOne' : 'warnMany', { n: warn });
  if (down > 0) return t(down === 1 ? 'linkDownOne' : 'linkDownMany', { n: down });
  return t('allConnected');
}

/**
 * Accessible name of a node. It starts with exactly the text the box shows (name, status
 * tag, second line; WCAG 2.5.3 "label in name"), then kind, status and the full texts.
 */
export function nodeAria(
  n: MapNode,
  shown: { label: string; tag: string; second: string | null },
  statusLong: string,
): string {
  const head = [shown.label, shown.tag, shown.second].filter((p): p is string => !!p).join(' ');
  const rest = [
    KIND_LABEL[n.kind],
    shown.label !== n.label ? n.label : null,
    statusLong,
    n.statusText !== statusLong ? n.statusText : null,
    n.sub,
  ].filter((p): p is string => !!p);
  return [head, ...rest].join(', ');
}

// ---- layout -----------------------------------------------------------------------

export const LAYOUT = {
  colW: 220,
  colGap: 40,
  /** Server, core, services. */
  boxH: 60,
  /** Stacks, games, ingress. */
  childH: 52,
  /** Containers. */
  leafH: 36,
  gap: 10,
  indent: 16,
  pad: 16,
  bandGap: 80,
  /** Max. service boxes per row before wrapping. */
  minServicesPerRow: 4,
} as const;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Frame extends Box {
  serverId: string;
}

export interface MapLayout {
  boxes: Map<string, Box>;
  /** One frame per server column: groups the server with everything on it. */
  frames: Frame[];
  width: number;
  height: number;
  /** Bottom of the server row (services, core and every server box above it). */
  head: number;
}

const SERVICE_KINDS: ReadonlySet<MapNodeKind> = new Set([
  'integration',
  'homeassistant',
  'backup',
  'check',
]);
const SERVER_KINDS: ReadonlySet<MapNodeKind> = new Set(['server', 'cloud', 'nas']);
const CHILD_ORDER: Record<MapNodeKind, number> = {
  ingress: 0,
  game: 1,
  stack: 2,
  container: 3,
  core: 9,
  server: 9,
  cloud: 9,
  nas: 9,
  integration: 9,
  homeassistant: 9,
  backup: 9,
  check: 9,
};

function heightOf(kind: MapNodeKind): number {
  if (kind === 'container') return LAYOUT.leafH;
  if (kind === 'stack' || kind === 'game' || kind === 'ingress') return LAYOUT.childH;
  return LAYOUT.boxH;
}

/**
 * Deterministic layout in three bands: services (integrations, Home Assistant,
 * backup target, websites) on top, the core in the middle, one column per server
 * below with its ingress, games, stacks (containers indented) and loose containers.
 * Same nodes in, same boxes out; the order is the order of the API (sorted by name).
 */
export function layoutMap(nodes: readonly MapNode[], colW: number = LAYOUT.colW): MapLayout {
  const L = { ...LAYOUT, colW };
  const boxes = new Map<string, Box>();
  const frames: Frame[] = [];
  const servers = nodes.filter((n) => SERVER_KINDS.has(n.kind));
  const services = nodes.filter((n) => SERVICE_KINDS.has(n.kind));
  const children = new Map<string, MapNode[]>();
  for (const n of nodes) {
    if (!n.parent) continue;
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  const step = L.colW + L.colGap;
  const perRow = Math.max(L.minServicesPerRow, servers.length);
  const serviceRows = Math.ceil(services.length / perRow);
  const cols = Math.max(1, servers.length, Math.min(services.length, perRow));
  const width = cols * step - L.colGap + 2 * L.pad;
  const rowWidth = (n: number) => n * step - L.colGap;
  const left = (n: number) => L.pad + (width - 2 * L.pad - rowWidth(n)) / 2;

  let y = L.pad;
  for (let r = 0; r < serviceRows; r++) {
    const row = services.slice(r * perRow, (r + 1) * perRow);
    const x0 = left(row.length);
    row.forEach((n, i) => boxes.set(n.id, { x: x0 + i * step, y, w: L.colW, h: L.boxH }));
    y += L.boxH + L.gap;
  }
  if (serviceRows > 0) y += L.bandGap - L.gap;

  const core = nodes.find((n) => n.id === MAP_CORE_ID);
  if (core) {
    boxes.set(core.id, { x: left(1), y, w: L.colW, h: L.boxH });
    y += L.boxH + L.bandGap;
  }

  let bottom = y;
  const x0 = left(servers.length);
  servers.forEach((s, i) => {
    const x = x0 + i * step;
    let cy = y;
    boxes.set(s.id, { x, y: cy, w: L.colW, h: L.boxH });
    cy += L.boxH + L.gap;
    const place = (list: readonly MapNode[], depth: number): void => {
      const sorted = [...list].sort((a, b) => CHILD_ORDER[a.kind] - CHILD_ORDER[b.kind]);
      for (const c of sorted) {
        const h = heightOf(c.kind);
        const ix = depth * L.indent;
        boxes.set(c.id, { x: x + ix, y: cy, w: L.colW - ix, h });
        cy += h + L.gap;
        const sub = children.get(c.id);
        if (sub) place(sub, depth + 1);
      }
    };
    place(children.get(s.id) ?? [], 1);
    const fy = y - L.gap / 2;
    frames.push({
      serverId: s.id,
      x: x - L.gap / 2,
      y: fy,
      w: L.colW + L.gap,
      h: cy - fy - L.gap / 2,
    });
    bottom = Math.max(bottom, cy);
  });
  const height = Math.max(bottom, y) + L.pad;
  const head = servers.length > 0 ? y + L.boxH + L.pad : height;
  return { boxes, frames, width, height, head };
}

/** SVG path of an edge; null when one end has no box. */
export function edgePath(e: MapEdge, layout: MapLayout): string | null {
  const a = layout.boxes.get(e.from);
  const b = layout.boxes.get(e.to);
  if (!a || !b) return null;
  // Boxes of one server column share their right edge: a relay between two of them
  // (ingress and game on the same server) runs as an arc on the right.
  const sameColumn = Math.abs(a.x + a.w - (b.x + b.w)) < 1;
  if (e.kind === 'relay' && sameColumn) {
    const ax = a.x + a.w;
    const bx = b.x + b.w;
    const ay = a.y + a.h / 2;
    const by = b.y + b.h / 2;
    const out = Math.max(ax, bx) + 24;
    return `M${ax} ${ay} C${out} ${ay} ${out} ${by} ${bx} ${by}`;
  }
  const up = b.y + b.h <= a.y;
  const ax = a.x + a.w / 2;
  const bx = b.x + b.w / 2;
  const ay = up ? a.y : a.y + a.h;
  const by = up ? b.y + b.h : b.y;
  const my = (ay + by) / 2;
  return `M${ax} ${ay} C${ax} ${my} ${bx} ${my} ${bx} ${by}`;
}

// ---- view (zoom and pan) ----------------------------------------------------------

export interface View {
  x: number;
  y: number;
  k: number;
}

/** Smallest zoom of the zoom buttons, wheel and pinch (labels still readable). */
export const ZOOM_MIN = 0.25;
/** Fitting may go below ZOOM_MIN so that every server stays on screen. */
export const ZOOM_FIT_MIN = 0.04;
export const ZOOM_MAX = 3;

export function clampZoom(k: number, min: number = ZOOM_MIN): number {
  return Math.min(ZOOM_MAX, Math.max(min, k));
}

/**
 * Fits the map into a viewport of w × h (never larger than 1:1). If the whole map
 * only fits below ZOOM_MIN, it fits the width and the top bands down to the server
 * row instead (columns run on below), going under ZOOM_MIN only as far as needed:
 * every server box is on screen and clickable without panning.
 */
export function fitView(layout: MapLayout, w: number, h: number): View {
  if (w <= 0 || h <= 0) return { x: 0, y: 0, k: 1 };
  const wide = w / layout.width;
  let k = Math.min(1, wide, h / layout.height);
  if (k < ZOOM_MIN) k = Math.max(ZOOM_FIT_MIN, Math.min(ZOOM_MIN, wide, h / layout.head));
  return { k, x: (w - layout.width * k) / 2, y: Math.max(0, (h - layout.height * k) / 2) };
}

/**
 * Zoom by `factor` around the viewport point (px, py). Below ZOOM_MIN (after a fit
 * of a big map) zooming out stops at the current zoom; zooming in works as usual.
 */
export function zoomAt(v: View, factor: number, px: number, py: number): View {
  const k = clampZoom(v.k * factor, Math.min(ZOOM_MIN, v.k));
  const f = k / v.k;
  return { k, x: px - (px - v.x) * f, y: py - (py - v.y) * f };
}

/** Centres box `b` in a viewport of w × h at the current zoom. */
export function centerOn(v: View, b: Box, w: number, h: number): View {
  return { k: v.k, x: w / 2 - (b.x + b.w / 2) * v.k, y: h / 2 - (b.y + b.h / 2) * v.k };
}

/** Nodes connected to `id`, with the edge, for the details panel. */
export function neighbours(
  map: MapResponse,
  id: string,
): { edge: MapEdge; node: MapNode; outgoing: boolean }[] {
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const out: { edge: MapEdge; node: MapNode; outgoing: boolean }[] = [];
  for (const e of map.edges) {
    const other = e.from === id ? e.to : e.to === id ? e.from : null;
    const node = other ? byId.get(other) : undefined;
    if (node) out.push({ edge: e, node, outgoing: e.from === id });
  }
  return out;
}

/** Status shape as in design/README.md: ● ok/busy, ◆ warn, ■ crit, ○ off. */
export function statusShape(s: MapStatus): 'circle' | 'diamond' | 'square' | 'ring' {
  if (s === 'warn') return 'diamond';
  if (s === 'crit') return 'square';
  if (s === 'off') return 'ring';
  return 'circle';
}

import { z } from 'zod';

/**
 * M37: Live-Karte des Homelabs (docs/M37-LIVE-KARTE-PLAN.md).
 *
 * GET /api/map (admin session) -> MapResponse. Read only, built from data the core
 * already has (servers, containers, games, relay ingresses, storage, backup target,
 * integrations, Home Assistant, website checks). The web app keeps it live by
 * listening to the existing live topics (`servers`, `containers`, `games`, `checks`)
 * and fetching the map again.
 *
 * The map never carries addresses (no Tailscale or public IPs, no URLs of
 * integrations or checks), tokens or other secret fields: nodes have only a label,
 * a short German sub line, a status and an app link. All objects are strict.
 */

export const MAP_NODE_KINDS = [
  'core',
  'server',
  'cloud',
  'nas',
  'stack',
  'container',
  'game',
  'ingress',
  'integration',
  'homeassistant',
  'backup',
  'check',
] as const;
export const mapNodeKindSchema = z.enum(MAP_NODE_KINDS);
export type MapNodeKind = z.infer<typeof mapNodeKindSchema>;

/** Same values as the other status fields; the UI shows shape + UP/WARN/DOWN/OFF/BOOT. */
export const mapStatusSchema = z.enum(['ok', 'warn', 'crit', 'off', 'busy']);
export type MapStatus = z.infer<typeof mapStatusSchema>;

/** `<kind>:<id>`; ids are the core's own ids (servers, containers, games, checks). */
export const mapNodeIdSchema = z.string().regex(/^[a-z]{2,16}:[A-Za-z0-9_.-]{1,160}$/);

/** Relative app path, e.g. "/servers/abc", "/games/xyz", "/containers?server=abc". */
export const mapHrefSchema = z.string().regex(/^\/[A-Za-z0-9/_?=&.-]{0,200}$/);

export const mapNodeSchema = z.strictObject({
  id: mapNodeIdSchema,
  kind: mapNodeKindSchema,
  /** Technical name, as shown elsewhere ("heimserver", "minecraft", "FRITZ!Box"). */
  label: z.string().min(1).max(160),
  /** Short German line, e.g. "12 von 14 Containern laufen". */
  sub: z.string().max(200).nullable(),
  status: mapStatusSchema,
  /** German long form, e.g. "Läuft", "Offline seit 23:04", "HTTP 503". */
  statusText: z.string().max(200),
  /** Group: server for stacks/containers/games/ingress, stack for its containers. */
  parent: mapNodeIdSchema.nullable(),
  href: mapHrefSchema.nullable(),
});
export type MapNode = z.infer<typeof mapNodeSchema>;

export const MAP_EDGE_KINDS = [
  /** Agent -> core over Tailscale (dashed while not connected). */
  'tailscale',
  /** Relay ingress -> game it forwards to. */
  'relay',
  /** Server -> NAS backup target, core -> backup target (database copy). */
  'backup',
  /** Core polls an integration / Home Assistant. */
  'integration',
  /** Core checks a website or port. */
  'check',
] as const;
export const mapEdgeKindSchema = z.enum(MAP_EDGE_KINDS);
export type MapEdgeKind = z.infer<typeof mapEdgeKindSchema>;

export const mapEdgeSchema = z.strictObject({
  id: z.string().max(400),
  from: mapNodeIdSchema,
  to: mapNodeIdSchema,
  kind: mapEdgeKindSchema,
  /** false: the link is down right now (agent offline, integration failing). */
  up: z.boolean(),
  label: z.string().max(120).nullable(),
});
export type MapEdge = z.infer<typeof mapEdgeSchema>;

/** Upper bounds of one map; the core collapses containers before it gets there. */
export const MAP_MAX_NODES = 5000;
export const MAP_MAX_EDGES = 10000;

export const mapResponseSchema = z.strictObject({
  nodes: z.array(mapNodeSchema).max(MAP_MAX_NODES),
  edges: z.array(mapEdgeSchema).max(MAP_MAX_EDGES),
  generatedAt: z.iso.datetime(),
});
export type MapResponse = z.infer<typeof mapResponseSchema>;

/** Node id of the core itself. */
export const MAP_CORE_ID = 'core:zentrale';

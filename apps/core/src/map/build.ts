import {
  MAP_CORE_ID,
  MAP_MAX_EDGES,
  MAP_MAX_NODES,
  type BackupTargetResponse,
  type CheckSummary,
  type ContainerSummary,
  type GameSummary,
  type HaState,
  type Ingress,
  type IntegrationId,
  type MapEdge,
  type MapNode,
  type MapResponse,
  type MapStatus,
  type ServerSummary,
  type StorageServer,
} from '@hz/shared';

/**
 * M37: builds the homelab map from data the core already has. Pure (no I/O), so the
 * layout input is the same for the same data. Only names, short German texts,
 * statuses and app links go out; never addresses, URLs or secret fields.
 */

export interface MapIntegration {
  id: IntegrationId;
  label: string;
  status: 'ok' | 'error' | 'off';
}

export interface MapInput {
  now: number;
  servers: ServerSummary[];
  containers: ContainerSummary[];
  /** Module games is on: game containers are drawn as their game node. */
  gamesOn: boolean;
  /** Empty while module games is off. */
  games: GameSummary[];
  /** Enabled ingresses only matter; empty while module games is off. */
  ingresses: Ingress[];
  /** Empty while module storage is off. */
  storage: StorageServer[];
  /** null while module storage is off. */
  backupTarget: BackupTargetResponse | null;
  /** Integrations whose module is on. */
  integrations: MapIntegration[];
  /** null while module homeassistant is off. */
  ha: HaState['status'] | null;
  checks: CheckSummary[];
}

const intFmt = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 0 });

const STATUS_TEXT: Record<MapStatus, string> = {
  ok: 'Läuft',
  warn: 'Warnung',
  crit: 'Ausgefallen',
  off: 'Gestoppt',
  busy: 'Startet',
};

const INTEGRATION_HREF: Record<IntegrationId, string> = {
  proxmox: '/vms',
  dnsfilter: '/network',
  fritzbox: '/network',
  uptimekuma: '/websites',
};

/** Ids in node ids: the core's own ids are already [A-Za-z0-9_-]; anything else is cut. */
function safeId(s: string): string {
  const out = s.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 160);
  return out.length > 0 ? out : '_';
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Addresses never reach the map, not even inside a name, an image or a status text:
 * URLs (scheme://…), IPv4 (with port) and IPv6 literals (full form or with `::`, in
 * brackets, with port). Clock times like 23:04:10 are no IPv6 (no `::`, < 8 groups).
 */
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s,;]*/gi;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b/g;
const H = '[0-9a-f]{1,4}';
const IPV6 = new RegExp(
  `\\[?(?<![0-9a-z:])(?:(?:${H}:){7}${H}|(?:${H}(?::${H})*)?::(?:${H}(?::${H})*)?)(?![0-9a-z:])\\]?(?::\\d{1,5})?`,
  'gi',
);
export function noAddr(s: string): string {
  return s.replace(URL_RE, '…').replace(IPV4, '…').replace(IPV6, '…');
}

function text(s: string, max = 200): string {
  const out = clip(noAddr(s), max).trim();
  return out.length > 0 ? out : '…';
}

const byName = (a: string, b: string): number => a.localeCompare(b, 'de');

function serverKind(s: ServerSummary, nas: ReadonlySet<string>): MapNode['kind'] {
  if (nas.has(s.id)) return 'nas';
  if (s.network === 'cloud' || s.network === 'vps') return 'cloud';
  return 'server';
}

function serverStatusText(s: ServerSummary): string {
  const first = s.reasons.find((r) => r.level === 'crit') ?? s.reasons[0];
  if (first) return text(first.text);
  return STATUS_TEXT[s.status];
}

function worst(list: readonly MapStatus[]): MapStatus {
  const order: MapStatus[] = ['crit', 'warn', 'busy', 'ok', 'off'];
  for (const s of order) if (list.includes(s)) return s;
  return 'off';
}

function runningText(running: number, total: number, one: string, many: string): string {
  return `${intFmt.format(running)} von ${intFmt.format(total)} ${total === 1 ? one : many} ${
    running === 1 ? 'läuft' : 'laufen'
  }`;
}

export function buildMap(input: MapInput): MapResponse {
  const nodes: MapNode[] = [];
  const edges: MapEdge[] = [];
  const ids = new Set<string>();
  const add = (n: MapNode): void => {
    if (ids.has(n.id)) return;
    ids.add(n.id);
    nodes.push({
      ...n,
      label: text(n.label, 160),
      sub: n.sub === null ? null : text(n.sub),
      statusText: text(n.statusText),
    });
  };
  const edge = (e: Omit<MapEdge, 'id'>): void => {
    if (!ids.has(e.from) || !ids.has(e.to)) return;
    edges.push({
      ...e,
      label: e.label === null ? null : text(e.label, 120),
      id: `${e.kind}|${e.from}|${e.to}`,
    });
  };

  const online = input.servers.filter((s) => s.connected).length;
  add({
    id: MAP_CORE_ID,
    kind: 'core',
    label: 'Zentrale',
    sub: `${intFmt.format(online)} von ${intFmt.format(input.servers.length)} ${
      input.servers.length === 1 ? 'Agent' : 'Agents'
    } verbunden`,
    status: 'ok',
    statusText: 'Läuft',
    parent: null,
    href: '/',
  });

  // ---- servers ------------------------------------------------------------------
  const nas = new Set(
    input.storage
      .filter((s) => s.storage.platform.kind === 'ugreen' || s.storage.arrays.length > 0)
      .map((s) => s.serverId),
  );
  const storageBad = new Map(
    input.storage.map((s) => [
      s.serverId,
      s.problems.some((p) => p.level === 'crit')
        ? ('crit' as const)
        : s.problems.some((p) => p.level === 'warn')
          ? ('warn' as const)
          : null,
    ]),
  );
  const servers = [...input.servers].sort((a, b) => byName(a.name, b.name));
  const serverNode = (id: string) => `server:${safeId(id)}`;
  for (const s of servers) {
    const kind = serverKind(s, nas);
    const bad = storageBad.get(s.id) ?? null;
    const status: MapStatus = bad ? worst([s.status, bad]) : s.status;
    const parts = [
      kind === 'nas' ? 'NAS' : kind === 'cloud' ? 'Cloud' : null,
      s.containersTotal > 0
        ? runningText(s.containersRunning, s.containersTotal, 'Container', 'Containern')
        : null,
    ].filter((p): p is string => p !== null);
    add({
      id: serverNode(s.id),
      kind,
      label: clip(s.name, 160),
      sub: parts.length > 0 ? parts.join(' · ') : null,
      status,
      statusText: serverStatusText(s),
      parent: null,
      href: `/servers/${safeId(s.id)}`,
    });
    edge({
      from: serverNode(s.id),
      to: MAP_CORE_ID,
      kind: 'tailscale',
      up: s.connected,
      label: s.connected ? 'Tailscale' : 'Tailscale · getrennt',
    });
  }

  // ---- games (before containers, so their containers are not drawn twice) --------
  const gameNode = (id: string) => `game:${safeId(id)}`;
  for (const g of [...input.games].sort((a, b) => byName(a.name, b.name))) {
    if (!ids.has(serverNode(g.serverId))) continue;
    const players = g.players
      ? `${intFmt.format(g.players.online)}/${intFmt.format(g.players.max)} Spieler`
      : null;
    add({
      id: gameNode(g.id),
      kind: 'game',
      label: clip(g.name, 160),
      sub: [g.game, players].filter((p): p is string => !!p).join(' · ') || null,
      status: g.status,
      statusText: text(g.statusText),
      parent: serverNode(g.serverId),
      href: `/games/${safeId(g.id)}`,
    });
  }

  // ---- stacks and containers -----------------------------------------------------
  const containers = [...input.containers]
    .filter((c) => ids.has(serverNode(c.serverId)))
    // A game container is the game node already (module games on).
    .filter((c) => !(input.gamesOn && c.game !== null))
    .sort((a, b) => byName(a.name, b.name));
  const stacks = new Map<string, ContainerSummary[]>();
  for (const c of containers) {
    if (!c.composeProject) continue;
    const key = `${c.serverId}/${c.composeProject}`;
    const list = stacks.get(key) ?? [];
    list.push(c);
    stacks.set(key, list);
  }
  const stackNode = (serverId: string, project: string) =>
    `stack:${safeId(`${serverId}.${project}`)}`;
  for (const [, list] of [...stacks].sort(([a], [b]) => byName(a, b))) {
    const first = list[0];
    if (!first?.composeProject) continue;
    const running = list.filter((c) => c.state === 'running').length;
    add({
      id: stackNode(first.serverId, first.composeProject),
      kind: 'stack',
      label: clip(first.composeProject, 160),
      sub: runningText(running, list.length, 'Container', 'Containern'),
      status: worst(list.map((c) => c.status)),
      statusText:
        running === list.length
          ? 'Läuft'
          : `${intFmt.format(list.length - running)} ${list.length - running === 1 ? 'Container steht' : 'Container stehen'}`,
      parent: serverNode(first.serverId),
      href: '/containers',
    });
  }
  for (const c of containers) {
    add({
      id: `container:${safeId(c.id)}`,
      kind: 'container',
      label: clip(c.name, 160),
      sub: clip(c.image, 200),
      status: c.status,
      statusText: text(c.statusText),
      parent: c.composeProject ? stackNode(c.serverId, c.composeProject) : serverNode(c.serverId),
      href: `/containers/${safeId(c.id)}/logs`,
    });
  }

  // ---- relay ingresses -> games ---------------------------------------------------
  for (const ing of input.ingresses) {
    if (!ing.enabled || !ids.has(serverNode(ing.serverId))) continue;
    const id = `ingress:${safeId(ing.serverId)}`;
    add({
      id,
      kind: 'ingress',
      label: 'Relay-Eingang',
      sub: `Ports ${ing.portFrom}–${ing.portTo} · ${intFmt.format(ing.games.length)} Gameserver`,
      status: ing.connected && ing.capable ? 'ok' : ing.connected ? 'warn' : 'crit',
      statusText: !ing.connected
        ? 'Agent getrennt'
        : ing.capable
          ? 'Leitet weiter'
          : 'Relay im Agent nicht freigegeben',
      parent: serverNode(ing.serverId),
      href: '/games',
    });
    for (const g of ing.games) {
      edge({
        from: id,
        to: gameNode(g.id),
        kind: 'relay',
        up: ing.connected && ing.capable,
        label: 'Relay',
      });
    }
  }

  // ---- backup target ----------------------------------------------------------
  const bt = input.backupTarget;
  if (bt && (bt.settings.serverIds.length > 0 || bt.settings.dbServerId)) {
    const runs = bt.servers.map((s) => s.lastRun).filter((r) => r !== null);
    const failed = runs.filter((r) => !r.ok).length;
    const status: MapStatus = !bt.settings.enabled
      ? 'off'
      : bt.running
        ? 'busy'
        : failed > 0
          ? 'warn'
          : 'ok';
    add({
      id: 'backup:nas',
      kind: 'backup',
      label: 'NAS-Backup-Ziel',
      sub: `Jede Nacht um ${bt.settings.time} · ${intFmt.format(bt.settings.keep)} Kopien`,
      status,
      statusText: !bt.settings.enabled
        ? 'Ausgeschaltet'
        : bt.running
          ? 'Kopiert gerade'
          : failed > 0
            ? `${intFmt.format(failed)} ${failed === 1 ? 'Kopie fehlgeschlagen' : 'Kopien fehlgeschlagen'}`
            : runs.length > 0
              ? 'Letzte Kopie fertig'
              : 'Noch keine Kopie',
      parent: null,
      href: '/settings',
    });
    for (const s of bt.servers) {
      if (!bt.settings.serverIds.includes(s.serverId)) continue;
      edge({
        from: serverNode(s.serverId),
        to: 'backup:nas',
        kind: 'backup',
        up: s.online && (s.lastRun?.ok ?? true),
        label: 'Backups',
      });
    }
    if (bt.settings.dbServerId) {
      edge({
        from: MAP_CORE_ID,
        to: 'backup:nas',
        kind: 'backup',
        up: bt.db.lastRun?.ok ?? true,
        label: 'Datenbank',
      });
    }
  }

  // ---- integrations and Home Assistant --------------------------------------------
  for (const i of input.integrations) {
    const id = `integration:${i.id}`;
    const status: MapStatus = i.status === 'ok' ? 'ok' : i.status === 'error' ? 'crit' : 'off';
    add({
      id,
      kind: 'integration',
      label: i.label,
      sub: null,
      status,
      statusText:
        i.status === 'ok'
          ? 'Verbunden'
          : i.status === 'error'
            ? 'Nicht erreichbar'
            : 'Nicht eingerichtet',
      parent: null,
      href: INTEGRATION_HREF[i.id],
    });
    edge({ from: MAP_CORE_ID, to: id, kind: 'integration', up: i.status === 'ok', label: null });
  }
  if (input.ha !== null) {
    const map: Record<HaState['status'], [MapStatus, string]> = {
      off: ['off', 'Nicht eingerichtet'],
      connecting: ['busy', 'Verbindet'],
      connected: ['ok', 'Verbunden'],
      unreachable: ['crit', 'Nicht erreichbar'],
    };
    const [status, statusText] = map[input.ha];
    add({
      id: 'homeassistant:ha',
      kind: 'homeassistant',
      label: 'Home Assistant',
      sub: null,
      status,
      statusText,
      parent: null,
      href: '/home',
    });
    edge({
      from: MAP_CORE_ID,
      to: 'homeassistant:ha',
      kind: 'integration',
      up: input.ha === 'connected',
      label: null,
    });
  }

  // ---- website and port checks ----------------------------------------------------
  for (const c of [...input.checks].sort((a, b) => byName(a.def.name, b.def.name))) {
    const id = `check:${safeId(c.id)}`;
    add({
      id,
      kind: 'check',
      label: clip(c.def.name, 160),
      sub:
        c.lastMs !== null
          ? `${intFmt.format(Math.round(c.lastMs))} ms${c.uptime24h !== null ? ` · ${new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 }).format(c.uptime24h)} % in 24 h` : ''}`
          : null,
      status: c.status,
      statusText: text(c.reason ?? STATUS_TEXT[c.status]),
      parent: null,
      href: `/websites/${safeId(c.id)}`,
    });
    edge({ from: MAP_CORE_ID, to: id, kind: 'check', up: c.status !== 'crit', label: null });
  }

  return {
    ...limit(nodes, edges),
    generatedAt: new Date(input.now).toISOString(),
  };
}

/**
 * Keeps a huge homelab under the schema limits instead of failing with 500:
 * first containers inside stacks go (the stack shows "x von y"), then all other
 * containers, then the last nodes; edges to removed nodes go with them.
 */
export function limit(nodes: MapNode[], edges: MapEdge[]): { nodes: MapNode[]; edges: MapEdge[] } {
  let out = nodes;
  if (out.length > MAP_MAX_NODES) {
    const stacks = new Set(out.filter((n) => n.kind === 'stack').map((n) => n.id));
    out = out.filter((n) => !(n.kind === 'container' && n.parent && stacks.has(n.parent)));
  }
  if (out.length > MAP_MAX_NODES) out = out.filter((n) => n.kind !== 'container');
  if (out.length > MAP_MAX_NODES) out = out.slice(0, MAP_MAX_NODES);
  if (out === nodes && edges.length <= MAP_MAX_EDGES) return { nodes, edges };
  const kept = new Set(out.map((n) => n.id));
  const e = edges.filter((x) => kept.has(x.from) && kept.has(x.to)).slice(0, MAP_MAX_EDGES);
  return { nodes: out, edges: e };
}

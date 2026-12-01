import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  lanIpSchema,
  portForwardCheckSchema,
  portForwardDenied,
  PORTFORWARD_LEASE_S,
  PORTFORWARD_MAX_ENTRIES,
  PORTFORWARD_RENEW_S,
  portForwardProtoSchema,
  type PortForwardCheck,
  type PortForwardGame,
  type PortForwardMapping,
  type PortForwardProto,
  type PortForwardServer,
  type PortForwardView,
} from '@hz/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { gameServers, servers, type GameServerRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { publicGamePorts, type GameService } from '../games/service.js';
import { HttpError } from '../http/errors.js';
import type { FritzService, PortActionResult } from '../integrations/fritzbox.js';
import { xmlValue } from '../integrations/fritzbox.js';
import {
  parseMappingEntry,
  upnpErrorText,
  type PortAction,
  type RawMapping,
} from '../integrations/fritz-portmap.js';
import { errorTextFor } from '../integrations/http.js';

export const PORTFORWARD_SETTING = 'portforward';
export const PORTFORWARD_TICK_MS = 60_000;
/** GET reuses the box's mapping table for this long. */
const ENTRIES_CACHE_MS = 10_000;
/** Lease of the disabled test mapping of the check. */
const CHECK_LEASE_S = 60;
export const portForwardAlertKey = (gameId: string): string => `portforward:${gameId}`;

const idRe = /^[A-Za-z0-9_-]{8,64}$/;
const portKeySchema = z.string().regex(/^(tcp|udp):\d{1,5}$/);

const storedMappingSchema = z.strictObject({
  proto: portForwardProtoSchema,
  port: z.number().int().min(1).max(65535),
  client: lanIpSchema,
  gameId: z.string().regex(idRe),
  gameName: z.string().max(64),
  leaseS: z.number().int().min(0),
  /** null: written before AddPortMapping (so a crash leaves nothing unknown behind). */
  renewedAt: z.number().int().nullable(),
});

const storedSchema = z.strictObject({
  enabled: z.boolean(),
  servers: z.record(z.string().regex(idRe), z.strictObject({ lanIp: lanIpSchema })),
  games: z.record(
    z.string().regex(idRe),
    z.strictObject({
      enabled: z.boolean(),
      /** Server and ports the admin confirmed with step-up; null = never confirmed. */
      approval: z
        .strictObject({
          serverId: z.string().regex(idRe),
          ports: z.array(portKeySchema).max(512),
          at: z.number().int(),
        })
        .nullable(),
    }),
  ),
  mappings: z.array(storedMappingSchema).max(PORTFORWARD_MAX_ENTRIES),
  check: portForwardCheckSchema.nullable(),
  /** Disabled test mapping of the check, written before AddPortMapping (a crash leaves none). */
  checkPending: z
    .strictObject({ proto: portForwardProtoSchema, port: z.number().int(), client: lanIpSchema })
    .nullable()
    .default(null),
});
type Stored = z.infer<typeof storedSchema>;

const EMPTY: Stored = {
  enabled: false,
  servers: {},
  games: {},
  mappings: [],
  check: null,
  checkPending: null,
};

/** Description prefix of every mapping the hub writes; ownership needs it too. */
export const HZ_DESCRIPTION_PREFIX = 'HZ ';
const CHECK_DESCRIPTION = 'HZ Pruefung';
const isHz = (m: RawMapping): boolean => m.description.startsWith(HZ_DESCRIPTION_PREFIX);

/** The box's table could not be read completely: nothing is written or deleted. */
class PartialTableError extends Error {
  constructor() {
    super('partial table');
    this.name = 'PartialTableError';
  }
}

export interface PortForwardDeps {
  db: Db;
  now: Clock;
  log: FastifyBaseLogger;
  alerts: AlertService;
  games: Pick<GameService, 'publicPortsOf' | 'onChange' | 'summary'>;
  fritz: Pick<FritzService, 'portAction' | 'isEnabled' | 'ready' | 'fritzStatus'>;
  /** Further denied ports (the core's HZ_PORT, the share gateway's HZ_SHARE_PORT). */
  denyPorts: readonly number[];
}

interface PortRef {
  port: number;
  proto: PortForwardProto;
}
const keyOf = (p: PortRef): string => `${p.proto}:${p.port}`;

interface Desired extends PortRef {
  client: string;
  gameId: string;
  gameName: string;
}

interface GameResult {
  state: PortForwardGame['state'];
  reason: string | null;
}

const NOT_SET_UP = 'FRITZ!Box ist nicht eingerichtet';

/**
 * M32: keeps the FRITZ!Box's port mappings in line with the game servers. The
 * wanted state comes only from games the admin approved (server + ports, step-up),
 * on servers in the home network with a LAN IP, while they run or sleep; the
 * actual state is the box's table. Only mappings the hub wrote (remembered in
 * the settings row) are ever deleted; a foreign one is never touched.
 */
export class PortForwardService {
  private chain: Promise<unknown> = Promise.resolve();
  private pending: Promise<void> | null = null;
  private again = false;
  private lastDesired = '';
  private lastError: string | null = null;
  private readonly results = new Map<string, GameResult>();
  private entries: { at: number; list: RawMapping[] } | null = null;
  private timer: (() => void) | null = null;
  /**
   * Something to do: the feature is on, or the hub still holds mappings (or a test
   * mapping) on the box. Kept in memory so an install without the feature does
   * no work on game changes and ticks.
   */
  private live: boolean;

  constructor(private readonly deps: PortForwardDeps) {
    this.live = this.isLive(this.read());
  }

  private isLive(s: Stored): boolean {
    return s.enabled || s.mappings.length > 0 || s.checkPending !== null;
  }

  /** Mappings the hub opened and still holds (module-off guard). */
  hasOwnMappings(): boolean {
    return this.read().mappings.length > 0;
  }

  // ---- settings ------------------------------------------------------------------------

  private read(): Stored {
    const r = storedSchema.safeParse(readSetting(this.deps.db, PORTFORWARD_SETTING));
    return r.success ? r.data : structuredClone(EMPTY);
  }

  private write(s: Stored): void {
    writeSetting(this.deps.db, PORTFORWARD_SETTING, s, this.deps.now());
    this.live = this.isLive(s);
  }

  private audit(
    action: string,
    target: string | null,
    details?: Record<string, unknown>,
    actor?: string,
  ): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: actor ?? (action.startsWith('portforward.mapping') ? 'system' : 'admin'),
      action,
      target,
      ...(details ? { details } : {}),
    });
  }

  enabled(): boolean {
    return this.read().enabled;
  }

  fritzReady(): boolean {
    return this.deps.fritz.isEnabled() && this.deps.fritz.ready() !== null;
  }

  setEnabled(on: boolean): void {
    const s = this.read();
    if (s.enabled === on) return;
    s.enabled = on;
    this.write(s);
    this.audit('portforward.settings', null, { enabled: on });
    this.queue();
  }

  setLanIp(serverId: string, lanIp: string | null): void {
    if (!this.serverRow(serverId)) throw new HttpError(404, 'not_found');
    const s = this.read();
    s.servers = Object.fromEntries(Object.entries(s.servers).filter(([k]) => k !== serverId));
    if (lanIp !== null) s.servers[serverId] = { lanIp };
    this.write(s);
    this.audit('portforward.server_ip', serverId, { lanIp });
    this.queue();
  }

  /** Approval is missing or no longer fits (other server or ports). */
  needsApproval(gameId: string): boolean {
    const row = this.gameRow(gameId);
    if (!row) throw new HttpError(404, 'not_found');
    return !this.approvalFits(this.read(), row);
  }

  /**
   * Switches forwarding of a game. Switching on without a fitting approval needs
   * `approve` (the route checked step-up) and stores the approval of this server
   * and these ports.
   */
  setGame(
    gameId: string,
    enabled: boolean,
    approve: boolean,
    /** Who decided (M26c: the admin approving a friend's server). */
    actor: 'admin' | 'system' = 'admin',
  ): void {
    const row = this.gameRow(gameId);
    if (!row) throw new HttpError(404, 'not_found');
    const s = this.read();
    const entry = s.games[gameId] ?? { enabled: false, approval: null };
    if (enabled) {
      const why = this.eligibility(s, row);
      if (why !== null) throw new HttpError(409, 'conflict', undefined, why);
      if (!this.approvalFits(s, row)) {
        if (!approve) throw new HttpError(403, 'step_up_required');
        entry.approval = {
          serverId: row.serverId,
          ports: this.portsOf(row).map(keyOf).sort(),
          at: this.deps.now(),
        };
        this.audit(
          'portforward.approved',
          gameId,
          { name: row.name, serverId: row.serverId, ports: entry.approval.ports },
          actor,
        );
      }
    }
    entry.enabled = enabled;
    s.games[gameId] = entry;
    this.write(s);
    this.audit('portforward.game', gameId, { name: row.name, enabled }, actor);
    this.queue();
  }

  // ---- games and servers -----------------------------------------------------------------

  private gameRow(id: string): GameServerRow | undefined {
    return this.deps.db.select().from(gameServers).where(eq(gameServers.id, id)).get();
  }

  private gameRows(): GameServerRow[] {
    return this.deps.db.select().from(gameServers).all();
  }

  private serverRow(id: string) {
    return this.deps.db.select().from(servers).where(eq(servers.id, id)).get();
  }

  /** Public game ports of a game, one per (proto, port). The only ports ever forwarded. */
  private portsOf(row: GameServerRow): PortRef[] {
    const seen = new Set<string>();
    const out: PortRef[] = [];
    for (const p of publicGamePorts(this.deps.games.publicPortsOf(row))) {
      const k = keyOf(p);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ port: p.port, proto: p.proto });
    }
    return out;
  }

  private approvalFits(s: Stored, row: GameServerRow): boolean {
    const a = s.games[row.id]?.approval;
    if (!a || a.serverId !== row.serverId) return false;
    const now = this.portsOf(row).map(keyOf).sort();
    return now.length === a.ports.length && now.every((k, i) => k === a.ports[i]);
  }

  /** German reason why this game can never be forwarded as it is, or null. */
  /**
   * M26c: whether games on this server could get a port forward at all (home network
   * and a LAN IP). German reason for the admin, null when fine.
   */
  serverEligible(serverId: string): string | null {
    const server = this.serverRow(serverId);
    if (!server) return 'Unbekannter Server';
    if (server.network !== 'home') {
      return `${server.name} ist nicht im Heimnetz (Netzwerk „Zuhause“)`;
    }
    if (!this.read().servers[serverId]) return `LAN-IP von ${server.name} fehlt`;
    return null;
  }

  private eligibility(s: Stored, row: GameServerRow): string | null {
    const server = this.serverRow(row.serverId);
    if (server?.network !== 'home') {
      return 'Nur Gameserver auf einem Server im Heimnetz (Netzwerk „Zuhause“)';
    }
    if (this.deps.games.summary(row.id)?.relay) {
      return 'Läuft über ein Game-Relay, eine Portfreigabe ist nicht nötig';
    }
    const ports = this.portsOf(row);
    if (ports.length === 0) return 'Der Gameserver hat keine öffentlichen Ports';
    const deny = this.denyFor(row.serverId);
    for (const p of ports) {
      const why = portForwardDenied(p.port, p.proto, deny);
      if (why !== null) return `Port ${p.port} ist gesperrt (${why})`;
    }
    if (!s.servers[row.serverId]) return `LAN-IP von ${server.name} fehlt`;
    return null;
  }

  /** Configured deny ports plus every RCON port of games on that server. */
  private denyFor(serverId: string): number[] {
    const rcon = this.gameRows()
      .filter((g) => g.serverId === serverId && g.rconPort !== null)
      .map((g) => g.rconPort as number);
    return [...this.deps.denyPorts, ...rcon];
  }

  private active(row: GameServerRow): boolean {
    return row.phase === 'running' || row.sleeping;
  }

  /** Wanted mappings, and the state of every game without an open mapping. */
  private desired(s: Stored): { list: Desired[]; blocked: Map<string, GameResult> } {
    const list: Desired[] = [];
    const blocked = new Map<string, GameResult>();
    const taken = new Map<string, string>();
    const rows = this.gameRows().sort(
      (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1),
    );
    for (const row of rows) {
      const g = s.games[row.id];
      if (!g?.enabled) {
        blocked.set(row.id, { state: 'off', reason: null });
        continue;
      }
      const why = this.eligibility(s, row);
      if (why !== null) {
        blocked.set(row.id, { state: 'not_eligible', reason: why });
        continue;
      }
      if (!this.approvalFits(s, row)) {
        blocked.set(row.id, {
          state: 'needs_approval',
          reason: 'Server oder Ports haben sich geändert, bitte neu freigeben',
        });
        continue;
      }
      if (!s.enabled) {
        blocked.set(row.id, { state: 'closed', reason: 'Automatische Portfreigabe ist aus' });
        continue;
      }
      if (!this.active(row)) {
        blocked.set(row.id, { state: 'closed', reason: null });
        continue;
      }
      const ports = this.portsOf(row);
      const clash = ports.find((p) => taken.has(keyOf(p)));
      if (clash) {
        blocked.set(row.id, {
          state: 'conflict',
          reason: `Port ${clash.port} ist schon für ${taken.get(keyOf(clash)) ?? ''} freigegeben`,
        });
        continue;
      }
      const client = s.servers[row.serverId]?.lanIp ?? '';
      for (const p of ports) {
        taken.set(keyOf(p), row.name);
        list.push({ ...p, client, gameId: row.id, gameName: row.name });
      }
    }
    return { list, blocked };
  }

  // ---- reconcile -------------------------------------------------------------------------

  /** Runs `fn` after every running reconcile/check (one SOAP conversation at a time). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** A reconcile soon (coalesces bursts of game changes). */
  queue(): void {
    if (!this.live) return;
    if (this.pending) {
      this.again = true;
      return;
    }
    const p = (async () => {
      await new Promise<void>((r) => setImmediate(r));
      do {
        this.again = false;
        await this.exclusive(() => this.reconcileOnce()).catch((err: unknown) => {
          this.deps.log.error(
            { err: err instanceof Error ? err.name : 'error' },
            'port forward reconcile failed',
          );
        });
      } while (this.again);
    })().finally(() => {
      if (this.pending === p) this.pending = null;
    });
    this.pending = p;
  }

  /** Game changes: only when the wanted mappings changed (the tick covers the rest). */
  private onGameChange(): void {
    if (!this.live) return;
    const key = JSON.stringify(this.desired(this.read()).list);
    if (key === this.lastDesired) return;
    this.queue();
  }

  start(): void {
    const off = this.deps.games.onChange(() => this.onGameChange());
    this.timer = off;
    // Core start: remove mappings the hub left behind, open what should be open.
    this.queue();
  }

  stop(): void {
    this.timer?.();
    this.timer = null;
  }

  tick(): void {
    this.queue();
  }

  async idle(): Promise<void> {
    while (this.pending) await this.pending;
    await this.chain;
  }

  private async act(a: PortAction): Promise<PortActionResult> {
    return this.deps.fritz.portAction(a);
  }

  /** The box's table (at most PORTFORWARD_MAX_ENTRIES). */
  private async listEntries(): Promise<RawMapping[]> {
    const count = await this.act({ action: 'GetPortMappingNumberOfEntries' });
    if (!count.ok) throw new Error('count');
    const n = Number(xmlValue(count.xml, 'NewPortMappingNumberOfEntries') ?? 'x');
    if (!Number.isInteger(n) || n < 0) throw new Error('count');
    const out: RawMapping[] = [];
    // A table we cannot read completely could hide our own or a foreign entry.
    if (n > PORTFORWARD_MAX_ENTRIES) throw new PartialTableError();
    for (let i = 0; i < n; i++) {
      const r = await this.act({ action: 'GetGenericPortMappingEntry', index: i });
      if (!r.ok) {
        // 713 SpecifiedArrayIndexInvalid: the table shrank meanwhile, the end is reached.
        if (r.code === 713) break;
        throw new PartialTableError();
      }
      const m = parseMappingEntry((tag) => xmlValue(r.xml, tag));
      if (!m) throw new PartialTableError();
      out.push(m);
    }
    this.entries = { at: this.deps.now(), list: out };
    return out;
  }

  /** Last guard before the box: only ports of a game, never a denied one, LAN target. */
  private assertForwardable(d: Desired): void {
    const row = this.gameRow(d.gameId);
    if (portForwardDenied(d.port, d.proto, this.denyFor(row?.serverId ?? '')) !== null) {
      throw new Error('denied port');
    }
    if (!row || !this.portsOf(row).some((p) => keyOf(p) === keyOf(d))) {
      throw new Error('not a game port');
    }
  }

  private description(gameName: string): string {
    return `HZ ${gameName.replace(/[^A-Za-z0-9_.-]/g, '-')}`.slice(0, 40);
  }

  private async reconcileOnce(): Promise<void> {
    const s = this.read();
    this.cleanup(s);
    const { list, blocked } = this.desired(s);
    this.lastDesired = JSON.stringify(list);
    if (!this.fritzReady()) {
      this.lastError = NOT_SET_UP;
      return;
    }
    let entries: RawMapping[];
    try {
      entries = await this.listEntries();
    } catch (err) {
      this.lastError =
        err instanceof PartialTableError
          ? 'Die Freigaben der FRITZ!Box ließen sich nicht vollständig lesen'
          : `FRITZ!Box: ${errorTextFor(err)}`;
      return;
    }
    this.lastError = null;
    const onBox = new Map(entries.map((e) => [keyOf({ port: e.externalPort, proto: e.proto }), e]));
    const want = new Map(list.map((d) => [keyOf(d), d]));
    const results = new Map<string, GameResult>(blocked);

    // 0. A test mapping of a check that did not finish.
    const cp = s.checkPending;
    if (cp) {
      const box = onBox.get(keyOf(cp));
      if (box && box.internalClient === cp.client && box.description === CHECK_DESCRIPTION) {
        const r = await this.act({ action: 'DeletePortMapping', port: cp.port, proto: cp.proto });
        if (r.ok || r.code === 714) onBox.delete(keyOf(cp));
      }
      s.checkPending = null;
      this.write(s);
    }

    // 1. Close what the hub opened and no longer wants (stop, delete, move, switched off).
    for (const m of [...s.mappings]) {
      const d = want.get(keyOf(m));
      if (d && d.client === m.client && d.gameId === m.gameId) continue;
      const box = onBox.get(keyOf(m));
      // Gone already, or the entry now belongs to someone else: just forget it.
      if (box && box.internalClient === m.client && isHz(box)) {
        const r = await this.act({ action: 'DeletePortMapping', port: m.port, proto: m.proto });
        if (!r.ok && r.code !== 714) {
          results.set(m.gameId, { state: 'error', reason: upnpErrorText(r.code) });
          continue;
        }
        onBox.delete(keyOf(m));
        if (m.renewedAt !== null) {
          this.audit('portforward.mapping_closed', m.gameId, {
            name: m.gameName,
            port: m.port,
            proto: m.proto,
          });
        }
      }
      s.mappings = s.mappings.filter((x) => keyOf(x) !== keyOf(m));
      this.write(s);
    }

    // 2. Open and renew what is wanted.
    const now = this.deps.now();
    for (const d of list) {
      if (results.get(d.gameId)?.state === 'conflict') continue;
      const box = onBox.get(keyOf(d));
      let ours = s.mappings.find((m) => keyOf(m) === keyOf(d));
      if (box && !(ours && box.internalClient === ours.client && isHz(box))) {
        results.set(d.gameId, {
          state: 'conflict',
          reason: `Port ${d.port} (${d.proto.toUpperCase()}) ist in der FRITZ!Box schon anders freigegeben`,
        });
        continue;
      }
      if (
        ours &&
        box &&
        ours.renewedAt !== null &&
        (ours.leaseS === 0 || now - ours.renewedAt < PORTFORWARD_RENEW_S * 1000)
      ) {
        if (!results.has(d.gameId)) results.set(d.gameId, { state: 'open', reason: null });
        continue;
      }
      const fresh = !ours || ours.renewedAt === null || !box;
      if (!ours) {
        ours = { ...d, leaseS: PORTFORWARD_LEASE_S, renewedAt: null };
        s.mappings.push(ours);
        this.write(s);
      }
      this.assertForwardable(d);
      const add = (leaseS: number) =>
        this.act({
          action: 'AddPortMapping',
          port: d.port,
          proto: d.proto,
          client: d.client,
          enabled: true,
          description: this.description(d.gameName),
          leaseS,
        });
      let leaseS = ours.leaseS;
      let r = await add(leaseS);
      if (!r.ok && r.code === 725 && leaseS !== 0) {
        leaseS = 0;
        r = await add(0);
      }
      if (!r.ok) {
        if (ours.renewedAt === null) s.mappings = s.mappings.filter((m) => m !== ours);
        this.write(s);
        results.set(d.gameId, { state: 'error', reason: upnpErrorText(r.code) });
        continue;
      }
      ours.leaseS = leaseS;
      ours.renewedAt = now;
      this.write(s);
      if (fresh) {
        this.audit('portforward.mapping_opened', d.gameId, {
          name: d.gameName,
          port: d.port,
          proto: d.proto,
          client: d.client,
        });
      }
      const prev = results.get(d.gameId)?.state;
      if (prev !== 'error') results.set(d.gameId, { state: 'open', reason: null });
    }
    this.entries = null;
    this.results.clear();
    for (const [k, v] of results) this.results.set(k, v);
    this.syncAlerts();
  }

  /** Approvals and LAN IPs of deleted games/servers go. */
  private cleanup(s: Stored): void {
    const games = new Set(this.gameRows().map((g) => g.id));
    const srv = new Set(
      this.deps.db
        .select({ id: servers.id })
        .from(servers)
        .all()
        .map((r) => r.id),
    );
    const keptGames = Object.entries(s.games).filter(([id]) => games.has(id));
    const keptServers = Object.entries(s.servers).filter(([id]) => srv.has(id));
    if (
      keptGames.length === Object.keys(s.games).length &&
      keptServers.length === Object.keys(s.servers).length
    ) {
      return;
    }
    s.games = Object.fromEntries(keptGames);
    s.servers = Object.fromEntries(keptServers);
    this.write(s);
  }

  private syncAlerts(): void {
    const names = new Map(this.gameRows().map((g) => [g.id, g]));
    for (const [id, r] of this.results) {
      const key = portForwardAlertKey(id);
      const row = names.get(id);
      if ((r.state === 'error' || r.state === 'conflict') && row) {
        this.deps.alerts.raise(
          key,
          'warn',
          `Portfreigabe für ${row.name} fehlgeschlagen`,
          r.reason ?? 'Die FRITZ!Box hat die Freigabe abgelehnt',
          row.serverId,
          'game',
        );
      } else if (this.deps.alerts.active(key)) {
        this.deps.alerts.resolve(key);
      }
    }
  }

  // ---- view, close, check ----------------------------------------------------------------

  /** Closing a mapping of the hub switches its game's forwarding off. */
  async closeMapping(proto: PortForwardProto, port: number): Promise<void> {
    const s = this.read();
    const m = s.mappings.find((x) => x.proto === proto && x.port === port);
    if (!m) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Diese Freigabe hat nicht die Zentrale angelegt, sie lässt sich nur in der FRITZ!Box ändern',
      );
    }
    const g = s.games[m.gameId];
    if (g) g.enabled = false;
    this.write(s);
    this.audit('portforward.closed', m.gameId, { name: m.gameName, port, proto });
    this.queue();
    await this.idle();
  }

  async view(): Promise<PortForwardView> {
    await this.chain;
    const s = this.read();
    const ready = this.fritzReady();
    let entries: RawMapping[] | null = null;
    if (ready) {
      const now = this.deps.now();
      if (this.entries && now - this.entries.at < ENTRIES_CACHE_MS) entries = this.entries.list;
      else {
        try {
          entries = await this.exclusive(() => this.listEntries());
        } catch {
          entries = null;
        }
      }
    }
    const gameRows = this.gameRows();
    const gameName = new Map(gameRows.map((g) => [g.id, g.name]));
    const ours = new Map(s.mappings.map((m) => [keyOf(m), m]));
    const mappings: PortForwardMapping[] =
      entries === null
        ? s.mappings
            .filter((m) => m.renewedAt !== null)
            .map((m) => ({
              proto: m.proto,
              externalPort: m.port,
              internalPort: m.port,
              internalClient: m.client,
              enabled: true,
              description: this.description(m.gameName),
              leaseS: m.leaseS,
              owner: 'zentrale' as const,
              gameId: m.gameId,
              gameName: gameName.get(m.gameId) ?? m.gameName,
            }))
        : entries.map((e) => {
            const m = ours.get(keyOf({ port: e.externalPort, proto: e.proto }));
            const mine = m !== undefined && m.client === e.internalClient && isHz(e);
            return {
              proto: e.proto,
              externalPort: e.externalPort,
              internalPort: e.internalPort,
              internalClient: e.internalClient,
              enabled: e.enabled,
              description: e.description,
              leaseS: e.leaseS,
              owner: mine ? ('zentrale' as const) : ('unknown' as const),
              gameId: mine ? m.gameId : null,
              gameName: mine ? (gameName.get(m.gameId) ?? m.gameName) : null,
            };
          });

    const { blocked } = this.desired(s);
    const games: PortForwardGame[] = gameRows.map((row) => {
      const srv = this.serverRow(row.serverId);
      const r = blocked.get(row.id) ??
        this.results.get(row.id) ?? { state: 'closed' as const, reason: null };
      return {
        gameId: row.id,
        name: row.name,
        serverId: row.serverId,
        serverName: srv?.name ?? '',
        ports: this.portsOf(row),
        enabled: s.games[row.id]?.enabled ?? false,
        approved: this.approvalFits(s, row),
        state: r.state,
        reason: r.reason,
      };
    });

    const devices = ready ? (await this.deps.fritz.fritzStatus()).devices : [];
    const serverList: PortForwardServer[] = this.deps.db
      .select()
      .from(servers)
      .all()
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((r) => {
        const dev = devices.find(
          (d) => d.ip !== null && d.name.toLowerCase() === r.name.toLowerCase(),
        );
        const suggestion = dev?.ip && lanIpSchema.safeParse(dev.ip).success ? dev.ip : null;
        return {
          serverId: r.id,
          name: r.name,
          home: r.network === 'home',
          lanIp: s.servers[r.id]?.lanIp ?? null,
          suggestion,
        };
      });

    return {
      enabled: s.enabled,
      fritzReady: ready,
      error: ready ? this.lastError : NOT_SET_UP,
      servers: serverList,
      games,
      mappings,
      mappingsFromStore: entries === null,
      check: s.check,
    };
  }

  /**
   * "Prüfen": per home server with a LAN IP, a disabled test mapping on a port of
   * one of its game servers (never any other port), deleted right away.
   */
  check(): Promise<PortForwardCheck> {
    return this.exclusive(() => this.checkNow());
  }

  private async checkNow(): Promise<PortForwardCheck> {
    const s = this.read();
    const at = new Date(this.deps.now()).toISOString();
    const done = (c: PortForwardCheck): PortForwardCheck => {
      const fresh = this.read();
      fresh.check = c;
      this.write(fresh);
      this.audit('portforward.check', null, { readable: c.readable });
      return c;
    };
    if (!this.fritzReady()) {
      return done({ at, readable: false, servers: [], text: NOT_SET_UP });
    }
    let entries: RawMapping[];
    try {
      entries = await this.listEntries();
    } catch (err) {
      return done({ at, readable: false, servers: [], text: `FRITZ!Box: ${errorTextFor(err)}` });
    }
    const out: PortForwardCheck['servers'] = [];
    const home = this.deps.db
      .select()
      .from(servers)
      .all()
      .filter((r) => r.network === 'home');
    for (const srv of home) {
      const lanIp = s.servers[srv.id]?.lanIp;
      if (!lanIp) {
        out.push({ serverId: srv.id, name: srv.name, result: 'no_ip', text: 'LAN-IP fehlt' });
        continue;
      }
      const candidates = this.gameRows()
        .filter((g) => g.serverId === srv.id)
        .sort((a, b) => Number(this.approvalFits(s, b)) - Number(this.approvalFits(s, a)));
      let found: PortRef | null = null;
      for (const g of candidates) {
        found =
          this.portsOf(g).find(
            (p) => portForwardDenied(p.port, p.proto, this.denyFor(srv.id)) === null,
          ) ?? null;
        if (found) break;
      }
      const port = found;
      if (!port) {
        out.push({
          serverId: srv.id,
          name: srv.name,
          result: 'no_game',
          text: 'Kein Gameserver zum Prüfen auf diesem Server',
        });
        continue;
      }
      const box = entries.find((e) => e.proto === port.proto && e.externalPort === port.port);
      if (box) {
        const mine =
          s.mappings.some((m) => keyOf(m) === keyOf(port) && m.client === box.internalClient) &&
          isHz(box);
        out.push({
          serverId: srv.id,
          name: srv.name,
          result: mine && box.internalClient === lanIp ? 'ok' : 'conflict',
          text:
            mine && box.internalClient === lanIp
              ? 'Funktioniert, Freigabe ist aktiv'
              : `Port ${port.port} ist in der FRITZ!Box schon anders freigegeben`,
        });
        continue;
      }
      const row = (result: PortForwardCheck['servers'][number]['result'], text: string) =>
        out.push({ serverId: srv.id, name: srv.name, result, text });
      // Remembered before the add, so a crash in between leaves no test mapping behind.
      const pending = this.read();
      pending.checkPending = { proto: port.proto, port: port.port, client: lanIp };
      this.write(pending);
      let added: PortActionResult;
      let removed: PortActionResult | null = null;
      try {
        added = await this.act({
          action: 'AddPortMapping',
          port: port.port,
          proto: port.proto,
          client: lanIp,
          enabled: false,
          description: CHECK_DESCRIPTION,
          leaseS: CHECK_LEASE_S,
        });
        if (added.ok) removed = await this.act({ action: 'DeletePortMapping', ...port });
      } catch (err) {
        // checkPending stays: the next reconcile removes a leftover test mapping.
        row('error', `FRITZ!Box: ${errorTextFor(err)}`);
        continue;
      }
      if (!added.ok || (removed !== null && (removed.ok || removed.code === 714))) {
        const after = this.read();
        after.checkPending = null;
        this.write(after);
      }
      if (added.ok) {
        if (removed !== null && !removed.ok && removed.code !== 714) {
          row('error', 'Test-Freigabe ließ sich nicht löschen, die Zentrale versucht es weiter');
        } else row('ok', 'Funktioniert');
      } else if (added.code === 725) {
        // Accepted in principle; the box only takes permanent leases (handled when opening).
        row('ok', 'Funktioniert (die FRITZ!Box kennt nur dauerhafte Freigaben)');
      } else row(added.code === 718 ? 'conflict' : 'refused', upnpErrorText(added.code));
    }
    this.entries = null;
    const bad = out.some((o) => o.result === 'refused' || o.result === 'error');
    return done({
      at,
      readable: true,
      servers: out,
      text:
        home.length === 0
          ? 'Kein Server mit Netzwerk „Zuhause“'
          : bad
            ? 'Mindestens ein Server braucht „Selbstständige Portfreigaben“ in der FRITZ!Box'
            : 'FRITZ!Box erreichbar, Portfreigaben lesbar',
    });
  }
}

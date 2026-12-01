import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  adminFriendCreateRequestSchema,
  FRIEND_CREATE_REQUESTS_MAX,
  FRIEND_GRANTS_MAX,
  FRIEND_OWN_PERMS,
  friendCreateInfoSchema,
  friendCreateRequestIdSchema,
  friendCreateStateSchema,
  type AdminFriendCreateRequest,
  type FriendCreateGameRequest,
  type FriendCreateInfo,
  type FriendCreateQuota,
  type GameTemplate,
  type RoleCreate,
  type SharePerm,
} from '@hz/shared';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import { randomToken } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { servers } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { friendServerIds, friendServerIdsOf } from './friend-servers.js';
import { validateValues } from '../games/render.js';
import { validExternalAddress, type GameService } from '../games/service.js';
import { HttpError } from '../http/errors.js';
import type { PortForwardService } from '../portforward/service.js';
import type { RelayService } from '../relay/service.js';
import type { ThrottleService } from '../throttle/service.js';
import type { FriendService, StoredFriend } from './friends.js';
import { ShareError, strictOut, type ShareService, type ShareVia } from './service.js';

/**
 * M26b "Freunde dürfen Server erstellen" (packages/shared/src/api/friend-create.ts).
 *
 * Stored in the settings table (key `share.friendCreate`, no migration):
 * - requests: the friends' requests (at most FRIEND_CREATE_REQUESTS_MAX per friend, the
 *   oldest decided ones are dropped first),
 * - owners: which game server a friend created (count and RAM of the quota). Revoking the
 *   friend stops these servers and removes the entries (the servers then belong to the
 *   admin).
 *
 * The quota (on the friend, friends.ts) is checked on the request and again on approval.
 * The core picks the first allowed connected server where games.create succeeds; the
 * friend never sees which one (no server name, id or address in anything the friend
 * gets). All writes are synchronous read-modify-write steps (better-sqlite3), and the
 * placement of an approval runs before its first await, so two approvals cannot both
 * take the same request.
 */

const KEY = 'share.friendCreate';
/** Open requests per friend. */
export const FRIEND_CREATE_PENDING_MAX = 3;
/** Admin list size (schema maximum). */
const ADMIN_LIST_MAX = 200;

export const NO_ROOM_REASON = 'Kein Platz frei, frag den Admin';
const QUOTA_REASON = 'Kontingent voll, frag den Admin';
const REVOKED_REASON = 'Zugang widerrufen';
const CLEARED_REASON = 'Recht zum Erstellen entzogen';
const EXPIRED_REASON = 'Zugang abgelaufen';
const CONNECT_REASON = 'Läuft, aber von außen noch nicht erreichbar, frag den Admin';

/** M26c connect dependencies, wired after the relay and the features exist. */
export interface FriendConnectDeps {
  relay: RelayService;
  modules: { enabled(id: 'fritzbox'): boolean };
  portForward: () => PortForwardService | null;
}

/** Connect steps that change the relay or the router: only on the admin's approval. */
const needsApproval = (q: FriendCreateQuota): boolean =>
  q.connect.ingressServerId !== null || q.connect.portForward;

const ipv4 = (a: string): number[] | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
};

/**
 * M26c: an address players may get. Never a tailnet address (100.64.0.0/10, *.ts.net)
 * and never one that only works at home (private, loopback, link-local, .local, .lan).
 */
export function friendAddressOk(a: string): boolean {
  if (a === '') return true;
  if (!validExternalAddress(a)) return false;
  const lower = a.toLowerCase().replace(/\.$/, '');
  if (lower === 'localhost' || /\.(ts\.net|local|lan|internal|home\.arpa)$/.test(lower)) {
    return false;
  }
  const ip = ipv4(lower);
  if (ip === null) return /[a-z]/.test(lower) && lower.includes('.');
  const [x = 0, y = 0] = ip;
  if (x === 0 || x === 10 || x === 127 || x >= 224) return false;
  if (x === 100 && y >= 64 && y <= 127) return false;
  if (x === 169 && y === 254) return false;
  if (x === 172 && y >= 16 && y <= 31) return false;
  if (x === 192 && y === 168) return false;
  // Documentation and benchmark ranges (never reachable on the internet).
  const z = ip[2] ?? 0;
  if (x === 192 && y === 0 && (z === 0 || z === 2)) return false;
  if (x === 198 && y === 51 && z === 100) return false;
  if (x === 203 && y === 0 && z === 113) return false;
  if (x === 198 && (y === 18 || y === 19)) return false;
  return true;
}
const GRANTS_REASON = 'Zu viele Gameserver beim Freund, frag den Admin';
/** Failed stops (not busy, not offline) of one game before it is given up. */
const STOP_TRIES = 3;

const storedRequestSchema = z.object({
  id: z.string(),
  friendId: z.string(),
  templateId: z.string(),
  name: z.string(),
  memoryGb: z.number().int(),
  state: friendCreateStateSchema,
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
  gameId: z.string().nullable(),
  reason: z.string().max(120).nullable(),
});
type StoredRequest = z.infer<typeof storedRequestSchema>;

const ownerSchema = z.object({
  gameId: z.string(),
  friendId: z.string(),
  memoryGb: z.number().int(),
  /** Grant key of the friend on this game (null until the grant exists). */
  grantKey: z.string().nullable(),
});
type Owner = z.infer<typeof ownerSchema>;

interface Store {
  requests: StoredRequest[];
  owners: Owner[];
  /** Former friend servers that still have to be stopped (setup running, busy, offline). */
  stops: string[];
}

export interface FriendCreateDeps {
  db: Db;
  now: Clock;
  games: GameService;
  friends: FriendService;
  shares: ShareService;
  throttle: ThrottleService;
  alerts: AlertService;
  log: { info(obj: object, msg: string): void; error(obj: object, msg: string): void };
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** "6G" -> 6, "512M" -> 1 (whole GB, at least 1); null when unknown. */
function gbOf(ram: string | undefined): number | null {
  const m = ram === undefined ? null : /^(\d{1,4})([GM])$/.exec(ram);
  if (!m) return null;
  const gb = m[2] === 'G' ? Number(m[1]) : Number(m[1]) / 1024;
  return Math.max(1, Math.ceil(gb));
}

/** The template's MEMORY field, if it has one. */
function memoryField(t: GameTemplate): GameTemplate['fields'][number] | undefined {
  return t.fields.find((f) => f.key === 'MEMORY');
}

export class FriendCreateService {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly stopping = new Set<string>();
  private readonly stopFailures = new Map<string, number>();
  private connect: FriendConnectDeps | null = null;

  setConnect(deps: FriendConnectDeps): void {
    this.connect = deps;
  }

  constructor(private readonly deps: FriendCreateDeps) {
    // A server that could not be stopped yet (setup, busy, agent offline) is tried again
    // on every change of the game, e.g. when its setup ends.
    deps.games.onChange((id, deleted) => {
      if (deleted) this.dropStop(id);
      else if (!this.stopping.has(id) && this.load().stops.includes(id)) {
        queueMicrotask(() => {
          this.tryStop(id);
        });
      }
    });
    deps.friends.setCreateHooks({
      checkQuota: (q) => {
        this.checkQuota(q);
      },
      ownGrant: (key) => this.load().owners.some((o) => o.grantKey === key),
      revoked: (id) => {
        this.release(id, REVOKED_REASON);
      },
      removed: (id) => {
        this.release(id, REVOKED_REASON);
      },
      cleared: (id) => {
        this.closePending(id, CLEARED_REASON);
      },
    });
  }

  // ---- storage -----------------------------------------------------------------------

  private load(): Store {
    const raw = readSetting(this.deps.db, KEY);
    const obj = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const list = <T>(v: unknown, schema: z.ZodType<T>): T[] =>
      Array.isArray(v)
        ? v.flatMap((r) => {
            const p = schema.safeParse(r);
            return p.success ? [p.data] : [];
          })
        : [];
    return {
      requests: list(obj.requests, storedRequestSchema),
      owners: list(obj.owners, ownerSchema),
      stops: list(obj.stops, z.string()),
    };
  }

  private save(s: Store): void {
    writeSetting(this.deps.db, KEY, s, this.deps.now());
  }

  private change(fn: (s: Store) => Store): Store {
    const next = fn(this.load());
    this.save(next);
    return next;
  }

  private setRequest(id: string, patch: Partial<StoredRequest>): StoredRequest | null {
    let out: StoredRequest | null = null;
    this.change((s) => ({
      ...s,
      requests: s.requests.map((r) => {
        if (r.id !== id) return r;
        out = { ...r, ...patch };
        return out;
      }),
    }));
    return out;
  }

  /** Waits for background work (stops after a revoke). Tests and shutdown. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private track(p: Promise<unknown>): void {
    const done = p.then(
      () => undefined,
      () => undefined,
    );
    this.pending.add(done);
    void done.finally(() => this.pending.delete(done));
  }

  private audit(actor: string, action: string, target: string, details: object): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor,
      action,
      target,
      details: details as Record<string, unknown>,
    });
  }

  // ---- quota -------------------------------------------------------------------------

  private roleCreate: ((f: StoredFriend) => RoleCreate | null) | null = null;

  /** M44: the create right of the friend's role (accounts.ts). */
  setRoleCreate(fn: (f: StoredFriend) => RoleCreate | null): void {
    this.roleCreate = fn;
  }

  /** The admin's servers (M45: servers of friends never count as "every server"). */
  private allServerIds(): string[] {
    const friendOwned = friendServerIds(this.deps.db);
    return this.deps.db
      .select({ id: servers.id, name: servers.name })
      .from(servers)
      .all()
      .filter((x) => !friendOwned.has(x.id))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((x) => x.id);
  }

  /**
   * M44: a role's create right as a quota. Empty lists mean every game and every server;
   * games or servers that no longer exist are left out. Null when nothing is left.
   */
  resolveRole(rc: RoleCreate, ownServers = false): FriendCreateQuota | null {
    const templateIds =
      rc.templateIds.length > 0
        ? rc.templateIds.filter((id) => this.deps.games.templates.has(id))
        : [...this.deps.games.templates.keys()].sort();
    const known = new Set(this.allServerIds());
    const serverIds =
      rc.serverIds.length > 0 ? rc.serverIds.filter((id) => known.has(id)) : [...known];
    if (templateIds.length === 0 || (serverIds.length === 0 && !ownServers)) return null;
    return {
      maxServers: rc.maxServers,
      maxRamGb: rc.maxRamGb,
      templateIds,
      serverIds,
      approval: rc.approval,
      connect: rc.connect,
    };
  }

  /** M44: admin check of a role's create right (same rules as a friend's quota). */
  checkRoleCreate(rc: RoleCreate): void {
    for (const id of rc.templateIds) {
      if (!this.deps.games.templates.has(id)) {
        throw new HttpError(400, 'invalid_input', undefined, 'Unbekanntes Spiel im Kontingent');
      }
    }
    const known = new Set(this.allServerIds());
    for (const id of rc.serverIds) {
      if (!known.has(id)) {
        throw new HttpError(400, 'invalid_input', undefined, 'Unbekannter Server im Kontingent');
      }
    }
    this.checkQuota({
      maxServers: rc.maxServers,
      maxRamGb: rc.maxRamGb,
      templateIds: [],
      serverIds: rc.serverIds.length > 0 ? rc.serverIds : [...known],
      approval: rc.approval,
      connect: rc.connect,
    });
  }

  /** The friend's own quota first (M26b), else the role's create right (M44). */
  quotaFor(f: StoredFriend): FriendCreateQuota | null {
    const q = f.create !== null ? f.create : this.roleQuota(f);
    if (q === null) return null;
    // M45: the friend's own servers come first; another friend's server never.
    const others = friendServerIds(this.deps.db);
    const own = friendServerIdsOf(this.deps.db, f.id);
    for (const id of own) others.delete(id);
    return {
      ...q,
      serverIds: [...own, ...q.serverIds.filter((id) => !others.has(id) && !own.includes(id))],
    };
  }

  private roleQuota(f: StoredFriend): FriendCreateQuota | null {
    const rc = this.roleCreate?.(f) ?? null;
    return rc === null
      ? null
      : this.resolveRole(rc, friendServerIdsOf(this.deps.db, f.id).length > 0);
  }

  /** M44: the create right ended (role changed): open requests are refused. */
  cleared(friendId: string): void {
    this.closePending(friendId, CLEARED_REASON);
  }

  /** Admin side: every game and server of the quota must exist (400 otherwise). */
  checkQuota(q: FriendCreateQuota): void {
    for (const id of q.templateIds) {
      if (!this.deps.games.templates.has(id)) {
        throw new HttpError(400, 'invalid_input', undefined, 'Unbekanntes Spiel im Kontingent');
      }
    }
    const friendOwned = friendServerIds(this.deps.db);
    for (const id of q.serverIds) {
      if (!this.serverName(id)) {
        throw new HttpError(400, 'invalid_input', undefined, 'Unbekannter Server im Kontingent');
      }
      if (friendOwned.has(id)) {
        throw new HttpError(400, 'invalid_input', undefined, 'Server eines Freundes im Kontingent');
      }
    }
    // M26c: how players connect. Checked strictly, so nothing half-working is stored.
    const c = q.connect;
    const bad = (msg: string): never => {
      throw new HttpError(400, 'invalid_input', undefined, msg);
    };
    if (!friendAddressOk(c.address)) {
      bad('Keine Tailnet- oder Heimnetz-Adresse, nur ein öffentlicher Name oder eine IPv4');
    }
    if (c.ingressServerId !== null) {
      if (this.connect?.relay.ingressUsable(c.ingressServerId) !== true) {
        bad('Der Server ist kein eingeschalteter Eingang');
      }
      if (c.portForward) bad('Mit Eingang ist keine Portfreigabe am Router nötig');
    }
    // Safest choice: a router port forward is only accepted while module fritzbox is on,
    // with an address players can use, and only for servers it can work on.
    if (c.portForward) {
      if (this.connect?.modules.enabled('fritzbox') !== true) {
        bad('Portfreigabe braucht das Modul FRITZ!Box');
      }
      if (c.address === '') bad('Portfreigabe braucht eine Adresse (DDNS-Name oder IPv4)');
      const pf = this.connect?.portForward() ?? null;
      if (!pf) bad('Portfreigabe braucht das Modul FRITZ!Box');
      for (const id of q.serverIds) {
        const why = pf?.serverEligible(id) ?? null;
        if (why !== null) bad(`Portfreigabe nicht möglich: ${why}`);
      }
    }
    // Relay and router changes need step-up: only the admin's approval may make them.
    if (q.approval === 'auto' && needsApproval(q)) {
      bad('Mit Eingang oder Portfreigabe bestätigst du jeden Server selbst');
    }
  }

  /** M26c: quota numbers for the portal (null: no right to create servers). */
  quotaSummary(
    f: StoredFriend,
  ): { maxServers: number; usedServers: number; maxRamGb: number; usedRamGb: number } | null {
    const q = this.quotaFor(f);
    if (q === null) return null;
    const used = this.usage(this.load(), f.id);
    return {
      maxServers: q.maxServers,
      usedServers: used.servers,
      maxRamGb: q.maxRamGb,
      usedRamGb: used.ramGb,
    };
  }

  private serverName(id: string): string | null {
    return (
      this.deps.db.select({ name: servers.name }).from(servers).where(eq(servers.id, id)).get()
        ?.name ?? null
    );
  }

  /** Own servers that still exist plus open requests (optionally without one request). */
  private usage(s: Store, friendId: string, without?: string): { servers: number; ramGb: number } {
    const own = s.owners.filter(
      (o) => o.friendId === friendId && this.deps.games.row(o.gameId) !== undefined,
    );
    const open = s.requests.filter(
      (r) => r.friendId === friendId && r.state === 'pending' && r.id !== without,
    );
    return {
      servers: own.length + open.length,
      ramGb: [...own, ...open].reduce((sum, x) => sum + x.memoryGb, 0),
    };
  }

  /** The template, when the quota allows it and it is loaded. */
  private template(q: FriendCreateQuota, templateId: string): GameTemplate | null {
    if (!q.templateIds.includes(templateId)) return null;
    return this.deps.games.templates.get(templateId)?.template ?? null;
  }

  /**
   * Suggested RAM within maxRamGb: a MEMORY option (at most the recommendation if one
   * fits), a free MEMORY value capped at the quota, or the template's fixed RAM. Null
   * when the game can never fit into the quota (then it is not offered).
   */
  private suggestedGb(t: GameTemplate, maxRamGb: number): number | null {
    const rec = gbOf(t.ram.recommended) ?? 1;
    const field = memoryField(t);
    if (field?.type === 'select') {
      const opts = field.options.flatMap((o) => gbOf(o) ?? []).sort((a, b) => a - b);
      const fit = opts.filter((g) => g <= maxRamGb);
      return fit.filter((g) => g <= rec).at(-1) ?? fit[0] ?? null;
    }
    if (field) return Math.min(rec, maxRamGb);
    return rec <= maxRamGb ? rec : null;
  }

  /**
   * Template values of a friend's server: the defaults, MEMORY set to `${memoryGb}G` when
   * the template has that field. Throws ValueError-based 400 when they do not validate.
   */
  private values(t: GameTemplate, memoryGb: number): Record<string, string> {
    const values: Record<string, string> = memoryField(t) ? { MEMORY: `${memoryGb}G` } : {};
    try {
      validateValues(t, values);
    } catch {
      throw new ShareError(400, 'invalid_input');
    }
    return values;
  }

  private creatable(t: GameTemplate, ramGb: number): boolean {
    try {
      this.values(t, ramGb);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * RAM the server gets: MEMORY when the template has it. A template without MEMORY has a
   * fixed RAM (its recommendation): any other value is 400, never silently replaced.
   */
  private effectiveGb(t: GameTemplate, memoryGb: number): number {
    if (memoryField(t)) return memoryGb;
    const fixed = gbOf(t.ram.recommended);
    if (fixed !== null && fixed !== memoryGb) throw new ShareError(400, 'invalid_input');
    return memoryGb;
  }

  // ---- friend side ---------------------------------------------------------------------

  private quotaOf(f: StoredFriend): FriendCreateQuota {
    const q = this.quotaFor(f);
    if (q === null) throw new ShareError(404, 'not_found');
    return q;
  }

  private templateName(templateId: string): string {
    return (this.deps.games.templates.get(templateId)?.template.name ?? templateId).slice(0, 60);
  }

  /** GET friend/create (404 without quota). Only the friend's own requests. */
  info(f: StoredFriend): FriendCreateInfo {
    const q = this.quotaOf(f);
    const s = this.load();
    const used = this.usage(s, f.id);
    const templates = q.templateIds
      .flatMap((id) => {
        const t = this.template(q, id);
        const ramGb = t ? this.suggestedGb(t, q.maxRamGb) : null;
        // Only games that can fit the quota and need no setting from the admin.
        return t && ramGb !== null && this.creatable(t, ramGb)
          ? [{ id, name: t.name.slice(0, 60), ramGb }]
          : [];
      })
      .slice(0, 20);
    const requests = s.requests
      .filter((r) => r.friendId === f.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, FRIEND_CREATE_REQUESTS_MAX)
      .map((r) => ({
        id: r.id,
        templateName: this.templateName(r.templateId),
        name: r.name,
        memoryGb: r.memoryGb,
        state: r.state,
        createdAt: iso(r.createdAt),
        reason: r.reason,
      }));
    return strictOut(friendCreateInfoSchema, {
      quota: {
        maxServers: q.maxServers,
        maxRamGb: q.maxRamGb,
        usedServers: used.servers,
        usedRamGb: used.ramGb,
        approval: q.approval,
      },
      templates,
      requests,
    });
  }

  /**
   * POST friend/create: checks the quota (game in the list, RAM, count incl. open
   * requests, at most 3 open), stores the request and either asks the admin (push) or,
   * with approval "auto", places it at once.
   */
  async request(
    f: StoredFriend,
    req: FriendCreateGameRequest,
    ip: string | null,
    via: ShareVia,
  ): Promise<FriendCreateInfo> {
    const q = this.quotaOf(f);
    const t = this.template(q, req.templateId);
    if (!t || req.memoryGb > q.maxRamGb) throw new ShareError(400, 'invalid_input');
    const memoryGb = this.effectiveGb(t, req.memoryGb);
    this.values(t, memoryGb);
    const s = this.load();
    const used = this.usage(s, f.id);
    const open = s.requests.filter((r) => r.friendId === f.id && r.state === 'pending').length;
    if (
      used.servers + 1 > q.maxServers ||
      open >= FRIEND_CREATE_PENDING_MAX ||
      f.grants.length + open >= FRIEND_GRANTS_MAX
    ) {
      throw new ShareError(409, 'busy');
    }
    if (used.ramGb + memoryGb > q.maxRamGb) throw new ShareError(409, 'insufficient_ram');
    const row: StoredRequest = {
      id: randomToken(12),
      friendId: f.id,
      templateId: t.id,
      name: req.name,
      memoryGb,
      state: 'pending',
      createdAt: this.deps.now(),
      decidedAt: null,
      gameId: null,
      reason: null,
    };
    this.change((cur) => ({ ...cur, requests: this.prune([...cur.requests, row], f.id) }));
    this.audit(`friend:${f.id}`, 'friend.create_requested', f.id, {
      name: f.name,
      request: row.id,
      templateId: t.id,
      game: row.name,
      memoryGb,
      ip,
      via,
    });
    // Defensive: a quota that would change relay or router never places by itself.
    if (q.approval === 'auto' && !needsApproval(q)) {
      await this.place(row.id, 'system');
    } else {
      this.deps.alerts.log(
        `friend-create:${row.id}`,
        'info',
        `Freund ${f.name} möchte einen ${t.name}-Server`,
        `„${row.name}“ mit ${String(memoryGb)} GB RAM. Unter Freunde annehmen oder ablehnen.`,
        null,
        'game',
      );
    }
    const fresh = this.deps.friends.stored(f.id) ?? f;
    return this.info(fresh);
  }

  /** At most FRIEND_CREATE_REQUESTS_MAX per friend: drop the oldest decided first. */
  private prune(list: StoredRequest[], friendId: string): StoredRequest[] {
    const mine = list.filter((r) => r.friendId === friendId);
    const over = mine.length - FRIEND_CREATE_REQUESTS_MAX;
    if (over <= 0) return list;
    const drop = new Set(
      mine
        .filter((r) => r.state !== 'pending')
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(0, over)
        .map((r) => r.id),
    );
    return list.filter((r) => !drop.has(r.id));
  }

  // ---- admin side ----------------------------------------------------------------------

  private adminView(r: StoredRequest): AdminFriendCreateRequest {
    const game = r.gameId === null ? undefined : this.deps.games.row(r.gameId);
    return adminFriendCreateRequestSchema.parse({
      id: r.id,
      friendId: r.friendId,
      friendName: this.deps.friends.stored(r.friendId)?.name ?? 'gelöscht',
      templateId: r.templateId,
      templateName: this.templateName(r.templateId),
      name: r.name,
      memoryGb: r.memoryGb,
      state: r.state,
      createdAt: iso(r.createdAt),
      decidedAt: iso(r.decidedAt),
      gameId: r.gameId,
      serverName: game ? this.serverName(game.serverId) : null,
      reason: r.reason,
    });
  }

  /** Open first, then newest first. */
  list(): AdminFriendCreateRequest[] {
    return this.load()
      .requests.sort(
        (a, b) =>
          Number(b.state === 'pending') - Number(a.state === 'pending') ||
          b.createdAt - a.createdAt,
      )
      .slice(0, ADMIN_LIST_MAX)
      .map((r) => this.adminView(r));
  }

  private pendingRow(id: string): StoredRequest {
    if (!friendCreateRequestIdSchema.safeParse(id).success) throw new HttpError(404, 'not_found');
    const r = this.load().requests.find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'not_found');
    if (r.state !== 'pending') throw new HttpError(409, 'conflict');
    return r;
  }

  async approve(id: string): Promise<AdminFriendCreateRequest> {
    this.pendingRow(id);
    const r = await this.place(id, 'admin');
    return this.adminView(r);
  }

  reject(id: string): AdminFriendCreateRequest {
    this.pendingRow(id);
    const r = this.setRequest(id, { state: 'rejected', decidedAt: this.deps.now() });
    if (!r) throw new HttpError(404, 'not_found');
    this.audit('admin', 'friend.create_rejected', r.friendId, { request: id, game: r.name });
    return this.adminView(r);
  }

  /**
   * Places a pending request: quota checked again, then the first allowed server where
   * games.create succeeds (agent offline, RAM reserve, architecture, name taken: next
   * one). Everything up to the recorded owner is synchronous.
   */
  private async place(id: string, actor: 'admin' | 'system'): Promise<StoredRequest> {
    const r = this.pendingRow(id);
    const now = this.deps.now();
    const fail = (reason: string, details: object = {}): StoredRequest => {
      const out = this.setRequest(id, { state: 'failed', decidedAt: now, reason }) ?? r;
      this.audit(actor, 'friend.create_failed', r.friendId, {
        request: id,
        game: r.name,
        reason,
        ...details,
      });
      return out;
    };
    const f = this.deps.friends.stored(r.friendId);
    if (
      !f ||
      f.revokedAt !== null ||
      f.disabledAt !== null ||
      (f.expiresAt !== null && f.expiresAt <= now)
    ) {
      return fail(REVOKED_REASON);
    }
    const q = this.quotaFor(f);
    const t = q === null ? null : this.template(q, r.templateId);
    if (q === null || t === null) return fail(CLEARED_REASON);
    const used = this.usage(this.load(), f.id, id);
    if (used.servers + 1 > q.maxServers || used.ramGb + r.memoryGb > q.maxRamGb) {
      return fail(QUOTA_REASON);
    }
    // The friend's grant must fit, else the game would exist without access for him.
    if (f.grants.length >= FRIEND_GRANTS_MAX) return fail(GRANTS_REASON);
    let values: Record<string, string>;
    try {
      values = this.values(t, r.memoryGb);
    } catch {
      return fail(NO_ROOM_REASON, { why: 'values' });
    }
    const tried: { serverId: string; error: string }[] = [];
    let gameId: string | null = null;
    const ingressId = q.connect.ingressServerId;
    const relay = this.connect?.relay;
    const own = new Set(friendServerIdsOf(this.deps.db, f.id));
    let onOwn = false;
    for (const serverId of q.serverIds) {
      try {
        // M26c: behind an ingress, the public ports come from its range (free there and
        // on the host); on the ingress itself the game is reached on its public IP.
        let ports: Record<string, number> | undefined;
        let externalAddress = q.connect.address;
        // M45: on the friend's own server the admin's ingress and router never apply.
        if (own.has(serverId)) externalAddress = '';
        else if (ingressId !== null) {
          const picked = relay?.pickPorts(ingressId, serverId, t.ports) ?? null;
          if (picked === null) throw new HttpError(409, 'conflict');
          ports = picked;
          externalAddress = serverId === ingressId ? (relay?.ingressIp(ingressId) ?? '') : '';
        }
        const game = this.deps.games.create({
          templateId: t.id,
          serverId,
          name: r.name,
          values,
          ...(ports ? { ports } : {}),
          autoStopMinutes: 15,
          wakeOnConnect: true,
          externalAddress,
        });
        gameId = game.id;
        onOwn = own.has(serverId);
        break;
      } catch (err) {
        tried.push({ serverId, error: err instanceof HttpError ? err.code : 'error' });
      }
    }
    if (gameId === null) return fail(NO_ROOM_REASON, { tried });
    const placed =
      this.setRequest(id, { state: 'approved', decidedAt: now, gameId, reason: null }) ?? r;
    const owner: Owner = { gameId, friendId: f.id, memoryGb: r.memoryGb, grantKey: null };
    this.change((s) => ({ ...s, owners: [...s.owners, owner] }));
    this.audit(actor, 'friend.create_approved', f.id, {
      request: id,
      gameId,
      game: r.name,
      templateId: t.id,
      memoryGb: r.memoryGb,
      serverId: this.deps.games.row(gameId)?.serverId ?? null,
      tried,
    });
    await this.finish(f.id, gameId);
    if (!onOwn && !(await this.applyConnect(q, gameId, actor))) {
      return this.setRequest(id, { reason: CONNECT_REASON }) ?? placed;
    }
    return placed;
  }

  /**
   * M26c: relay through the ingress (as PUT /api/games/:id/relay) or the router port
   * forward (as PUT /api/portforward/games/:id; the admin approved it with the quota).
   * False when it could not be set up (the game runs, the admin is told in the audit).
   */
  private async applyConnect(
    q: FriendCreateQuota,
    gameId: string,
    actor: 'admin' | 'system',
  ): Promise<boolean> {
    const c = q.connect;
    const row = this.deps.games.row(gameId);
    if (!row) return false;
    try {
      // Never without the admin's (step-up) approval.
      if (needsApproval(q) && actor !== 'admin') throw new HttpError(403, 'forbidden');
      if (c.ingressServerId !== null) {
        if (row.serverId === c.ingressServerId) return true;
        const relay = this.connect?.relay;
        if (!relay) throw new HttpError(409, 'conflict');
        await relay.setRelay(gameId, { ingressServerId: c.ingressServerId }, actor);
      } else if (c.portForward) {
        const pf = this.connect?.portForward() ?? null;
        if (!pf || this.connect?.modules.enabled('fritzbox') !== true) {
          throw new HttpError(409, 'conflict');
        }
        pf.setGame(gameId, true, true, actor);
      }
      return true;
    } catch (err) {
      const code = err instanceof HttpError ? err.code : 'error';
      this.audit('system', 'friend.create_connect_failed', gameId, { game: row.name, code });
      this.deps.log.info({ gameId, code }, 'friend game connect failed');
      return false;
    }
  }

  /** Grant with FRIEND_OWN_PERMS and M10 priority "niedrig" + "may be stopped". */
  private async finish(friendId: string, gameId: string): Promise<void> {
    try {
      await this.deps.throttle.setGamePriority(gameId, {
        priority: 'niedrig',
        allowStop: true,
        allowStopWithPlayers: false,
      });
    } catch (err) {
      this.deps.log.error({ gameId, err: { name: (err as Error).name } }, 'friend game priority');
    }
    // Only rights the game can have (world download needs world paths in the template).
    const perms: SharePerm[] = FRIEND_OWN_PERMS.filter((p) => {
      try {
        this.deps.shares.checkPerms(gameId, [p]);
        return true;
      } catch {
        return false;
      }
    });
    try {
      const key = await this.deps.friends.addOwnGrant(friendId, gameId, perms);
      this.change((s) => ({
        ...s,
        owners: s.owners.map((o) => (o.gameId === gameId ? { ...o, grantKey: key } : o)),
      }));
    } catch (err) {
      this.deps.log.error({ gameId, err: { name: (err as Error).name } }, 'friend game grant');
    }
  }

  // ---- revoke --------------------------------------------------------------------------

  private closePending(friendId: string, reason: string): void {
    const now = this.deps.now();
    let closed = 0;
    this.change((s) => ({
      ...s,
      requests: s.requests.map((r) => {
        if (r.friendId !== friendId || r.state !== 'pending') return r;
        closed += 1;
        return { ...r, state: 'rejected' as const, decidedAt: now, reason };
      }),
    }));
    if (closed > 0) {
      this.audit('admin', 'friend.create_closed', friendId, { requests: closed, reason });
    }
  }

  /**
   * Revoked, expired or deleted friend: open requests closed, own servers stopped (also
   * when their setup still runs: they are stopped as soon as it ends), owned by the admin.
   */
  private release(friendId: string, reason: string): void {
    this.closePending(friendId, reason);
    const own = this.load().owners.filter((o) => o.friendId === friendId);
    if (own.length === 0) return;
    const ids = own.map((o) => o.gameId).filter((id) => this.deps.games.row(id) !== undefined);
    this.change((s) => ({
      ...s,
      owners: s.owners.filter((o) => o.friendId !== friendId),
      stops: [...s.stops.filter((id) => !ids.includes(id)), ...ids],
    }));
    for (const id of ids) {
      this.audit('admin', 'friend.create_owner_cleared', friendId, {
        gameId: id,
        game: this.deps.games.row(id)?.name ?? null,
        reason,
      });
      this.tryStop(id);
    }
  }

  private dropStop(gameId: string): void {
    this.stopFailures.delete(gameId);
    const s = this.load();
    if (s.stops.includes(gameId)) {
      this.save({ ...s, stops: s.stops.filter((id) => id !== gameId) });
    }
  }

  /**
   * Stops a former friend server. During setup nothing happens (the change at its end
   * tries again); busy and agent_offline stay queued; other errors give up after
   * STOP_TRIES.
   */
  private tryStop(gameId: string): void {
    if (this.stopping.has(gameId) || !this.load().stops.includes(gameId)) return;
    const row = this.deps.games.row(gameId);
    if (!row || row.phase === 'failed') {
      this.dropStop(gameId);
      return;
    }
    if (row.phase === 'setup') return;
    this.stopping.add(gameId);
    this.track(
      this.deps.games
        .action(gameId, 'stop', 'system')
        .then(() => {
          this.dropStop(gameId);
          this.audit('system', 'friend.create_stopped', gameId, { game: row.name });
        })
        .catch((err: unknown) => {
          const code = err instanceof HttpError ? err.code : 'error';
          if (code === 'busy' || code === 'agent_offline') return;
          const n = (this.stopFailures.get(gameId) ?? 0) + 1;
          this.stopFailures.set(gameId, n);
          this.deps.log.info({ gameId, code, tries: n }, 'friend game stop failed');
          if (n >= STOP_TRIES) this.dropStop(gameId);
        })
        .finally(() => {
          this.stopping.delete(gameId);
        }),
    );
  }

  /**
   * Periodic (scheduler): friends that expired or no longer exist lose their servers like
   * a revoke; queued stops are tried again.
   */
  sweep(): void {
    const s = this.load();
    const now = this.deps.now();
    const ids = new Set([
      ...s.owners.map((o) => o.friendId),
      ...s.requests.filter((r) => r.state === 'pending').map((r) => r.friendId),
    ]);
    for (const id of ids) {
      const f = this.deps.friends.stored(id);
      if (!f || f.revokedAt !== null) this.release(id, REVOKED_REASON);
      else if (f.expiresAt !== null && f.expiresAt <= now) this.release(id, EXPIRED_REASON);
    }
    for (const id of this.load().stops) this.tryStop(id);
  }

  /** Former friend servers still waiting for their stop (tests). */
  pendingStops(): string[] {
    return this.load().stops;
  }

  /** A deleted game no longer counts for anyone's quota. */
  forgetGame(gameId: string): void {
    const s = this.load();
    if (!s.owners.some((o) => o.gameId === gameId)) return;
    this.save({ ...s, owners: s.owners.filter((o) => o.gameId !== gameId) });
  }

  /** Friend whose server this is (admin view, tests). */
  ownerOf(gameId: string): string | null {
    return this.load().owners.find((o) => o.gameId === gameId)?.friendId ?? null;
  }
}

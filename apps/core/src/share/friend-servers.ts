import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { count, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  FRIEND_SERVER_TAG,
  FRIEND_SERVERS_MAX,
  ONBOARDING_TTL_MINUTES,
  PRODUCT_NAME,
  tailnetIpSchema,
  type FriendServer,
  type FriendServerAdmin,
  type FriendServerEnroll,
  type FriendServerList,
  type FriendServerOverview,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { gameServers, servers } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { OnboardingError, withAuthKey, type OnboardingService } from '../servers/onboarding.js';
import type { ServerService } from '../servers/service.js';
import { TailscaleError, type TailscaleJoin } from '../servers/tailscale.js';
import { aclWarnings, SHARE_CORE_HOST } from './acl.js';
import { WindowLimiter } from './limits.js';
import type { FriendService, StoredFriend } from './friends.js';
import { ShareError, type ShareVia } from './service.js';

/**
 * M45: friends connect own servers (docs/M45-FRIEND-SERVERS-PLAN.md). The server joins
 * the tailnet with FRIEND_SERVER_TAG (single-use key, minted per command) and enrolls
 * with an ordinary onboarding code. Who owns which server is kept in settings
 * (`share.friendServers`), no migration. The tailnet rule lets the tag reach only the
 * core on port 443.
 */

export const FRIEND_SERVERS_KEY = 'share.friendServers';
const ACL_KEY = 'share.friendServerAcl';
/** All friends together keep this many onboarding codes open (the admin keeps the rest). */
export const FRIEND_SERVERS_PENDING_MAX = 5;
/** New commands per friend and hour (every one mints a Tailscale key). */
export const FRIEND_SERVER_ENROLL_LIMIT = 6;

const entrySchema = z.object({
  /** Onboarding id. */
  id: z.string(),
  friendId: z.string(),
  name: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  keyId: z.string().nullable(),
  serverId: z.string().nullable(),
});
type Entry = z.infer<typeof entrySchema>;

function readEntries(db: Db): Entry[] {
  const raw = readSetting(db, FRIEND_SERVERS_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    const p = entrySchema.safeParse(e);
    return p.success ? [p.data] : [];
  });
}

/**
 * Ids of every server a friend connected. Read directly from the settings, so the
 * admin's automations (role "every server", scheduled updates, move targets) can leave
 * them out without a service dependency.
 */
export function friendServerIds(db: Db): Set<string> {
  return new Set(readEntries(db).flatMap((e) => (e.serverId !== null ? [e.serverId] : [])));
}

/** Server ids connected by this friend. */
export function friendServerIdsOf(db: Db, friendId: string): string[] {
  return readEntries(db)
    .filter((e) => e.friendId === friendId && e.serverId !== null)
    .map((e) => e.serverId as string);
}

// ---- tailnet rule --------------------------------------------------------------------

const TAG_RE = /^tag:[a-z0-9][a-z0-9-]{0,62}$/;

export interface FriendServerAcl {
  tagOwners: Record<string, string[]>;
  hosts: Record<string, string>;
  acls: { action: 'accept'; src: string[]; dst: string[] }[];
}

/** The tag, owned by the admins (and the OAuth client's tag), may reach only the core:443. */
export function friendServerAcl(coreIp: string, ownerTag?: string): FriendServerAcl {
  const owners =
    ownerTag !== undefined && TAG_RE.test(ownerTag) && ownerTag !== FRIEND_SERVER_TAG
      ? ['autogroup:admin', ownerTag]
      : ['autogroup:admin'];
  const extra = owners[1] !== undefined ? { [owners[1]]: ['autogroup:admin'] } : {};
  return {
    tagOwners: { ...extra, [FRIEND_SERVER_TAG]: owners },
    hosts: { [SHARE_CORE_HOST]: coreIp },
    acls: [{ action: 'accept', src: [FRIEND_SERVER_TAG], dst: [`${SHARE_CORE_HOST}:443`] }],
  };
}

export function friendServerAclSnippet(coreIp: string, ownerTag?: string): string {
  return `// ${PRODUCT_NAME}: servers of friends (M45). Add to the tailnet policy.\n${JSON.stringify(
    friendServerAcl(coreIp, ownerTag),
    null,
    2,
  )}\n`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Adds the entries when missing; existing ones are kept. Throws when no object. */
export function mergeFriendServerAcl(policy: unknown, coreIp: string, ownerTag?: string): Obj {
  if (!isObj(policy)) throw new Error('policy is not an object');
  const want = friendServerAcl(coreIp, ownerTag);
  const next: Obj = { ...policy };
  const tagOwners = isObj(next['tagOwners']) ? { ...next['tagOwners'] } : {};
  for (const [tag, o] of Object.entries(want.tagOwners)) {
    if (tag !== FRIEND_SERVER_TAG && !(tag in tagOwners)) tagOwners[tag] = o;
  }
  const owners = tagOwners[FRIEND_SERVER_TAG];
  const wantOwners = want.tagOwners[FRIEND_SERVER_TAG] ?? [];
  if (!Array.isArray(owners)) tagOwners[FRIEND_SERVER_TAG] = wantOwners;
  else {
    const add = wantOwners.filter((o) => !owners.includes(o));
    if (add.length > 0) tagOwners[FRIEND_SERVER_TAG] = [...(owners as unknown[]), ...add];
  }
  next['tagOwners'] = tagOwners;
  const hosts = isObj(next['hosts']) ? { ...next['hosts'] } : {};
  hosts[SHARE_CORE_HOST] = coreIp;
  next['hosts'] = hosts;
  const acls = Array.isArray(next['acls']) ? [...(next['acls'] as unknown[])] : [];
  if (!acls.some((a) => same(a, want.acls[0]))) acls.push(want.acls[0]);
  next['acls'] = acls;
  return next;
}

/** A source that also matches friend servers: everything, every tagged node, a range. */
function coversFriendServers(src: unknown): boolean {
  if (typeof src !== 'string') return false;
  if (src === '*' || src === 'autogroup:tagged' || src === FRIEND_SERVER_TAG) return true;
  const m = /\/(\d{1,3})$/.exec(src);
  return m !== null && Number(m[1]) < (src.includes(':') ? 128 : 32);
}

/**
 * Rules that would let a friend server reach more than the core: a rule whose source
 * covers friend servers (`*`, `autogroup:tagged`, the friend tag, an IP range) with any
 * other destination, plus the share warnings (src "*", Funnel for other nodes).
 */
export function friendAclWarnings(policy: unknown): string[] {
  if (!isObj(policy)) return [];
  const out = aclWarnings(policy);
  for (const key of ['acls', 'grants'] as const) {
    const rules = Array.isArray(policy[key]) ? (policy[key] as unknown[]) : [];
    for (const r of rules) {
      if (!isObj(r) || !Array.isArray(r['src']) || !r['src'].some(coversFriendServers)) continue;
      const dst = Array.isArray(r['dst']) ? r['dst'] : [];
      if (dst.length === 0 || dst.some((d) => d !== `${SHARE_CORE_HOST}:443`)) {
        out.push(
          `"${key}": a rule lets ${FRIEND_SERVER_TAG} reach more than ${SHARE_CORE_HOST}:443.`,
        );
      }
    }
  }
  return out;
}

async function defaultCoreIp(host: string): Promise<string | null> {
  try {
    const r = await lookup(host, { family: 4 });
    return tailnetIpSchema.safeParse(r.address).success ? r.address : null;
  } catch {
    return null;
  }
}

// ---- service -------------------------------------------------------------------------

export interface FriendServerDeps {
  db: Db;
  now: Clock;
  friends: Pick<FriendService, 'stored' | 'allStored'>;
  /** Own servers the friend may have (role right; 0 without a login). */
  allowed: (f: StoredFriend) => number;
  onboarding: Pick<OnboardingService, 'create' | 'status' | 'cancel' | 'hub'>;
  tailscale: Pick<
    TailscaleJoin,
    'configured' | 'mintTagged' | 'revoke' | 'changePolicy' | 'readPolicy' | 'clientTag'
  >;
  servers: Pick<ServerService, 'summary' | 'row'>;
  /** Cuts off the agent of a server a friend command tried to take over (token, connection). */
  takenOver: (serverId: string) => void;
  /** Removes a server for good (agent token, connection, alerts, row), like DELETE /servers/:id. */
  removeServer: (serverId: string) => void;
  /** Host name of the core in the tailnet (from HZ_BASE_URL), null without one. */
  coreHost: () => string | null;
  resolveCoreIp?: (host: string) => Promise<string | null>;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export class FriendServerService {
  private readonly enrollLimit: WindowLimiter;

  constructor(private readonly deps: FriendServerDeps) {
    this.enrollLimit = new WindowLimiter(FRIEND_SERVER_ENROLL_LIMIT, 60 * 60_000, deps.now);
  }

  private save(list: Entry[]): void {
    writeSetting(this.deps.db, FRIEND_SERVERS_KEY, list, this.deps.now());
  }

  /**
   * Current entries: a finished onboarding gets its server id; a code that expired
   * without a server and a server that no longer exists are dropped.
   */
  private entries(): Entry[] {
    const list = readEntries(this.deps.db);
    let changed = false;
    const next: Entry[] = [];
    for (const e of list) {
      if (e.serverId !== null) {
        if (this.deps.servers.summary(e.serverId) === null) {
          changed = true;
          continue;
        }
        next.push(e);
        continue;
      }
      const st = this.deps.onboarding.status(e.id);
      if (st?.state === 'connected' && st.serverId !== null) {
        changed = true;
        // The enrollment re-used a row that existed before the command (an admin server
        // whose agent was revoked, same name): never hand it over. Its new agent is cut off.
        const row = this.deps.servers.row(st.serverId);
        if (row && row.createdAt < e.createdAt) {
          this.deps.takenOver(st.serverId);
          this.audit('system', 'friend.server_refused', e.friendId, {
            name: e.name,
            serverId: st.serverId,
          });
          continue;
        }
        next.push({ ...e, serverId: st.serverId, keyId: null });
      } else if (st === null || st.state === 'expired') {
        changed = true;
      } else {
        next.push(e);
      }
    }
    if (changed) this.save(next);
    return next;
  }

  /** An agent connected: bind a finished command to its server right away. */
  connected(serverId: string): void {
    if (readEntries(this.deps.db).some((e) => e.serverId === null || e.serverId === serverId)) {
      this.entries();
    }
  }

  ids(): Set<string> {
    return new Set(this.entries().flatMap((e) => (e.serverId !== null ? [e.serverId] : [])));
  }

  ownerOf(serverId: string): string | null {
    return this.entries().find((e) => e.serverId === serverId)?.friendId ?? null;
  }

  aclReady(): boolean {
    const v = readSetting(this.deps.db, ACL_KEY);
    return isObj(v) && typeof v['setAt'] === 'number';
  }

  private ready(): boolean {
    return (
      this.aclReady() && this.deps.tailscale.configured() && this.deps.onboarding.hub() !== null
    );
  }

  private gamesOn(serverId: string): number {
    return (
      this.deps.db
        .select({ n: count() })
        .from(gameServers)
        .where(eq(gameServers.serverId, serverId))
        .get()?.n ?? 0
    );
  }

  private view(e: Entry): FriendServer {
    const s = e.serverId !== null ? this.deps.servers.summary(e.serverId) : null;
    return {
      id: e.serverId ?? e.id,
      name: s?.name ?? e.name,
      state: e.serverId !== null ? 'connected' : 'waiting',
      expiresAt: e.serverId === null ? iso(e.expiresAt) : null,
      status: s?.status ?? null,
      online: s?.connected ?? false,
      lastSeen: s?.lastSeen ?? null,
      cpu: s?.cpu ?? null,
      ramPct: s?.ramPct ?? null,
      diskPct: s?.diskPct ?? null,
      games: e.serverId !== null ? this.gamesOn(e.serverId) : 0,
    };
  }

  // ---- friend side -----------------------------------------------------------------

  list(f: StoredFriend): FriendServerList {
    const own = this.entries().filter((e) => e.friendId === f.id);
    return {
      servers: own.slice(0, FRIEND_SERVERS_MAX).map((e) => this.view(e)),
      max: Math.min(this.deps.allowed(f), FRIEND_SERVERS_MAX),
      ready: this.ready(),
    };
  }

  /** Full agent name: `<user>-<name>` (user name dots and underscores become dashes). */
  private fullName(f: StoredFriend, name: string): string {
    const user = (f.login?.username ?? 'friend').replace(/[._]+/g, '-').replace(/-+$/, '');
    return `${user}-${name}`.slice(0, 63).replace(/-+$/, '');
  }

  async enroll(
    f: StoredFriend,
    name: string,
    ip: string,
    via: ShareVia,
  ): Promise<FriendServerEnroll> {
    const max = this.deps.allowed(f);
    if (max <= 0) throw new ShareError(403, 'forbidden');
    if (!this.ready()) throw new ShareError(409, 'not_ready');
    const all = this.entries();
    if (all.filter((e) => e.friendId === f.id).length >= max) {
      throw new ShareError(409, 'limit_reached');
    }
    if (all.filter((e) => e.serverId === null).length >= FRIEND_SERVERS_PENDING_MAX) {
      throw new ShareError(409, 'busy');
    }
    const wait = this.enrollLimit.hit(f.id);
    if (wait !== null) throw new ShareError(429, 'rate_limited', { retryAfter: wait });
    const hub = this.deps.onboarding.hub();
    if (!hub) throw new ShareError(409, 'not_ready');
    const full = this.fullName(f, name);
    // Never the name of an existing server (also one whose agent was revoked).
    if (this.deps.db.select({ id: servers.id }).from(servers).where(eq(servers.name, full)).get()) {
      throw new ShareError(409, 'name_taken');
    }
    let created;
    try {
      created = this.deps.onboarding.create(full, 'friend');
    } catch (err) {
      if (!(err instanceof OnboardingError)) throw err;
      if (err.reason === 'name_taken') throw new ShareError(409, 'name_taken');
      if (err.reason === 'too_many') throw new ShareError(409, 'busy');
      throw new ShareError(409, 'not_ready');
    }
    // Reserve the slot before the key is made, so parallel requests see it.
    const createdAt = this.deps.now();
    this.save([
      ...readEntries(this.deps.db),
      {
        id: created.id,
        friendId: f.id,
        name: full,
        createdAt,
        expiresAt: Date.parse(created.expiresAt),
        keyId: null,
        serverId: null,
      },
    ]);
    const release = (): void => {
      this.deps.onboarding.cancel(created.id);
      this.save(readEntries(this.deps.db).filter((x) => x.id !== created.id));
    };
    let key;
    try {
      key = await this.deps.tailscale.mintTagged(
        full,
        FRIEND_SERVER_TAG,
        ONBOARDING_TTL_MINUTES * 60,
      );
    } catch (err) {
      release();
      if (err instanceof TailscaleError) throw new ShareError(503, 'unavailable');
      throw err;
    }
    // Never without the friend tag: a key-less command would ask for a tailnet login.
    if (!key) {
      release();
      throw new ShareError(409, 'not_ready');
    }
    const withKey = withAuthKey(created, hub.origin, key.key);
    const keyId = key.id;
    this.save(readEntries(this.deps.db).map((x) => (x.id === created.id ? { ...x, keyId } : x)));
    this.audit(`friend:${f.id}`, 'friend.server_enroll', f.id, { name: full, ip, via });
    return { id: created.id, name: full, command: withKey.oneLiner, expiresAt: created.expiresAt };
  }

  /** Removes an own server or cancels a waiting one. Another friend's id is not found. */
  remove(f: StoredFriend, id: string, ip: string, via: ShareVia): FriendServerList {
    const e = this.entries().find((x) => x.friendId === f.id && (x.serverId ?? x.id) === id);
    if (!e) throw new ShareError(404, 'not_found');
    this.drop(e);
    this.audit(`friend:${f.id}`, 'friend.server_removed', f.id, { name: e.name, ip, via });
    return this.list(f);
  }

  private drop(e: Entry): void {
    if (e.serverId !== null) {
      this.deps.removeServer(e.serverId);
    } else {
      this.deps.onboarding.cancel(e.id);
      if (e.keyId !== null) void this.deps.tailscale.revoke(e.keyId);
    }
    this.save(readEntries(this.deps.db).filter((x) => x.id !== e.id));
  }

  /** The friend was deleted: every server of theirs goes too. */
  friendRemoved(friendId: string): void {
    for (const e of this.entries().filter((x) => x.friendId === friendId)) this.drop(e);
  }

  /** Locked account: waiting codes stop (connected servers stay, the friend sees nothing). */
  friendDisabled(friendId: string): void {
    for (const e of this.entries().filter((x) => x.friendId === friendId && x.serverId === null)) {
      this.drop(e);
    }
  }

  // ---- admin side ------------------------------------------------------------------

  private async coreIp(): Promise<string | null> {
    const host = this.deps.coreHost();
    if (host === null) return null;
    const ip = await (this.deps.resolveCoreIp ?? defaultCoreIp)(host);
    return ip !== null && isIP(ip) !== 0 ? ip : null;
  }

  private ownerTag(): string | undefined {
    return this.deps.tailscale.configured() ? this.deps.tailscale.clientTag() : undefined;
  }

  async overview(): Promise<FriendServerOverview> {
    const names = new Map(this.deps.friends.allStored().map((f) => [f.id, f.name]));
    const servers: FriendServerAdmin[] = this.entries().map((e) => {
      const s = e.serverId !== null ? this.deps.servers.summary(e.serverId) : null;
      return {
        id: e.serverId ?? e.id,
        serverId: e.serverId,
        name: s?.name ?? e.name,
        friendId: e.friendId,
        friendName: (names.get(e.friendId) ?? '').slice(0, 80),
        state: e.serverId !== null ? 'connected' : 'waiting',
        online: s?.connected ?? false,
      };
    });
    const ip = await this.coreIp();
    return {
      servers,
      acl: !this.deps.tailscale.configured()
        ? 'no_tailscale'
        : this.aclReady()
          ? 'ready'
          : 'missing',
      snippet: ip === null ? null : friendServerAclSnippet(ip, this.ownerTag()),
    };
  }

  /** Sets the tailnet rule (auto) or records that the admin pasted it (manual). */
  async setAcl(mode: 'auto' | 'manual'): Promise<FriendServerOverview> {
    if (!this.deps.tailscale.configured()) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Erst Tailscale in den Einstellungen verbinden',
      );
    }
    if (mode === 'auto') {
      const ip = await this.coreIp();
      if (ip === null) {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Adresse der Zentrale im Tailnet unbekannt',
        );
      }
      let r: Awaited<ReturnType<TailscaleJoin['changePolicy']>>;
      try {
        r = await this.deps.tailscale.changePolicy((p) => {
          if (friendAclWarnings(p).length > 0) throw new Error('open');
          return mergeFriendServerAcl(p, ip, this.ownerTag());
        });
      } catch {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Die Tailnet-Policy erlaubt zu viel (src "*"). Erst einschränken oder die Regel von Hand einfügen.',
        );
      }
      if (r === 'no_access' || r === 'missing') {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Kein Zugriff auf die Tailnet-Policy. Die Regel von Hand einfügen.',
        );
      }
    } else {
      // Pasted by hand: refuse only when the policy is readable and clearly too open.
      const policy: unknown = await this.deps.tailscale.readPolicy().catch(() => null);
      if (policy !== null && friendAclWarnings(policy).length > 0) {
        throw new HttpError(409, 'conflict', undefined, 'Die Tailnet-Policy erlaubt zu viel.');
      }
    }
    writeSetting(this.deps.db, ACL_KEY, { setAt: this.deps.now(), mode }, this.deps.now());
    this.audit('admin', 'friend.server_acl_set', null, { mode });
    return this.overview();
  }

  /** Admin removes a friend server (or cancels a waiting one). */
  async adminRemove(id: string): Promise<FriendServerOverview> {
    const e = this.entries().find((x) => (x.serverId ?? x.id) === id);
    if (!e) throw new HttpError(404, 'not_found');
    this.drop(e);
    this.audit('admin', 'friend.server_removed', e.friendId, { name: e.name });
    return this.overview();
  }

  private audit(actor: string, action: string, target: string | null, details: object): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor,
      action,
      ...(target !== null ? { target } : {}),
      details: details as Record<string, unknown>,
    });
  }
}

import { createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  discordUserIdSchema,
  FRIEND_GRANTS_MAX,
  FRIENDS_MAX,
  friendCreateQuotaSchema,
  friendGameKeySchema,
  friendOverviewResponseSchema,
  friendSchema,
  sharePermSchema,
  sharePinSchema,
  sharePlayerNameSchema,
  shareTokenSchema,
  type Friend,
  type FriendAccount,
  type FriendCreateQuota,
  type FriendOverview,
  type SharePerm,
} from '@hz/shared';
import { hashPassword, verifyPassword } from '../auth/password.js';
import type { Clock } from '../clock.js';
import { randomToken, sha256Hex } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import type { GameService } from '../games/service.js';
import type { WhitelistRequests } from '../games/whitelist-requests.js';
import { HttpError } from '../http/errors.js';
import { WindowLimiter } from './limits.js';
import {
  PIN_GRANT_MAX,
  PIN_GRANT_MS,
  PIN_LOCK_MS,
  PIN_MAX_FAILURES,
  ShareError,
  strictOut,
  type ShareContext,
  type ShareService,
  type ShareVia,
} from './service.js';

/**
 * M26 friends (packages/shared/src/api/friends.ts): one personal link per friend for
 * several game servers. A friend's games are grants, i.e. ordinary share links owned by
 * the friend (their own tokens are never shown), so rights, share_audit, RAM reserve and
 * whitelist requests work exactly like share links (service.ts).
 *
 * Stored in the settings table (key `share.friends`, JSON list; no migration): a friend
 * has at most 20 grants and there are at most 200 friends. Writes are synchronous
 * read-modify-write steps (better-sqlite3), so no await sits between a read and its write.
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const KEY = 'share.friends';
const TOUCH_MS = MIN;
/** Minecraft name changes per friend and hour. */
export const FRIEND_MINECRAFT_PER_HOUR = 5;
const EXPIRY_MS = { '1d': DAY, '7d': 7 * DAY, '14d': 14 * DAY, '30d': 30 * DAY, never: null };

/** Own hash domain: a friend token never matches a share link or the gateway token. */
export const friendTokenHash = (t: string): string => sha256Hex(`friend:${t}`);

const storedSchema = z.object({
  id: z.string(),
  name: z.string(),
  discordId: discordUserIdSchema.nullable().catch(null),
  tokenHash: z.string(),
  pinHash: z.string().nullable(),
  pinFailures: z.number().int().min(0),
  lockedUntil: z.number().nullable(),
  expiresAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
  lastUsedAt: z.number().nullable(),
  createdAt: z.number(),
  grants: z.array(z.string()),
  minecraftName: sharePlayerNameSchema.nullable().catch(null),
  autoWhitelist: z.boolean(),
  /** M26b: quota for own game servers; missing in older rows (= none). */
  create: friendCreateQuotaSchema.nullable().catch(null),
  /**
   * M44: login of the account (null: only the personal link). With a login the link
   * opens nothing; it only sets the password while `setupUntil` lies ahead (reset).
   */
  login: z
    .object({
      username: z.string(),
      passwordHash: z.string(),
      failures: z.number().int().min(0),
      lockedUntil: z.number().nullable(),
      lastLoginAt: z.number().nullable(),
      setAt: z.number(),
    })
    .nullable()
    .default(null),
  /** M44: one-time password link (reset) valid until then. */
  setupUntil: z.number().nullable().default(null),
  /** M44: role (null: friend from before M44, no role). */
  roleId: z.string().nullable().default(null),
  /** M44: own print access of this account (null: from the role). */
  printOverride: z.boolean().nullable().default(null),
  /** M44: locked by the admin (no login, no session, no link). */
  disabledAt: z.number().nullable().default(null),
});
export type StoredFriend = z.infer<typeof storedSchema>;

export interface GrantInput {
  gameId: string;
  perms: SharePerm[];
}

/** M26b hooks of the friend-create module (friend-create.ts), set after construction. */
export interface FriendCreateHooks {
  /** Throws 400 when the quota names unknown games or servers. */
  checkQuota(q: FriendCreateQuota): void;
  /** Grant of a server the friend created: kept as it is by update(). */
  ownGrant(key: string): boolean;
  /** The friend was revoked: stop the own servers (they then belong to the admin). */
  revoked(friendId: string): void;
  /** The create right was taken away: open requests are refused. */
  cleared(friendId: string): void;
  /** The (revoked or expired) friend was deleted: same as revoked. */
  removed(friendId: string): void;
}

/** M44 hooks of the account module (accounts.ts), set after construction. */
export interface FriendAccountHooks {
  /** Friend id of a valid session token, else null. */
  sessionFriend(token: string): string | null;
  /** Rights on a game server after the role's cap. */
  capPerms(f: StoredFriend, perms: SharePerm[]): SharePerm[];
  /** Account part of the admin view. */
  view(f: StoredFriend): FriendAccount;
  /** The friend was revoked or deleted: every session ends. */
  ended(friendId: string): void;
}

export interface FriendServiceDeps {
  db: Db;
  now: Clock;
  games: GameService;
  shares: ShareService;
  whitelist?: WhitelistRequests;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export class FriendService {
  private readonly pinGrants = new Map<string, number>();
  private readonly grantKey = randomBytes(32);
  private readonly minecraftLimit: WindowLimiter;

  constructor(private readonly deps: FriendServiceDeps) {
    this.minecraftLimit = new WindowLimiter(FRIEND_MINECRAFT_PER_HOUR, 60 * MIN, deps.now);
  }

  // ---- storage -----------------------------------------------------------------------

  /** M44: all stored friends (accounts module). */
  allStored(): StoredFriend[] {
    return this.all();
  }

  /** M44: synchronous read-modify-write of one friend (accounts module). */
  mutate(id: string, fn: (f: StoredFriend) => StoredFriend): StoredFriend | null {
    return this.change(id, fn);
  }

  private accountHooks: FriendAccountHooks | null = null;

  setAccountHooks(hooks: FriendAccountHooks): void {
    this.accountHooks = hooks;
  }

  private all(): StoredFriend[] {
    const raw = readSetting(this.deps.db, KEY);
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((r) => {
      const p = storedSchema.safeParse(r);
      return p.success ? [p.data] : [];
    });
  }

  private save(list: StoredFriend[]): void {
    writeSetting(this.deps.db, KEY, list, this.deps.now());
  }

  /** Read-modify-write of one friend (synchronous). Returns the new value or null. */
  private change(id: string, fn: (f: StoredFriend) => StoredFriend): StoredFriend | null {
    const list = this.all();
    const i = list.findIndex((f) => f.id === id);
    const cur = list[i];
    if (i < 0 || cur === undefined) return null;
    const next = fn(cur);
    list[i] = next;
    this.save(list);
    return next;
  }

  stored(id: string): StoredFriend | null {
    return this.all().find((f) => f.id === id) ?? null;
  }

  private stateOf(f: StoredFriend): Friend['state'] {
    if (f.revokedAt !== null) return 'revoked';
    if (f.expiresAt !== null && f.expiresAt <= this.deps.now()) return 'expired';
    return 'active';
  }

  private audit(action: string, target: string, details?: Record<string, unknown>): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action,
      target,
      ...(details ? { details } : {}),
    });
  }

  // ---- admin -------------------------------------------------------------------------

  view(f: StoredFriend): Friend {
    const now = this.deps.now();
    const grants = f.grants.flatMap((key) => {
      const row = this.deps.shares.row(key);
      if (!row) return [];
      const link = this.deps.shares.toLink(row);
      return [
        {
          key,
          gameId: row.gameId,
          gameName: this.deps.games.row(row.gameId)?.name ?? 'gelöscht',
          perms: link.perms,
          state: link.state,
        },
      ];
    });
    return friendSchema.parse({
      id: f.id,
      name: f.name,
      discordId: f.discordId,
      hasPin: f.pinHash !== null,
      state: this.stateOf(f),
      autoWhitelist: f.autoWhitelist,
      minecraftName: f.minecraftName,
      grants,
      create: f.create,
      account: this.accountHooks?.view(f) ?? {
        username: f.login?.username ?? null,
        roleId: f.roleId,
        print: f.printOverride,
        disabled: f.disabledAt !== null,
        sessions: 0,
        lastLoginAt: iso(f.login?.lastLoginAt ?? null),
        loginLockedUntil: null,
      },
      expiresAt: iso(f.expiresAt),
      revokedAt: iso(f.revokedAt),
      lastUsedAt: iso(f.lastUsedAt),
      lockedUntil: f.lockedUntil !== null && f.lockedUntil > now ? iso(f.lockedUntil) : null,
      createdAt: iso(f.createdAt),
    });
  }

  /** Active first, newest first. */
  list(): Friend[] {
    const rank = { active: 0, expired: 1, revoked: 2 } as const;
    return this.all()
      .map((f) => this.view(f))
      .sort((a, b) => rank[a.state] - rank[b.state] || b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Friend | null {
    const f = this.stored(id);
    return f ? this.view(f) : null;
  }

  /** Grant links for `grants` (all or nothing). Their tokens are dropped at once. */
  private async createGrants(name: string, grants: readonly GrantInput[]): Promise<string[]> {
    const created: string[] = [];
    try {
      for (const g of grants) {
        const perms = z.array(sharePermSchema).parse(g.perms);
        const { share } = await this.deps.shares.create(g.gameId, {
          person: name,
          perms,
          expires: 'never',
        });
        created.push(share.id);
      }
    } catch (err) {
      for (const id of created) {
        this.deps.shares.revoke(id);
        this.deps.shares.remove(id);
      }
      throw err;
    }
    return created;
  }

  private createHooks: FriendCreateHooks | null = null;

  setCreateHooks(hooks: FriendCreateHooks): void {
    this.createHooks = hooks;
  }

  /**
   * M26b: a create quota needs a PIN (M44: or a login) and known games and servers (400
   * otherwise).
   */
  private checkCreate(q: FriendCreateQuota, hasPin: boolean): FriendCreateQuota {
    if (!hasPin) {
      throw new HttpError(
        400,
        'invalid_input',
        undefined,
        'Wer Server erstellen darf, braucht eine PIN oder ein Konto mit Passwort',
      );
    }
    const clean = friendCreateQuotaSchema.parse(q);
    if (!this.createHooks) throw new HttpError(400, 'invalid_input');
    this.createHooks.checkQuota(clean);
    return clean;
  }

  async create(req: {
    name: string;
    discordId?: string | undefined;
    expires: keyof typeof EXPIRY_MS;
    pin?: string | undefined;
    autoWhitelist: boolean;
    grants: GrantInput[];
    create?: FriendCreateQuota | undefined;
    /** M44: an account with a login from the start (invitation). */
    account?: { username: string; passwordHash: string; roleId: string | null } | undefined;
  }): Promise<{ friend: Friend; token: string }> {
    if (this.all().length >= FRIENDS_MAX) {
      throw new HttpError(409, 'conflict', undefined, 'Zu viele Freunde');
    }
    const quota =
      req.create === undefined
        ? null
        : this.checkCreate(req.create, req.pin !== undefined || req.account !== undefined);
    const grants = await this.createGrants(req.name, req.grants);
    const now = this.deps.now();
    const token = randomToken(32);
    const ttl = EXPIRY_MS[req.expires];
    const f: StoredFriend = {
      id: randomToken(12),
      name: req.name,
      discordId: req.discordId ?? null,
      tokenHash: friendTokenHash(token),
      pinHash: req.pin === undefined ? null : await hashPassword(req.pin),
      pinFailures: 0,
      lockedUntil: null,
      expiresAt: ttl === null ? null : now + ttl,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: now,
      grants,
      minecraftName: null,
      autoWhitelist: req.autoWhitelist,
      create: quota,
      login: req.account
        ? {
            username: req.account.username,
            passwordHash: req.account.passwordHash,
            failures: 0,
            lockedUntil: null,
            lastLoginAt: null,
            setAt: now,
          }
        : null,
      setupUntil: null,
      roleId: req.account?.roleId ?? null,
      printOverride: null,
      disabledAt: null,
    };
    // M44: the user name is unique; checked again inside the synchronous write.
    const list = this.all();
    const username = f.login?.username;
    if (username !== undefined && list.some((x) => x.login?.username === username)) {
      for (const key of grants) this.deps.shares.revoke(key);
      throw new ShareError(409, 'username_taken');
    }
    this.save([...list, f]);
    this.audit('friend.created', f.id, {
      name: f.name,
      games: req.grants.map((g) => ({ gameId: g.gameId, perms: g.perms })),
      expires: req.expires,
      hasPin: f.pinHash !== null,
      autoWhitelist: f.autoWhitelist,
      create: quota,
    });
    return { friend: this.view(f), token };
  }

  /** Replaces the grants: removed games are revoked at once, changed rights apply at once. */
  async update(
    id: string,
    req: {
      autoWhitelist: boolean;
      grants: GrantInput[];
      /** M26b: null takes the right away, undefined keeps it. */
      create?: FriendCreateQuota | null | undefined;
    },
  ): Promise<Friend | null> {
    const f = this.stored(id);
    if (!f) return null;
    if (this.stateOf(f) !== 'active') throw new HttpError(409, 'conflict');
    const quota =
      req.create === undefined
        ? f.create
        : req.create === null
          ? null
          : this.checkCreate(req.create, f.pinHash !== null || f.login !== null);
    // With a role the dialog sends every right of a game (the role caps them): what the
    // game cannot do (no whitelist, no world folders) is dropped instead of refused.
    const grants =
      f.roleId === null
        ? req.grants
        : req.grants.map((g) => {
            const can = this.deps.shares.supportedPerms(g.gameId);
            const perms = g.perms.filter((p) => can.includes(p));
            if (perms.length === 0) throw new HttpError(400, 'invalid_input');
            return { ...g, perms };
          });
    const byGame = new Map(grants.map((g) => [g.gameId, g.perms]));
    const keep: string[] = [];
    const drop: string[] = [];
    const seen = new Set<string>();
    const fromInvites: string[] = [];
    for (const key of f.grants) {
      const row = this.deps.shares.row(key);
      if (!row) continue;
      if (this.inviteGrant(key)) {
        fromInvites.push(key);
        continue;
      }
      // M26b: a server the friend created keeps its grant (and is not granted twice).
      if (this.createHooks?.ownGrant(key) === true) {
        fromInvites.push(key);
        seen.add(row.gameId);
        continue;
      }
      const perms = byGame.get(row.gameId);
      if (perms === undefined || seen.has(row.gameId) || row.revokedAt !== null) {
        drop.push(key);
        continue;
      }
      seen.add(row.gameId);
      keep.push(key);
    }
    // 1. Check the rights of the kept grants (no write), 2. create the new grants (rolled
    // back on any error), 3. only then change rights and revoke: no half update.
    const kept = keep.flatMap((key) => {
      const row = this.deps.shares.row(key);
      if (!row) return [];
      const perms = z.array(sharePermSchema).parse(byGame.get(row.gameId) ?? []);
      this.deps.shares.checkPerms(row.gameId, perms);
      return [{ key, perms }];
    });
    const added = await this.createGrants(
      f.name,
      grants.filter((g) => !seen.has(g.gameId)),
    );
    for (const k of kept) this.deps.shares.setPerms(k.key, k.perms);
    for (const key of drop) this.deps.shares.revoke(key);
    const next = this.change(id, (cur) => ({
      ...cur,
      autoWhitelist: req.autoWhitelist,
      grants: [...keep, ...fromInvites, ...added],
      create: quota,
    }));
    this.audit('friend.updated', id, {
      games: grants.map((g) => ({ gameId: g.gameId, perms: g.perms })),
      autoWhitelist: req.autoWhitelist,
      ...(req.create === undefined ? {} : { create: quota }),
    });
    if (f.create !== null && quota === null) this.createHooks?.cleared(id);
    return next ? this.view(next) : null;
  }

  /**
   * M39 Teil 2: grants that belong to a redeemed invitation. The admin takes them away by
   * revoking the invitation; editing the friend (update) leaves them as they are.
   */
  private inviteGrant: (key: string) => boolean = () => false;

  setInviteGrants(fn: (key: string) => boolean): void {
    this.inviteGrant = fn;
  }

  /**
   * M39 Teil 2: a redeemed invitation becomes its own grant (own share row, own rights,
   * own expiry), never merged into an existing one: revoking the invitation then takes
   * away exactly what it gave. 409 only when the friend has FRIEND_GRANTS_MAX grants.
   * Returns the grant key.
   */
  async addInviteGrant(
    id: string,
    gameId: string,
    perms: SharePerm[],
    expires: keyof typeof EXPIRY_MS,
  ): Promise<string> {
    const f = this.stored(id);
    if (!f || this.stateOf(f) !== 'active') throw new HttpError(409, 'conflict');
    const clean = z.array(sharePermSchema).parse(perms);
    if (f.grants.length >= FRIEND_GRANTS_MAX) throw new HttpError(409, 'conflict');
    const { share } = await this.deps.shares.create(gameId, {
      person: f.name,
      perms: clean,
      expires,
    });
    const next = this.change(id, (cur) => ({ ...cur, grants: [...cur.grants, share.id] }));
    if (!next) {
      this.deps.shares.revoke(share.id);
      throw new HttpError(409, 'conflict');
    }
    this.audit('friend.updated', id, { games: [{ gameId, perms: clean }], via: 'invite' });
    return share.id;
  }

  /**
   * M26b: the grant of a server the friend created (exactly `perms`, never expires).
   * Returns the grant key; 409 when the friend is not active or has FRIEND_GRANTS_MAX.
   */
  async addOwnGrant(id: string, gameId: string, perms: SharePerm[]): Promise<string> {
    const f = this.stored(id);
    if (!f || this.stateOf(f) !== 'active') throw new HttpError(409, 'conflict');
    const clean = z.array(sharePermSchema).min(1).parse(perms);
    if (f.grants.length >= FRIEND_GRANTS_MAX) throw new HttpError(409, 'conflict');
    const { share } = await this.deps.shares.create(gameId, {
      person: f.name,
      perms: clean,
      expires: 'never',
    });
    const next = this.change(id, (cur) =>
      this.stateOf(cur) === 'active' ? { ...cur, grants: [...cur.grants, share.id] } : cur,
    );
    if (!next?.grants.includes(share.id)) {
      this.deps.shares.revoke(share.id);
      throw new HttpError(409, 'conflict');
    }
    this.audit('friend.updated', id, { games: [{ gameId, perms: clean }], via: 'create' });
    return share.id;
  }

  /** An existing share link becomes a grant (its own token keeps working). */
  adopt(id: string, shareId: string): Friend | null {
    const f = this.stored(id);
    if (!f) return null;
    if (this.stateOf(f) !== 'active') throw new HttpError(409, 'conflict');
    const row = this.deps.shares.row(shareId);
    if (!row) throw new HttpError(404, 'not_found');
    if (this.deps.shares.linkState(row) !== 'active') throw new HttpError(409, 'conflict');
    if (this.all().some((x) => x.grants.includes(shareId))) {
      throw new HttpError(409, 'conflict', undefined, 'Der Link gehört schon einem Freund');
    }
    const games = new Set(f.grants.flatMap((k) => this.deps.shares.row(k)?.gameId ?? []));
    if (games.has(row.gameId)) {
      throw new HttpError(409, 'conflict', undefined, 'Der Freund hat diesen Gameserver schon');
    }
    if (f.grants.length >= 20) throw new HttpError(409, 'conflict');
    this.deps.shares.setPerson(shareId, f.name);
    const next = this.change(id, (cur) => ({ ...cur, grants: [...cur.grants, shareId] }));
    this.audit('friend.adopted', id, { shareId, gameId: row.gameId });
    return next ? this.view(next) : null;
  }

  private readonly endListeners: ((friendId: string) => void)[] = [];

  /** M45: called when a friend is revoked or deleted (their own servers leave). */
  onEnded(fn: (friendId: string) => void): void {
    this.endListeners.push(fn);
  }

  /** Revokes the friend and all grants at once (410 for the friend). Idempotent. */
  revoke(id: string): Friend | null {
    const f = this.stored(id);
    if (!f) return null;
    for (const key of f.grants) this.deps.shares.revoke(key);
    const next = this.change(id, (cur) => ({
      ...cur,
      revokedAt: cur.revokedAt ?? this.deps.now(),
    }));
    this.audit('friend.revoked', id, { name: f.name });
    this.accountHooks?.ended(id);
    // M26b: own servers stop at once and belong to the admin from now on.
    this.createHooks?.revoked(id);
    for (const fn of this.endListeners) fn(id);
    return next ? this.view(next) : null;
  }

  /** New personal link; the old one stops working at once. Resets the PIN lock. */
  newLink(id: string): { friend: Friend; token: string } | null {
    const f = this.stored(id);
    if (!f) return null;
    if (this.stateOf(f) !== 'active') throw new HttpError(409, 'conflict');
    const token = randomToken(32);
    const next = this.change(id, (cur) => ({
      ...cur,
      tokenHash: friendTokenHash(token),
      pinFailures: 0,
      lockedUntil: null,
    }));
    this.audit('friend.link_renewed', id, { name: f.name });
    return next ? { friend: this.view(next), token } : null;
  }

  /** Deletes a revoked or expired friend (grant links and audit stay). */
  remove(id: string): 'ok' | 'not_found' | 'active' {
    const f = this.stored(id);
    if (!f) return 'not_found';
    if (this.stateOf(f) === 'active') return 'active';
    this.save(this.all().filter((x) => x.id !== id));
    this.audit('friend.deleted', id, { name: f.name });
    this.accountHooks?.ended(id);
    this.createHooks?.removed(id);
    for (const fn of this.endListeners) fn(id);
    return 'ok';
  }

  // ---- friend: authentication ----------------------------------------------------------

  private byToken(token: string): StoredFriend | null {
    const hash = friendTokenHash(token);
    return this.all().find((f) => f.tokenHash === hash) ?? null;
  }

  private friendAudit(f: StoredFriend, action: string, ip: string | null, via: ShareVia): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: `friend:${f.id}`,
      action,
      target: f.id,
      details: { name: f.name, ip, via },
    });
  }

  private checkState(f: StoredFriend): void {
    if (f.revokedAt !== null) throw new ShareError(410, 'revoked');
    if (f.expiresAt !== null && f.expiresAt <= this.deps.now()) {
      throw new ShareError(410, 'expired');
    }
  }

  private checkLock(f: StoredFriend): void {
    const now = this.deps.now();
    if (f.lockedUntil !== null && f.lockedUntil > now) {
      throw new ShareError(423, 'locked', {
        retryAfter: Math.max(1, Math.ceil((f.lockedUntil - now) / 1000)),
      });
    }
  }

  private grantId(f: StoredFriend, pin: string): string {
    return createHmac('sha256', this.grantKey)
      .update(`${f.tokenHash}|${f.pinHash ?? ''}|${pin}`, 'utf8')
      .digest('hex');
  }

  private hasGrant(id: string): boolean {
    const until = this.pinGrants.get(id);
    if (until === undefined) return false;
    if (until <= this.deps.now()) {
      this.pinGrants.delete(id);
      return false;
    }
    return true;
  }

  private addGrant(id: string): void {
    this.pinGrants.delete(id);
    while (this.pinGrants.size >= PIN_GRANT_MAX) {
      const oldest = this.pinGrants.keys().next();
      if (oldest.done) break;
      this.pinGrants.delete(oldest.value);
    }
    this.pinGrants.set(id, this.deps.now() + PIN_GRANT_MS);
  }

  /**
   * PIN check with the same rules as share links: one try is reserved synchronously
   * before the (async) argon2 verify, 5 wrong PINs lock for 15 minutes.
   */
  private async verifyPin(
    f: StoredFriend,
    pin: string | undefined,
    ip: string | null,
    via: ShareVia,
  ): Promise<string> {
    // No PIN given: ask for it (no failed attempt is counted).
    if (pin === undefined || pin.length === 0) {
      const lockOver = f.lockedUntil !== null && f.lockedUntil <= this.deps.now();
      throw new ShareError(401, 'pin_required', {
        triesLeft: lockOver ? PIN_MAX_FAILURES : Math.max(0, PIN_MAX_FAILURES - f.pinFailures),
      });
    }
    const now = this.deps.now();
    let attempt = 0;
    const reserved = this.change(f.id, (cur) => {
      const lockOver = cur.lockedUntil !== null && cur.lockedUntil <= now;
      const failures = lockOver ? 0 : cur.pinFailures;
      if (!lockOver && (cur.lockedUntil !== null || failures >= PIN_MAX_FAILURES)) return cur;
      attempt = failures + 1;
      return { ...cur, pinFailures: attempt, lockedUntil: lockOver ? null : cur.lockedUntil };
    });
    if (!reserved || attempt === 0) {
      if (reserved) this.checkLock(reserved);
      throw new ShareError(423, 'locked', { retryAfter: PIN_LOCK_MS / 1000 });
    }
    let ok: boolean;
    try {
      ok = sharePinSchema.safeParse(pin).success && (await verifyPassword(f.pinHash ?? '', pin));
    } catch {
      ok = false;
    }
    if (ok) {
      this.change(f.id, (cur) => ({ ...cur, pinFailures: 0, lockedUntil: null }));
      return pin;
    }
    if (attempt >= PIN_MAX_FAILURES) {
      this.change(f.id, (cur) => ({
        ...cur,
        pinFailures: PIN_MAX_FAILURES,
        lockedUntil: this.deps.now() + PIN_LOCK_MS,
      }));
      this.friendAudit(f, 'friend.pin_locked', ip, via);
      throw new ShareError(423, 'locked', { retryAfter: PIN_LOCK_MS / 1000 });
    }
    this.friendAudit(f, 'friend.pin_failed', ip, via);
    throw new ShareError(401, 'pin_wrong', { triesLeft: PIN_MAX_FAILURES - attempt });
  }

  /** M44: the admin locked the account (403). */
  private checkDisabled(f: StoredFriend): void {
    if (f.disabledAt !== null) throw new ShareError(403, 'disabled');
  }

  private touch(f: StoredFriend): StoredFriend {
    if (f.lastUsedAt === null || this.deps.now() - f.lastUsedAt >= TOUCH_MS) {
      return this.change(f.id, (cur) => ({ ...cur, lastUsedAt: this.deps.now() })) ?? f;
    }
    return f;
  }

  /**
   * Token -> friend. M44: a session token of an account first; else the personal link,
   * which opens nothing once the account has a login (401 login_required). Then state
   * (410), lock (403 disabled, 423), PIN (401). Unknown and malformed tokens give the
   * same 404 as share links.
   */
  async authenticate(
    token: string | undefined,
    pin: string | undefined,
    ip: string | null,
    via: ShareVia,
  ): Promise<StoredFriend> {
    if (token === undefined || !shareTokenSchema.safeParse(token).success) {
      throw new ShareError(404, 'not_found');
    }
    const sessionOf = this.accountHooks?.sessionFriend(token) ?? null;
    if (sessionOf !== null) {
      const f = this.stored(sessionOf);
      if (!f) throw new ShareError(404, 'not_found');
      this.checkState(f);
      this.checkDisabled(f);
      return this.touch(f);
    }
    const f = await this.authenticateLink(token, pin, ip, via);
    if (f.login !== null) throw new ShareError(401, 'login_required');
    return f;
  }

  /**
   * The personal link alone (M44: also of an account with a login, for setting the
   * password): state (410), disabled (403), lock (423), PIN (401).
   */
  async authenticateLink(
    token: string | undefined,
    pin: string | undefined,
    ip: string | null,
    via: ShareVia,
  ): Promise<StoredFriend> {
    if (token === undefined || !shareTokenSchema.safeParse(token).success) {
      throw new ShareError(404, 'not_found');
    }
    const f = this.byToken(token);
    if (!f) throw new ShareError(404, 'not_found');
    this.checkState(f);
    this.checkDisabled(f);
    this.checkLock(f);
    if (f.pinHash !== null) {
      // A remembered grant (same friend, same PIN, recently verified) skips the hash check;
      // everything else goes through verifyPin, which also rejects a missing PIN.
      const remembered = pin !== undefined && pin.length > 0 && this.hasGrant(this.grantId(f, pin));
      if (!remembered) this.addGrant(this.grantId(f, await this.verifyPin(f, pin, ip, via)));
    }
    // Re-read: revoked, renewed or locked while the PIN was checked.
    const fresh = this.byToken(token);
    if (!fresh) throw new ShareError(404, 'not_found');
    this.checkState(fresh);
    this.checkDisabled(fresh);
    this.checkLock(fresh);
    return this.touch(fresh);
  }

  /** M44: rights on a game after the role's cap. */
  private capped(f: StoredFriend, perms: SharePerm[]): SharePerm[] {
    return this.accountHooks ? this.accountHooks.capPerms(f, perms) : perms;
  }

  /**
   * Context of one game of the friend (header X-Share-Game). A key that is not one of the
   * friend's grants, or a grant the admin took away, is 403 and audited.
   */
  async gameContext(
    token: string | undefined,
    pin: string | undefined,
    ip: string | null,
    via: ShareVia,
    key: string,
  ): Promise<ShareContext> {
    const f = await this.authenticate(token, pin, ip, via);
    if (!friendGameKeySchema.safeParse(key).success) throw new ShareError(400, 'invalid_input');
    const ctx = f.grants.includes(key) ? this.deps.shares.contextForGrant(key, ip, via) : null;
    if (!ctx) {
      this.friendAudit(f, 'friend.denied', ip, via);
      throw new ShareError(403, 'forbidden');
    }
    return { ...ctx, perms: this.capped(f, ctx.perms) };
  }

  // ---- friend: API -------------------------------------------------------------------

  /** All active games of the friend with their status (fixed texts only). */
  overview(f: StoredFriend, ip: string | null, via: ShareVia): FriendOverview {
    const wl = this.deps.whitelist;
    const games = f.grants.flatMap((key) => {
      const raw = this.deps.shares.contextForGrant(key, ip, via);
      if (!raw) return [];
      const ctx = { ...raw, perms: this.capped(f, raw.perms) };
      const status = this.deps.shares.peek(ctx);
      const own = f.minecraftName
        ? wl?.ofShare(key).find((r) => r.player === f.minecraftName)
        : undefined;
      return [
        {
          key,
          perms: ctx.perms,
          game: status.game,
          whitelist: own?.state ?? 'none',
          // M26c: a server the friend created (only the friend's own grant on it).
          own: this.createHooks?.ownGrant(key) === true,
        },
      ];
    });
    return strictOut(friendOverviewResponseSchema, {
      person: f.name,
      expiresAt: iso(f.expiresAt),
      minecraftName: f.minecraftName,
      games,
    });
  }

  /**
   * The friend's Minecraft name: stored, then asked for on every Minecraft game of the
   * friend with right whitelist or whitelist_request (push to the admin), or approved at
   * once when autoWhitelist is on and the game runs. 5 changes per hour.
   */
  async setMinecraft(
    f: StoredFriend,
    player: string,
    ip: string | null,
    via: ShareVia,
  ): Promise<FriendOverview> {
    if (!sharePlayerNameSchema.safeParse(player).success) {
      throw new ShareError(400, 'invalid_input');
    }
    const wait = this.minecraftLimit.hit(f.id);
    if (wait !== null) throw new ShareError(429, 'rate_limited', { retryAfter: wait });
    const next = this.change(f.id, (cur) => ({ ...cur, minecraftName: player })) ?? f;
    const wl = this.deps.whitelist;
    for (const key of next.grants) {
      const raw = this.deps.shares.contextForGrant(key, ip, via);
      if (!raw || !wl?.supported(raw.link.gameId)) continue;
      const ctx = { ...raw, perms: this.capped(f, raw.perms) };
      if (!ctx.perms.includes('whitelist') && !ctx.perms.includes('whitelist_request')) continue;
      const r = wl.ask(ctx.link, player);
      if (!r.ok) continue;
      this.deps.shares.recordFor(ctx, 'whitelist_request', player);
      if (next.autoWhitelist) {
        try {
          await wl.decide(r.request.id, 'approve');
          writeAudit(this.deps.db, this.deps.now(), {
            actor: `friend:${f.id}`,
            action: 'friend.whitelist_auto',
            target: ctx.link.gameId,
            details: { player, requestId: r.request.id },
          });
        } catch {
          // Game not running: the request stays open for the admin.
        }
      }
    }
    return this.overview(next, ip, via);
  }
}

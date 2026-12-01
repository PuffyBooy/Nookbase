import { z } from 'zod';
import {
  ACCOUNT_LOGIN_LOCK_MS,
  ACCOUNT_LOGIN_MAX_FAILURES,
  ACCOUNT_ROLES_MAX,
  ACCOUNT_SESSION_IDLE_MS,
  ACCOUNT_SESSION_MAX_MS,
  ACCOUNT_SESSIONS_MAX,
  accountPasswordSchema,
  accountUsernameSchema,
  BUILTIN_ROLE_IDS,
  DEFAULT_ROLE_ID,
  roleCreateSchema,
  roleRightsSchema,
  sharePermSchema,
  type AccountSession,
  type Friend,
  type FriendAccount,
  type Role,
  type RoleCreate,
  type RoleCreateRequest,
  type RoleRights,
  type SharePerm,
} from '@hz/shared';
import { dummyPasswordHash, hashPassword, verifyPassword } from '../auth/password.js';
import type { Clock } from '../clock.js';
import { randomToken, sha256Hex } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { friendTokenHash, type FriendService, type StoredFriend } from './friends.js';
import { ShareError, type ShareService, type ShareVia } from './service.js';

/**
 * M44 "Konten und Rechte" (packages/shared/src/api/accounts.ts).
 *
 * Stored in the settings table (no migration):
 * - `share.roles`: own roles and changed built-in roles (missing built-ins use DEFAULTS),
 * - `share.sessions`: session tokens (only SHA-256 in an own hash domain).
 * The login itself, the role and the lock sit on the friend (friends.ts).
 *
 * Every write is a synchronous read-modify-write (better-sqlite3); a login attempt is
 * reserved synchronously before the (async) argon2 check, so parallel guesses cannot
 * get past the limit of 5.
 */

const ROLES_KEY = 'share.roles';
const SESSIONS_KEY = 'share.sessions';
const DAY = 24 * 60 * 60_000;
/** A reset link sets a new password within this time. */
export const ACCOUNT_RESET_MS = 7 * DAY;
const TOUCH_MS = 60_000;

/** Own hash domain: a session never matches a friend link, share link or invitation. */
export const sessionTokenHash = (t: string): string => sha256Hex(`account-session:${t}`);

const ALL_PERMS = sharePermSchema.options;

/** Built-in roles. Their rights can be changed, their names and ids not. */
export const ROLE_DEFAULTS: Record<
  (typeof BUILTIN_ROLE_IDS)[number],
  RoleRights & { name: string }
> = {
  guest: { name: 'Gast', gamePerms: [], print: false, create: null, ownServers: 0 },
  friend: {
    name: 'Freund',
    gamePerms: [
      'power',
      'restart',
      'console_read',
      'console',
      'whitelist',
      'whitelist_request',
      'world_download',
      'print',
      'wish',
    ],
    print: false,
    create: roleCreateSchema.parse({ maxServers: 1, maxRamGb: 4 }),
    ownServers: 1,
  },
  trusted: {
    name: 'Vertraut',
    gamePerms: [...ALL_PERMS],
    print: true,
    create: roleCreateSchema.parse({ maxServers: 2, maxRamGb: 8 }),
    ownServers: 3,
  },
};

const isBuiltin = (id: string): id is (typeof BUILTIN_ROLE_IDS)[number] =>
  (BUILTIN_ROLE_IDS as readonly string[]).includes(id);

const storedRoleSchema = roleRightsSchema.extend({ id: z.string(), name: z.string() });
type StoredRole = z.infer<typeof storedRoleSchema>;

const sessionSchema = z.object({
  id: z.string(),
  hash: z.string(),
  friendId: z.string(),
  createdAt: z.number(),
  lastUsedAt: z.number(),
});
type StoredSession = z.infer<typeof sessionSchema>;

export interface AccountServiceDeps {
  db: Db;
  now: Clock;
  friends: FriendService;
  shares: Pick<ShareService, 'permsOf'>;
  /** Admin check of a role's create right (friend-create.ts), 400 when it cannot work. */
  checkRoleCreate: (rc: RoleCreate) => void;
  /** The create right of these friends may have ended: open requests are refused. */
  createCleared: (friendId: string) => void;
  /** The own print access of this friend may have ended: open print jobs are withdrawn. */
  printCleared: (friendId: string) => void;
  /** M45: the account was locked: waiting commands for own servers stop. */
  serversCleared?: (friendId: string) => void;
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export class AccountService {
  constructor(private readonly deps: AccountServiceDeps) {
    deps.friends.setAccountHooks({
      sessionFriend: (token) => this.sessionFriend(token),
      capPerms: (f, perms) => this.capPerms(f, perms),
      view: (f) => this.accountView(f),
      ended: (id) => {
        this.endSessions(id);
      },
    });
  }

  // ---- roles -------------------------------------------------------------------------

  private storedRoles(): StoredRole[] {
    const raw = readSetting(this.deps.db, ROLES_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((r) => {
      const p = storedRoleSchema.safeParse(r);
      return p.success ? [p.data] : [];
    });
  }

  private saveRoles(list: StoredRole[]): void {
    writeSetting(this.deps.db, ROLES_KEY, list, this.deps.now());
  }

  /** Built-ins first (stored change or default), then own roles. */
  private allRoles(): StoredRole[] {
    const stored = this.storedRoles();
    const builtins = BUILTIN_ROLE_IDS.map((id) => {
      const s = stored.find((r) => r.id === id);
      const d = ROLE_DEFAULTS[id];
      return s ? { ...s, name: d.name } : { id, ...d };
    });
    return [...builtins, ...stored.filter((r) => !isBuiltin(r.id))];
  }

  role(id: string | null): StoredRole | null {
    if (id === null) return null;
    return this.allRoles().find((r) => r.id === id) ?? null;
  }

  roles(): Role[] {
    const friends = this.deps.friends.allStored();
    return this.allRoles().map((r) => ({
      id: r.id,
      name: r.name,
      builtin: isBuiltin(r.id),
      gamePerms: r.gamePerms,
      print: r.print,
      create: r.create,
      ownServers: r.ownServers,
      members: friends.filter((f) => f.roleId === r.id).length,
    }));
  }

  private roleView(id: string): Role {
    const r = this.roles().find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'not_found');
    return r;
  }

  private cleanRights(req: RoleCreateRequest): RoleRights & { name: string } {
    const rights = roleRightsSchema.parse({
      gamePerms: req.gamePerms,
      print: req.print,
      create: req.create,
      ownServers: req.ownServers,
    });
    if (rights.create !== null) this.deps.checkRoleCreate(rights.create);
    // Same order as the permission list (stable views and audit).
    const gamePerms = ALL_PERMS.filter((p) => rights.gamePerms.includes(p));
    return { ...rights, gamePerms, name: req.name.trim() };
  }

  createRole(req: RoleCreateRequest): Role {
    const clean = this.cleanRights(req);
    const all = this.allRoles();
    if (all.length >= ACCOUNT_ROLES_MAX) {
      throw new HttpError(409, 'conflict', undefined, 'Zu viele Rollen');
    }
    if (all.some((r) => r.name.toLowerCase() === clean.name.toLowerCase())) {
      throw new HttpError(409, 'conflict', undefined, 'Den Namen gibt es schon');
    }
    let id = '';
    do {
      id = `r-${randomToken(6)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '0')}`;
    } while (all.some((r) => r.id === id));
    this.saveRoles([...this.storedRoles(), { id, ...clean }]);
    this.audit('account.role_created', id, { name: clean.name, rights: this.rightsOf(clean) });
    return this.roleView(id);
  }

  updateRole(id: string, req: RoleCreateRequest): Role {
    const cur = this.role(id);
    if (!cur) throw new HttpError(404, 'not_found');
    const clean = this.cleanRights(req);
    const name = isBuiltin(id) ? ROLE_DEFAULTS[id].name : clean.name;
    if (this.allRoles().some((r) => r.id !== id && r.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, 'conflict', undefined, 'Den Namen gibt es schon');
    }
    const before = new Map(
      this.deps.friends.allStored().map((f) => [f.id, this.effective(f)] as const),
    );
    const next: StoredRole = { id, ...clean, name };
    this.saveRoles([...this.storedRoles().filter((r) => r.id !== id), next]);
    this.audit('account.role_updated', id, { name, rights: this.rightsOf(next) });
    this.afterChange(before);
    return this.roleView(id);
  }

  deleteRole(id: string): void {
    if (isBuiltin(id)) throw new HttpError(409, 'conflict', undefined, 'Feste Rolle');
    if (!this.role(id)) throw new HttpError(404, 'not_found');
    if (this.deps.friends.allStored().some((f) => f.roleId === id)) {
      throw new HttpError(409, 'conflict', undefined, 'Die Rolle hat noch Mitglieder');
    }
    this.saveRoles(this.storedRoles().filter((r) => r.id !== id));
    this.audit('account.role_deleted', id, {});
  }

  private rightsOf(r: RoleRights): RoleRights {
    return { gamePerms: r.gamePerms, print: r.print, create: r.create, ownServers: r.ownServers };
  }

  // ---- effective rights --------------------------------------------------------------

  /** Rights of a game grant after the role's cap (no role: unchanged). */
  capPerms(f: StoredFriend, perms: SharePerm[]): SharePerm[] {
    if (f.roleId === null) return perms;
    const r = this.role(f.roleId);
    // A role that no longer exists allows nothing (safest).
    if (!r) return [];
    return perms.filter((p) => r.gamePerms.includes(p));
  }

  /** Own print access from the role or the account (invitations are added elsewhere). */
  print(f: StoredFriend): boolean {
    if (f.printOverride !== null) return f.printOverride;
    return this.role(f.roleId)?.print ?? false;
  }

  /**
   * Create right of the role. Never for a bare personal link without PIN or login: the
   * link alone would be too much power (same rule as the M26b quota).
   */
  roleCreate(f: StoredFriend): RoleCreate | null {
    if (f.login === null && f.pinHash === null) return null;
    return this.role(f.roleId)?.create ?? null;
  }

  /** M45: own servers the account may connect. Only with a login (never a bare link). */
  ownServers(f: StoredFriend): number {
    if (f.login === null || f.disabledAt !== null) return 0;
    return this.role(f.roleId)?.ownServers ?? 0;
  }

  private effective(f: StoredFriend): { print: boolean; create: boolean } {
    return { print: this.print(f), create: this.roleCreate(f) !== null };
  }

  /** Rights that ended by a change: open requests refused, open print jobs withdrawn. */
  private afterChange(before: Map<string, { print: boolean; create: boolean }>): void {
    for (const f of this.deps.friends.allStored()) {
      const was = before.get(f.id);
      if (!was) continue;
      const now = this.effective(f);
      if (was.create && !now.create && f.create === null) this.deps.createCleared(f.id);
      if (was.print && !now.print) this.deps.printCleared(f.id);
    }
  }

  // ---- admin: accounts ---------------------------------------------------------------

  accountView(f: StoredFriend): FriendAccount {
    const now = this.deps.now();
    const lock = f.login?.lockedUntil ?? null;
    return {
      username: f.login?.username ?? null,
      roleId: f.roleId,
      print: f.printOverride,
      disabled: f.disabledAt !== null,
      sessions: this.liveSessions().filter((s) => s.friendId === f.id).length,
      lastLoginAt: iso(f.login?.lastLoginAt ?? null),
      loginLockedUntil: lock !== null && lock > now ? iso(lock) : null,
    };
  }

  private found(id: string): StoredFriend {
    const f = this.deps.friends.stored(id);
    if (!f) throw new HttpError(404, 'not_found');
    return f;
  }

  private view(id: string): Friend {
    const v = this.deps.friends.get(id);
    if (!v) throw new HttpError(404, 'not_found');
    return v;
  }

  setAccess(id: string, roleId: string | null, print: boolean | null): Friend {
    const f = this.found(id);
    if (f.revokedAt !== null) throw new HttpError(409, 'conflict');
    if (roleId !== null && !this.role(roleId)) {
      throw new HttpError(400, 'invalid_input', undefined, 'Unbekannte Rolle');
    }
    // Grants given under a role may hold every right of a game (the role caps them), so
    // an account with a role never goes back to "no role" (that would lift the cap).
    if (roleId === null && f.roleId !== null) {
      throw new HttpError(
        400,
        'invalid_input',
        undefined,
        'Ein Konto mit Rolle braucht eine Rolle',
      );
    }
    const before = new Map([[f.id, this.effective(f)] as const]);
    this.deps.friends.mutate(id, (cur) => ({ ...cur, roleId, printOverride: print }));
    this.audit('account.access_changed', id, { name: f.name, roleId, print });
    this.afterChange(before);
    return this.view(id);
  }

  /** Locks at once: no login, no session (all end), no link. Idempotent. */
  disable(id: string): Friend {
    const f = this.found(id);
    // Open server requests are refused at once.
    this.deps.createCleared(id);
    this.deps.serversCleared?.(id);
    this.deps.friends.mutate(id, (cur) => ({
      ...cur,
      disabledAt: cur.disabledAt ?? this.deps.now(),
    }));
    this.endSessions(id);
    if (f.disabledAt === null) this.audit('account.disabled', id, { name: f.name });
    return this.view(id);
  }

  enable(id: string): Friend {
    const f = this.found(id);
    this.deps.friends.mutate(id, (cur) => ({
      ...cur,
      disabledAt: null,
      login: cur.login ? { ...cur.login, failures: 0, lockedUntil: null } : null,
    }));
    if (f.disabledAt !== null) this.audit('account.enabled', id, { name: f.name });
    return this.view(id);
  }

  logoutAll(id: string): Friend {
    const f = this.found(id);
    const n = this.endSessions(id);
    this.audit('account.logged_out', id, { name: f.name, sessions: n });
    return this.view(id);
  }

  /**
   * A one-time link that sets a new password (account with a login) or makes the login
   * (friend without one). Every session ends at once; the old link is invalid.
   */
  resetLink(id: string): { friend: Friend; token: string } {
    const f = this.found(id);
    if (f.revokedAt !== null || (f.expiresAt !== null && f.expiresAt <= this.deps.now())) {
      throw new HttpError(409, 'conflict');
    }
    const token = randomToken(32);
    this.deps.friends.mutate(id, (cur) => ({
      ...cur,
      tokenHash: friendTokenHash(token),
      setupUntil: cur.login ? this.deps.now() + ACCOUNT_RESET_MS : null,
      pinFailures: 0,
      lockedUntil: null,
      login: cur.login ? { ...cur.login, failures: 0, lockedUntil: null } : null,
    }));
    this.endSessions(id);
    this.audit('account.reset_link', id, { name: f.name });
    return { friend: this.view(id), token };
  }

  // ---- sessions ----------------------------------------------------------------------

  private sessions(): StoredSession[] {
    const raw = readSetting(this.deps.db, SESSIONS_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((r) => {
      const p = sessionSchema.safeParse(r);
      return p.success ? [p.data] : [];
    });
  }

  private saveSessions(list: StoredSession[]): void {
    writeSetting(this.deps.db, SESSIONS_KEY, list, this.deps.now());
  }

  private alive(s: StoredSession, now: number): boolean {
    return (
      now - s.lastUsedAt < ACCOUNT_SESSION_IDLE_MS && now - s.createdAt < ACCOUNT_SESSION_MAX_MS
    );
  }

  private liveSessions(): StoredSession[] {
    const now = this.deps.now();
    return this.sessions().filter((s) => this.alive(s, now));
  }

  private expiry(s: StoredSession): number {
    return Math.min(s.lastUsedAt + ACCOUNT_SESSION_IDLE_MS, s.createdAt + ACCOUNT_SESSION_MAX_MS);
  }

  /** New session; the oldest of the account is dropped beyond ACCOUNT_SESSIONS_MAX. */
  private startSession(friendId: string): AccountSession {
    const now = this.deps.now();
    const token = randomToken(32);
    const s: StoredSession = {
      id: randomToken(9),
      hash: sessionTokenHash(token),
      friendId,
      createdAt: now,
      lastUsedAt: now,
    };
    const live = this.liveSessions();
    const mine = live
      .filter((x) => x.friendId === friendId)
      .sort((a, b) => a.createdAt - b.createdAt);
    const drop = new Set(
      mine.slice(0, Math.max(0, mine.length + 1 - ACCOUNT_SESSIONS_MAX)).map((x) => x.id),
    );
    this.saveSessions([...live.filter((x) => !drop.has(x.id)), s]);
    return { token, expiresAt: new Date(this.expiry(s)).toISOString() };
  }

  /** Friend id of a live session (touched at most once a minute), else null. */
  sessionFriend(token: string): string | null {
    const hash = sessionTokenHash(token);
    const list = this.sessions();
    const s = list.find((x) => x.hash === hash);
    if (!s) return null;
    const now = this.deps.now();
    if (!this.alive(s, now)) {
      this.saveSessions(list.filter((x) => x.id !== s.id));
      return null;
    }
    if (now - s.lastUsedAt >= TOUCH_MS) {
      this.saveSessions(list.map((x) => (x.id === s.id ? { ...x, lastUsedAt: now } : x)));
    }
    return s.friendId;
  }

  endSessions(friendId: string): number {
    const list = this.sessions();
    const keep = list.filter((s) => s.friendId !== friendId);
    if (keep.length !== list.length) this.saveSessions(keep);
    return list.length - keep.length;
  }

  // ---- friend side -------------------------------------------------------------------

  private friendAudit(f: StoredFriend, action: string, ip: string | null, via: ShareVia): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: `friend:${f.id}`,
      action,
      target: f.id,
      details: { name: f.name, ip, via },
    });
  }

  /**
   * User name + password -> session. Unknown user, no login and wrong password give the
   * same 401 and cost the same time; 5 wrong passwords lock for 15 minutes (423).
   */
  async login(
    usernameRaw: string,
    password: string,
    ip: string | null,
    via: ShareVia,
  ): Promise<AccountSession> {
    const parsed = accountUsernameSchema.safeParse(usernameRaw);
    const username = parsed.success ? parsed.data : null;
    const f =
      username === null
        ? undefined
        : this.deps.friends.allStored().find((x) => x.login?.username === username);
    if (!f?.login) {
      await verifyPassword(await dummyPasswordHash(), password);
      throw new ShareError(401, 'login_failed');
    }
    // Reserve one try synchronously (no await between read and write).
    const now = this.deps.now();
    let attempt = 0;
    const reserved = this.deps.friends.mutate(f.id, (cur) => {
      if (!cur.login) return cur;
      const lockOver = cur.login.lockedUntil !== null && cur.login.lockedUntil <= now;
      const failures = lockOver ? 0 : cur.login.failures;
      if (!lockOver && (cur.login.lockedUntil !== null || failures >= ACCOUNT_LOGIN_MAX_FAILURES)) {
        return cur;
      }
      attempt = failures + 1;
      return {
        ...cur,
        login: {
          ...cur.login,
          failures: attempt,
          // The last allowed try locks at once (lifted on success), so a crash in between
          // never leaves the account locked for good.
          lockedUntil:
            attempt >= ACCOUNT_LOGIN_MAX_FAILURES
              ? now + ACCOUNT_LOGIN_LOCK_MS
              : lockOver
                ? null
                : cur.login.lockedUntil,
        },
      };
    });
    if (!reserved?.login || attempt === 0) {
      const until = reserved?.login?.lockedUntil ?? now + ACCOUNT_LOGIN_LOCK_MS;
      throw new ShareError(423, 'locked', {
        retryAfter: Math.max(1, Math.ceil((until - now) / 1000)),
      });
    }
    const ok = await verifyPassword(reserved.login.passwordHash, password);
    if (!ok) {
      if (attempt >= ACCOUNT_LOGIN_MAX_FAILURES) {
        this.deps.friends.mutate(f.id, (cur) =>
          cur.login
            ? {
                ...cur,
                login: {
                  ...cur.login,
                  failures: ACCOUNT_LOGIN_MAX_FAILURES,
                  lockedUntil: this.deps.now() + ACCOUNT_LOGIN_LOCK_MS,
                },
              }
            : cur,
        );
        this.friendAudit(f, 'account.login_locked', ip, via);
        throw new ShareError(423, 'locked', { retryAfter: ACCOUNT_LOGIN_LOCK_MS / 1000 });
      }
      this.friendAudit(f, 'account.login_failed', ip, via);
      throw new ShareError(401, 'login_failed');
    }
    // Re-read: revoked, locked or changed while the password was checked.
    const fresh = this.deps.friends.stored(f.id);
    if (!fresh?.login || fresh.login.passwordHash !== reserved.login.passwordHash) {
      throw new ShareError(401, 'login_failed');
    }
    if (fresh.revokedAt !== null) throw new ShareError(410, 'revoked');
    if (fresh.expiresAt !== null && fresh.expiresAt <= this.deps.now()) {
      throw new ShareError(410, 'expired');
    }
    if (fresh.disabledAt !== null) throw new ShareError(403, 'disabled');
    this.deps.friends.mutate(f.id, (cur) =>
      cur.login
        ? {
            ...cur,
            login: { ...cur.login, failures: 0, lockedUntil: null, lastLoginAt: this.deps.now() },
          }
        : cur,
    );
    this.friendAudit(f, 'account.login', ip, via);
    return this.startSession(f.id);
  }

  /**
   * Role of a new account: the default role, unless that would take away a right the
   * friend already has on a game (then no role, rights stay as they are; the admin picks).
   */
  defaultRoleFor(perms: readonly SharePerm[]): string | null {
    const d = this.role(DEFAULT_ROLE_ID);
    if (!d) return null;
    return perms.every((p) => d.gamePerms.includes(p)) ? DEFAULT_ROLE_ID : null;
  }

  private grantPerms(f: StoredFriend): SharePerm[] {
    return f.grants.flatMap((key) => this.deps.shares.permsOf(key));
  }

  /** Is the user name free (taken by no other friend)? */
  private usernameFree(username: string, except: string): boolean {
    return !this.deps.friends
      .allStored()
      .some((x) => x.id !== except && x.login?.username === username);
  }

  /**
   * The personal link (already authenticated, PIN included) makes the login, or on a
   * reset link sets a new password. The link is invalid afterwards; a friend without a
   * role gets the default role. Returns a session.
   */
  async setup(
    f: StoredFriend,
    req: { username?: string | undefined; password: string },
    ip: string | null,
    via: ShareVia,
  ): Promise<AccountSession> {
    const password = accountPasswordSchema.safeParse(req.password);
    if (!password.success) throw new ShareError(400, 'invalid_input');
    const now = this.deps.now();
    const reset = f.login !== null;
    if (reset) {
      // A reset link: only while it is valid, and the name stays.
      if (req.username !== undefined) throw new ShareError(400, 'invalid_input');
      if (f.setupUntil === null || f.setupUntil <= now) {
        throw new ShareError(401, 'login_required');
      }
    } else if (req.username === undefined) {
      throw new ShareError(400, 'invalid_input');
    }
    const username = reset ? (f.login?.username ?? '') : accountUsernameSchema.parse(req.username);
    if (!this.usernameFree(username, f.id)) throw new ShareError(409, 'username_taken');
    const passwordHash = await hashPassword(password.data);
    const role = this.defaultRoleFor(this.grantPerms(f));
    const tokenHashBefore = f.tokenHash;
    let taken = false;
    let stale = false;
    const next = this.deps.friends.mutate(f.id, (cur) => {
      // The link was renewed or used while hashing: nothing changes.
      if (cur.tokenHash !== tokenHashBefore) {
        stale = true;
        return cur;
      }
      if (!this.usernameFree(username, cur.id)) {
        taken = true;
        return cur;
      }
      return {
        ...cur,
        // The link is used up: an unknown hash nobody has the token for.
        tokenHash: friendTokenHash(randomToken(32)),
        setupUntil: null,
        pinFailures: 0,
        lockedUntil: null,
        roleId: cur.roleId ?? (reset ? null : role),
        login: {
          username,
          passwordHash,
          failures: 0,
          lockedUntil: null,
          lastLoginAt: this.deps.now(),
          setAt: this.deps.now(),
        },
      };
    });
    if (stale || !next) throw new ShareError(404, 'not_found');
    if (taken) throw new ShareError(409, 'username_taken');
    this.endSessions(f.id);
    this.friendAudit(f, reset ? 'account.password_reset' : 'account.created', ip, via);
    return this.startSession(f.id);
  }

  /**
   * M44: a new person from an invitation: hashes the password and checks the user name;
   * the friend itself is made by the invitation (friends.create with `account`).
   */
  async prepareNew(
    username: string,
    password: string,
    perms: readonly SharePerm[],
    roleId: string | null = null,
  ): Promise<{ username: string; passwordHash: string; roleId: string | null }> {
    const name = accountUsernameSchema.parse(username);
    if (!accountPasswordSchema.safeParse(password).success) {
      throw new ShareError(400, 'invalid_input');
    }
    if (!this.usernameFree(name, '')) throw new ShareError(409, 'username_taken');
    return {
      username: name,
      passwordHash: await hashPassword(password),
      // The invitation's role decides (deleted since: guest, the safest); invitations from
      // before roles were part of them fall back to the old rule.
      roleId: roleId === null ? this.defaultRoleFor(perms) : this.role(roleId) ? roleId : 'guest',
    };
  }

  /** Session for a friend just made by an invitation. */
  sessionFor(friendId: string): AccountSession {
    return this.startSession(friendId);
  }

  logout(token: string): void {
    const hash = sessionTokenHash(token);
    const list = this.sessions();
    const keep = list.filter((s) => s.hash !== hash);
    if (keep.length !== list.length) this.saveSessions(keep);
  }

  /** Portal: the account at a glance. */
  portalAccount(f: StoredFriend): {
    username: string | null;
    roleId: string | null;
    role: string | null;
    servers: number;
  } {
    const r = this.role(f.roleId);
    return {
      username: f.login?.username ?? null,
      roleId: r?.id ?? null,
      role: r?.name ?? null,
      servers: this.ownServers(f),
    };
  }

  private audit(action: string, target: string, details: object): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action,
      target,
      details: details as Record<string, unknown>,
    });
  }
}

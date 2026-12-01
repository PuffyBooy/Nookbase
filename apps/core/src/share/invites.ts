import { z } from 'zod';
import {
  DOOR_GUEST_MAX_HOURS,
  DOOR_GUEST_WINDOW_MS,
  DEFAULT_ROLE_ID,
  INVITES_MAX,
  inviteKindSchema,
  inviteSchema,
  sharePermSchema,
  shareExpirySchema,
  shareTokenSchema,
  type DoorGuestState,
  type FriendPortal,
  type Invite,
  type InviteCreateRequest,
  type InviteInfo,
  type InviteLinkExpiry,
  type AccountSession,
  type SharePerm,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { randomToken, sha256Hex, timingSafeEqual } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import type { DoorService } from '../door/service.js';
import type { GameService } from '../games/service.js';
import { HttpError } from '../http/errors.js';
import type { ModuleService } from '../modules/service.js';
import type { FriendLink, PrintJobService } from '../printer/jobs.js';
import type { ProjectService } from '../projects/service.js';
import type { AccountService } from './accounts.js';
import type { FriendService, StoredFriend } from './friends.js';
import type { PortalExtras } from './portal.js';
import { ShareError, type ShareService } from './service.js';

/**
 * M39 Teil 2 "Einladungslink für alles" (api/invites.ts). Invitations live in the
 * settings table (key `share.invites`, JSON list, at most INVITES_MAX; no migration).
 * Every write is a synchronous read-modify-write (better-sqlite3) with no await
 * between the read and the write, so a claim ("first redeem", "first door press") is
 * atomic: two parallel requests can never both see an unclaimed invitation.
 */

const KEY = 'share.invites';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Ended invitations stay this long in the list (then pruned). */
const KEEP_MS = 30 * DAY;

const LINK_MS: Record<InviteLinkExpiry, number> = {
  '1h': HOUR,
  '1d': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
};
const ACCESS_MS: Record<z.infer<typeof shareExpirySchema>, number | null> = {
  '1d': DAY,
  '7d': 7 * DAY,
  '14d': 14 * DAY,
  '30d': 30 * DAY,
  never: null,
};

/** Own hash domains: an invitation never matches a friend, a share link or a door link. */
export const inviteTokenHash = (t: string): string => sha256Hex(`invite:${t}`);
export const doorGuestTokenHash = (t: string): string => sha256Hex(`door-guest:${t}`);

const storedSchema = z.object({
  id: z.string(),
  kind: inviteKindSchema,
  label: z.string(),
  target: z.string(),
  tokenHash: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  access: shareExpirySchema.nullable(),
  revokedAt: z.number().nullable(),
  gameId: z.string().nullable(),
  perms: z.array(sharePermSchema),
  projectId: z.string().nullable(),
  redeemedAt: z.number().nullable(),
  friendId: z.string().nullable(),
  grantKey: z.string().nullable(),
  accessUntil: z.number().nullable(),
  firstUsedAt: z.number().nullable(),
  opens: z.number().int().min(0),
  /**
   * Door links: the SwitchBot guest lock chosen when the link was made (`source:id`), or
   * null. Fixed per link: choosing a guest lock later never widens a link already out.
   */
  lockKey: z.string().max(100).nullable().optional().catch(null),
  /**
   * Role a new person gets. Null: door links and invitations from before roles were part
   * of them (then the old rule: default role if it covers the rights, else none).
   */
  roleId: z.string().nullable().catch(null),
});
type Stored = z.infer<typeof storedSchema>;

export interface InviteServiceDeps {
  db: Db;
  now: Clock;
  friends: FriendService;
  shares: ShareService;
  games: GameService;
  modules: Pick<ModuleService, 'enabled'>;
  printJobs?: PrintJobService | undefined;
  projects?: (() => ProjectService | null) | undefined;
  door?:
    Pick<DoorService, 'guestOpen' | 'canGuestOpen' | 'guestTarget' | 'guestLockKey'> | undefined;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));

/** Print-job owner id of a friend's own print access (FriendLink.id, 8-64 chars). */
export const ownPrintId = (friendId: string): string => `fp-${friendId}`;

export class InviteService implements PortalExtras {
  constructor(private readonly deps: InviteServiceDeps) {
    // Grants given by an invitation are taken away only by revoking the invitation.
    deps.friends.setInviteGrants((key) => this.all().some((x) => x.grantKey === key));
  }

  // ---- storage -----------------------------------------------------------------------

  private all(): Stored[] {
    const raw = readSetting(this.deps.db, KEY);
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((r) => {
      const p = storedSchema.safeParse(r);
      return p.success ? [p.data] : [];
    });
  }

  private save(list: Stored[]): void {
    writeSetting(this.deps.db, KEY, list, this.deps.now());
  }

  private change(id: string, fn: (cur: Stored) => Stored | null): Stored | null {
    const list = this.all();
    const i = list.findIndex((x) => x.id === id);
    const cur = list[i];
    if (i < 0 || cur === undefined) return null;
    const next = fn(cur);
    if (next === null) return null;
    list[i] = next;
    this.save(list);
    return next;
  }

  /**
   * Finds an invitation by token hash. Every stored hash is compared in constant time
   * and the loop never stops early, so the time does not depend on where (or whether)
   * the token matches.
   */
  private byHash(list: readonly Stored[], hash: string): Stored | null {
    let found: Stored | null = null;
    for (const x of list) {
      if (timingSafeEqual(x.tokenHash, hash) && found === null) found = x;
    }
    return found;
  }

  private audit(
    action: string,
    actor: string,
    target: string,
    details: Record<string, unknown>,
  ): void {
    writeAudit(this.deps.db, this.deps.now(), { actor, action, target, details });
  }

  // ---- state ---------------------------------------------------------------------------

  private accessActive(x: Stored, now: number): boolean {
    if (x.revokedAt !== null || x.redeemedAt === null || x.friendId === null) return false;
    if (x.kind === 'account') return false;
    if (x.kind === 'game') {
      const row = x.grantKey === null ? undefined : this.deps.shares.row(x.grantKey);
      return row !== undefined && this.deps.shares.linkState(row) === 'active';
    }
    return x.accessUntil === null || x.accessUntil > now;
  }

  private stateOf(x: Stored, now: number): Invite['state'] {
    if (x.revokedAt !== null) return 'revoked';
    if (x.kind === 'door') {
      if (x.firstUsedAt !== null) {
        const end = Math.min(x.firstUsedAt + DOOR_GUEST_WINDOW_MS, x.expiresAt);
        return now < end ? 'redeemed' : 'used';
      }
      return now < x.expiresAt ? 'open' : 'expired';
    }
    // A registration link is done once the account exists (the account is managed on
    // its own page, revoking the link does not delete it).
    if (x.kind === 'account' && x.redeemedAt !== null) return 'used';
    if (x.redeemedAt !== null) return this.accessActive(x, now) ? 'redeemed' : 'expired';
    return now < x.expiresAt ? 'open' : 'expired';
  }

  private ended(x: Stored, now: number): boolean {
    const st = this.stateOf(x, now);
    return st === 'revoked' || st === 'expired' || st === 'used';
  }

  private view(x: Stored): Invite {
    const now = this.deps.now();
    const friend = x.friendId === null ? null : this.deps.friends.stored(x.friendId);
    return inviteSchema.parse({
      id: x.id,
      kind: x.kind,
      label: x.label,
      target: x.target,
      roleId: x.roleId,
      perms: x.perms,
      state: this.stateOf(x, now),
      createdAt: iso(x.createdAt),
      expiresAt: iso(x.expiresAt),
      access: x.access,
      redeemedAt: isoOrNull(x.redeemedAt),
      friend: friend?.name ?? null,
      revokedAt: isoOrNull(x.revokedAt),
      opens: x.opens,
      windowUntil:
        x.kind === 'door' && x.firstUsedAt !== null
          ? iso(Math.min(x.firstUsedAt + DOOR_GUEST_WINDOW_MS, x.expiresAt))
          : null,
    });
  }

  // ---- admin -------------------------------------------------------------------------

  /** Open and active first, newest first. */
  list(): Invite[] {
    const rank: Record<Invite['state'], number> = {
      open: 0,
      redeemed: 1,
      used: 2,
      expired: 3,
      revoked: 4,
    };
    return this.all()
      .map((x) => this.view(x))
      .sort((a, b) => rank[a.state] - rank[b.state] || b.createdAt.localeCompare(a.createdAt));
  }

  /** Drops invitations that ended more than KEEP_MS ago (and whose right is gone). */
  private pruned(list: Stored[], now: number): Stored[] {
    return list.filter((x) => {
      if (!this.ended(x, now)) return true;
      const end = Math.max(x.revokedAt ?? 0, x.expiresAt, x.accessUntil ?? 0, x.redeemedAt ?? 0);
      return now - end < KEEP_MS;
    });
  }

  private conflict(text: string): HttpError {
    return new HttpError(409, 'conflict', undefined, text);
  }

  /** The role of a new person (400 when it does not exist). */
  private roleOf(req: InviteCreateRequest): { roleId: string | null; roleName: string } {
    if (req.kind === 'door') return { roleId: null, roleName: '' };
    const roleId = req.roleId ?? DEFAULT_ROLE_ID;
    const role = this.accounts?.role(roleId);
    if (!role) throw new HttpError(400, 'invalid_input', undefined, 'Diese Rolle gibt es nicht');
    return { roleId, roleName: role.name };
  }

  private targetOf(
    req: InviteCreateRequest,
    roleName: string,
  ): {
    target: string;
    gameId: string | null;
    perms: SharePerm[];
    projectId: string | null;
  } {
    switch (req.kind) {
      case 'account':
        return { target: roleName, gameId: null, perms: [], projectId: null };
      case 'game': {
        // Without an exception every right of the game: the role caps them.
        const perms =
          req.perms === undefined
            ? this.deps.shares.supportedPerms(req.gameId)
            : z.array(sharePermSchema).parse(req.perms);
        // Same checks as a friend grant (unknown game 404, impossible rights 400).
        this.deps.shares.checkPerms(req.gameId, perms);
        const name = this.deps.games.row(req.gameId)?.name ?? 'Gameserver';
        return { target: name, gameId: req.gameId, perms, projectId: null };
      }
      case 'print':
        if (!this.deps.printJobs || !this.deps.modules.enabled('printer')) {
          throw this.conflict('Das Modul 3D-Drucker ist aus');
        }
        return { target: '3D-Drucker', gameId: null, perms: [], projectId: null };
      case 'project': {
        const svc = this.deps.modules.enabled('projects') ? this.deps.projects?.() : null;
        if (!svc) throw this.conflict('Das Modul Projekte ist aus');
        const p = svc.list().find((x) => x.id === req.projectId);
        if (!p) throw new HttpError(404, 'not_found');
        return { target: p.name, gameId: null, perms: [], projectId: p.id };
      }
      case 'door': {
        // The owner's explicit exception: only with module door and an opener (HA opener
        // or the SwitchBot guest lock) set.
        if (!this.deps.door || !this.deps.modules.enabled('door')) {
          throw new HttpError(404, 'module_disabled');
        }
        if (!this.deps.door.canGuestOpen()) {
          throw this.conflict('Kein Türöffner eingestellt');
        }
        return { target: this.deps.door.guestTarget(), gameId: null, perms: [], projectId: null };
      }
    }
  }

  /** Creates an invitation. The plain token is returned once and never stored. */
  create(req: InviteCreateRequest): { invite: Invite; token: string } {
    const { roleId, roleName } = this.roleOf(req);
    const { target, gameId, perms, projectId } = this.targetOf(req, roleName);
    const now = this.deps.now();
    const list = this.pruned(this.all(), now);
    if (list.length >= INVITES_MAX) throw this.conflict('Zu viele Einladungslinks');
    const token = randomToken(32);
    const door = req.kind === 'door';
    const hours = door ? Math.min(Math.max(1, Math.trunc(req.hours)), DOOR_GUEST_MAX_HOURS) : 0;
    const x: Stored = {
      id: randomToken(12),
      kind: req.kind,
      label: req.label,
      target,
      tokenHash: door ? doorGuestTokenHash(token) : inviteTokenHash(token),
      createdAt: now,
      expiresAt: door ? now + hours * HOUR : now + LINK_MS[req.expires],
      access: door ? null : req.kind === 'account' ? 'never' : req.access,
      revokedAt: null,
      gameId,
      perms,
      projectId,
      redeemedAt: null,
      friendId: null,
      grantKey: null,
      accessUntil: null,
      firstUsedAt: null,
      opens: 0,
      lockKey: door ? (this.deps.door?.guestLockKey() ?? null) : null,
      roleId,
    };
    this.save([...list, x]);
    this.audit(door ? 'door.guest_link_created' : 'invite.created', 'admin', x.id, {
      kind: x.kind,
      label: x.label,
      target,
      ...(door ? { hours } : { expires: req.expires, access: x.access, perms, roleId }),
    });
    return { invite: this.view(x), token };
  }

  /** Revokes at once; a redeemed right is taken away in the same step. Idempotent. */
  revoke(id: string): Invite | null {
    const next = this.change(id, (cur) => ({
      ...cur,
      revokedAt: cur.revokedAt ?? this.deps.now(),
    }));
    if (!next) return null;
    if (next.kind === 'game' && next.grantKey !== null) this.deps.shares.revoke(next.grantKey);
    if (next.kind === 'print' && next.friendId !== null) this.withdrawPrints(next.friendId);
    this.audit(next.kind === 'door' ? 'door.guest_link_revoked' : 'invite.revoked', 'admin', id, {
      kind: next.kind,
      label: next.label,
    });
    return this.view(next);
  }

  /** M44: own print access from the account's role (accounts.ts). */
  private accountPrint: (f: StoredFriend) => boolean = () => false;
  private accounts: Pick<AccountService, 'prepareNew' | 'sessionFor' | 'role'> | null = null;

  setAccounts(
    a: Pick<AccountService, 'prepareNew' | 'sessionFor' | 'role'>,
    print: (f: StoredFriend) => boolean,
  ): void {
    this.accounts = a;
    this.accountPrint = print;
  }

  /** M44: the role's print right may have ended (accounts.ts). */
  printCleared(friendId: string): void {
    this.withdrawPrints(friendId);
  }

  /** Without any print access left, the friend's waiting jobs are withdrawn. */
  private withdrawPrints(friendId: string): void {
    const jobs = this.deps.printJobs;
    const f = this.deps.friends.stored(friendId);
    if (!jobs || !f || this.mine(f, 'print').length > 0 || this.accountPrint(f)) return;
    const link = { id: ownPrintId(f.id), person: f.name };
    void jobs.withdrawPending(link).catch(() => undefined);
  }

  // ---- invitation page ---------------------------------------------------------------

  /** A redeemable invitation for `token` (404 unknown, 410 revoked/expired/used). */
  private openInvite(token: string | undefined): Stored {
    if (token === undefined || !shareTokenSchema.safeParse(token).success) {
      throw new ShareError(404, 'not_found');
    }
    const x = this.byHash(this.all(), inviteTokenHash(token));
    if (!x || x.kind === 'door') throw new ShareError(404, 'not_found');
    if (x.revokedAt !== null) throw new ShareError(410, 'revoked');
    if (x.redeemedAt !== null || this.deps.now() >= x.expiresAt) {
      throw new ShareError(410, 'expired');
    }
    return x;
  }

  /** Answer of GET invite: what the invitation gives (no ids, no admin data). */
  info(token: string | undefined): InviteInfo {
    const x = this.openInvite(token);
    if (x.kind === 'door' || x.access === null) throw new ShareError(404, 'not_found');
    const role = x.roleId === null ? null : (this.accounts?.role(x.roleId) ?? null);
    // What a new person really gets: the role caps the game's rights (a deleted role:
    // the new account becomes a guest, so nothing).
    let perms = x.perms;
    if (x.roleId !== null) perms = role ? perms.filter((p) => role.gamePerms.includes(p)) : [];
    return {
      kind: x.kind,
      label: x.label,
      target: x.target,
      perms,
      expiresAt: iso(x.expiresAt),
      access: x.access,
      roleId: role ? x.roleId : null,
      role: role?.name ?? null,
    };
  }

  /**
   * Claims the invitation synchronously (no await between read and write), so of two
   * parallel redeems exactly one wins; the other gets 410.
   */
  private claim(token: string | undefined): Stored {
    const x = this.openInvite(token);
    const now = this.deps.now();
    const claimed = this.change(x.id, (cur) =>
      cur.redeemedAt === null && cur.revokedAt === null && now < cur.expiresAt
        ? { ...cur, redeemedAt: now }
        : null,
    );
    if (!claimed) throw new ShareError(410, 'expired');
    return claimed;
  }

  private unclaim(id: string): void {
    this.change(id, (cur) =>
      cur.friendId === null ? { ...cur, redeemedAt: null, grantKey: null } : null,
    );
  }

  /** Gives the right of a claimed invitation to the friend. */
  private async attach(x: Stored, f: StoredFriend): Promise<void> {
    const now = this.deps.now();
    const access = x.access ?? 'never';
    let grantKey: string | null = null;
    if (x.kind === 'game') {
      if (x.gameId === null) throw new ShareError(503, 'unavailable');
      // A friend whose role is not the invitation's (an existing account, or one from
      // before roles): the invitation's role caps this grant as well, so redeeming never
      // gives more than the invitation's role (the friend's own role caps at runtime).
      let perms = x.perms;
      if (x.roleId !== null && f.roleId !== x.roleId) {
        const cap = this.accounts?.role(x.roleId)?.gamePerms ?? [];
        perms = perms.filter((p) => cap.includes(p));
        if (perms.length === 0) throw new ShareError(403, 'forbidden');
      }
      grantKey = await this.deps.friends.addInviteGrant(f.id, x.gameId, perms, access);
    }
    const ttl = ACCESS_MS[access];
    const next = this.change(x.id, (cur) => ({
      ...cur,
      friendId: f.id,
      grantKey,
      accessUntil: x.kind === 'game' || ttl === null ? null : now + ttl,
    }));
    // Revoked while the grant was being created (await above): the right goes at once.
    if (!next || next.revokedAt !== null) {
      if (grantKey !== null) this.deps.shares.revoke(grantKey);
      throw new ShareError(410, 'revoked');
    }
  }

  private redeemFailed(err: unknown): never {
    if (err instanceof ShareError) throw err;
    if (err instanceof HttpError && err.status === 409) throw new ShareError(409, 'busy');
    throw new ShareError(503, 'unavailable');
  }

  /**
   * A new person redeems: M44 a lasting account (user name, password, default role) with
   * the invitation's right; the right itself ends as the invitation says. Returns a
   * session of the new account.
   */
  async accept(
    token: string | undefined,
    req: { name: string; username: string; password: string },
    ip: string | null,
  ): Promise<AccountSession> {
    const accounts = this.accounts;
    if (!accounts) throw new ShareError(503, 'unavailable');
    const x = this.claim(token);
    let session: AccountSession;
    try {
      const account = await accounts.prepareNew(
        req.username,
        req.password,
        x.kind === 'game' ? x.perms : [],
        x.roleId,
      );
      const made = await this.deps.friends.create({
        name: req.name,
        expires: 'never',
        autoWhitelist: false,
        grants: [],
        account,
      });
      const f = this.deps.friends.stored(made.friend.id);
      if (!f) throw new ShareError(503, 'unavailable');
      try {
        await this.attach(x, f);
      } catch (err) {
        // The new account goes again (its user name is free for the next try).
        this.deps.friends.revoke(f.id);
        this.deps.friends.remove(f.id);
        throw err;
      }
      this.audit('invite.redeemed', `friend:${f.id}`, x.id, {
        kind: x.kind,
        target: x.target,
        newFriend: true,
        ip,
      });
      session = accounts.sessionFor(f.id);
    } catch (err) {
      this.unclaim(x.id);
      this.redeemFailed(err);
    }
    return session;
  }

  /** An existing friend redeems on the portal: the right is added to the friend. */
  async redeemFor(f: StoredFriend, token: string, ip: string | null): Promise<StoredFriend> {
    // A registration link is for new people only (an account already exists here).
    if (this.openInvite(token).kind === 'account') throw new ShareError(400, 'invalid_input');
    const x = this.claim(token);
    try {
      await this.attach(x, f);
    } catch (err) {
      this.unclaim(x.id);
      this.redeemFailed(err);
    }
    this.audit('invite.redeemed', `friend:${f.id}`, x.id, {
      kind: x.kind,
      target: x.target,
      newFriend: false,
      ip,
    });
    // The friend with the new grant (the caller's copy is from before the redeem).
    return this.deps.friends.stored(f.id) ?? f;
  }

  // ---- portal extras (M38) -----------------------------------------------------------

  private mine(f: StoredFriend, kind: Stored['kind']): Stored[] {
    const now = this.deps.now();
    return this.all().filter(
      (x) => x.kind === kind && x.friendId === f.id && this.accessActive(x, now),
    );
  }

  ownPrint(f: StoredFriend): FriendLink | null {
    if (!this.deps.printJobs || !this.deps.modules.enabled('printer')) return null;
    return this.mine(f, 'print').length > 0 || this.accountPrint(f)
      ? { id: ownPrintId(f.id), person: f.name }
      : null;
  }

  projects(f: StoredFriend): FriendPortal['projects'] {
    const svc = this.deps.modules.enabled('projects') ? this.deps.projects?.() : null;
    if (!svc) return [];
    const all = svc.list();
    const seen = new Set<string>();
    return this.mine(f, 'project').flatMap((x) => {
      const p = x.projectId === null ? undefined : all.find((q) => q.id === x.projectId);
      if (!p || seen.has(p.id)) return [];
      seen.add(p.id);
      const st = PROJECT_STATUS[p.status];
      const url = p.domain?.public === true ? publicProjectUrl(p.domain.url) : null;
      return [
        {
          name: p.name,
          status: st.status,
          statusText: st.text,
          url,
          expiresAt: isoOrNull(x.accessUntil),
        },
      ];
    });
  }

  invitations(f: StoredFriend): FriendPortal['invitations'] {
    const now = this.deps.now();
    return this.all()
      .filter(
        (x) =>
          x.friendId === f.id && x.redeemedAt !== null && x.kind !== 'door' && x.kind !== 'account',
      )
      .sort((a, b) => (b.redeemedAt ?? 0) - (a.redeemedAt ?? 0))
      .slice(0, 50)
      .map((x) => {
        let until = x.accessUntil;
        if (x.kind === 'game' && x.grantKey !== null) {
          const row = this.deps.shares.row(x.grantKey);
          until = row?.expiresAt ?? null;
        }
        return {
          kind: x.kind === 'game' ? 'game' : x.kind === 'print' ? 'print' : 'project',
          target: x.target,
          redeemedAt: iso(x.redeemedAt ?? x.createdAt),
          expiresAt: isoOrNull(until),
          active: this.accessActive(x, now),
        };
      });
  }

  // ---- guest door link ---------------------------------------------------------------

  /** A live guest door link (404 unknown or module off, 410 revoked/expired/used). */
  private doorLink(token: string | undefined): Stored {
    if (!this.deps.door || !this.deps.modules.enabled('door')) {
      // Same answer as an unknown token: the page never says whether there is a door.
      throw new ShareError(404, 'not_found');
    }
    if (token === undefined || !shareTokenSchema.safeParse(token).success) {
      throw new ShareError(404, 'not_found');
    }
    const x = this.byHash(this.all(), doorGuestTokenHash(token));
    if (!x || x.kind !== 'door') throw new ShareError(404, 'not_found');
    const st = this.stateOf(x, this.deps.now());
    if (st === 'revoked') throw new ShareError(410, 'revoked');
    if (st === 'expired' || st === 'used') throw new ShareError(410, 'expired');
    return x;
  }

  private guestView(x: Stored, openedAt: number | null): DoorGuestState {
    return {
      state: x.firstUsedAt === null ? 'ready' : 'window',
      expiresAt: iso(x.expiresAt),
      windowUntil:
        x.firstUsedAt === null
          ? null
          : iso(Math.min(x.firstUsedAt + DOOR_GUEST_WINDOW_MS, x.expiresAt)),
      openedAt: isoOrNull(openedAt),
    };
  }

  /** Key for rate limits per token (a hash, never the token itself). */
  tokenKey(token: string): string {
    return doorGuestTokenHash(token);
  }

  doorState(token: string | undefined): DoorGuestState {
    return this.guestView(this.doorLink(token), null);
  }

  /**
   * Guest press. The first press claims the link synchronously (the 5 minute window
   * starts now, also if Home Assistant then refuses), so parallel first presses start the
   * window once; the door path itself allows one open per 10 s.
   */
  async doorOpen(token: string | undefined, ip: string | null): Promise<DoorGuestState> {
    const x = this.doorLink(token);
    const door = this.deps.door;
    if (!door) throw new ShareError(404, 'not_found');
    const now = this.deps.now();
    const claimed = this.change(x.id, (cur) =>
      cur.revokedAt === null && cur.firstUsedAt === null ? { ...cur, firstUsedAt: now } : cur,
    );
    if (!claimed) throw new ShareError(404, 'not_found');
    // Re-check after the claim (revoked or window over in between).
    const st = this.stateOf(claimed, this.deps.now());
    if (st === 'revoked') throw new ShareError(410, 'revoked');
    if (st !== 'redeemed') throw new ShareError(410, 'expired');
    let at = 0;
    let gone = false;
    try {
      // Checked again right before the press (after the camera snapshot): a revoke, the
      // module switched off, or the end of the window or link in between means no open.
      const stillValid = (): boolean => {
        const cur = this.all().find((y) => y.id === x.id);
        return (
          cur !== undefined &&
          this.deps.modules.enabled('door') &&
          this.stateOf(cur, this.deps.now()) === 'redeemed'
        );
      };
      const opened = await door.guestOpen(
        { id: x.id, name: x.label },
        stillValid,
        x.lockKey ?? null,
      );
      if (opened === null) gone = true;
      else at = opened.at;
    } catch (err) {
      if (err instanceof HttpError && err.status === 429) {
        throw new ShareError(429, 'rate_limited', { retryAfter: err.retryAfter ?? 10 });
      }
      throw new ShareError(503, 'unavailable');
    }
    if (gone) {
      const cur = this.all().find((y) => y.id === x.id);
      throw new ShareError(
        410,
        cur !== undefined && cur.revokedAt !== null ? 'revoked' : 'expired',
      );
    }
    const next = this.change(x.id, (cur) => ({ ...cur, opens: cur.opens + 1 })) ?? claimed;
    this.audit('door.guest_open', `guest:${x.id}`, x.id, { label: x.label, ip });
    return this.guestView(next, at);
  }
}

const PROJECT_STATUS: Record<
  'new' | 'deploying' | 'running' | 'stopped' | 'failed' | 'removing',
  { status: FriendPortal['projects'][number]['status']; text: string }
> = {
  new: { status: 'warn', text: 'Wird bereitgestellt' },
  deploying: { status: 'warn', text: 'Wird bereitgestellt' },
  running: { status: 'up', text: 'Läuft' },
  stopped: { status: 'off', text: 'Gestoppt' },
  failed: { status: 'down', text: 'Fehler' },
  removing: { status: 'off', text: 'Wird entfernt' },
};

/** Host names that never point to the public internet. */
const PRIVATE_SUFFIXES = ['.ts.net', '.local', '.lan', '.home.arpa', '.internal', '.localhost'];

/** True for loopback, RFC1918, CGNAT (tailnet), link-local and unspecified IPv4. */
function privateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Only a plain public https URL; never a tailnet, LAN or local name or address. */
export function publicProjectUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (host === 'localhost' || !host.includes('.') || host.includes(':')) return null;
    if (host.startsWith('[') || privateIpv4(host)) return null;
    if (PRIVATE_SUFFIXES.some((x) => host.endsWith(x))) return null;
    return u.href;
  } catch {
    return null;
  }
}

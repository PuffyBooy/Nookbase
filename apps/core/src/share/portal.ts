import { friendPortalSchema, type FriendPortal, type SharePrintJob } from '@hz/shared';
import type { FriendLink, PrintJobService } from '../printer/jobs.js';
import type { FriendService, StoredFriend } from './friends.js';
import { strictOut, type ShareVia } from './service.js';

/**
 * Extra sections of the portal that come from invitations (M39 Teil 2): the friend's
 * own print access, shared projects and redeemed invitations. Without them the portal
 * shows games and the print jobs of game grants only.
 */
export interface PortalExtras {
  /** Print-job owner of the friend's own print access, or null. */
  ownPrint(f: StoredFriend): FriendLink | null;
  projects(f: StoredFriend): FriendPortal['projects'];
  invitations(f: StoredFriend): FriendPortal['invitations'];
}

export interface FriendPortalDeps {
  friends: FriendService;
  printJobs?: PrintJobService | undefined;
  /** Set later (M39 Teil 2 is wired after the features). */
  extras?: () => PortalExtras | null;
  /** M26c: create quota at a glance (null: no right to create servers). */
  quota?: (f: StoredFriend) => FriendPortal['quota'];
  /** M44: the account (user name, role). */
  account?: (f: StoredFriend) => FriendPortal['account'];
}

const JOBS_MAX = 50;

/**
 * M38 Freunde-Portal (api/friend-portal.ts): everything of one friend in one answer.
 * Only the friend's own grants and accesses go in; the answer is checked against the
 * strict schema (no extra field, no server id, no address of the tailnet).
 */
export class FriendPortalService {
  constructor(private readonly deps: FriendPortalDeps) {}

  portal(f: StoredFriend, ip: string | null, via: ShareVia): FriendPortal {
    const overview = this.deps.friends.overview(f, ip, via);
    const extras = this.deps.extras?.() ?? null;
    return strictOut(friendPortalSchema, {
      person: overview.person,
      account: this.deps.account?.(f) ?? {
        username: f.login?.username ?? null,
        roleId: null,
        role: null,
        servers: 0,
      },
      expiresAt: overview.expiresAt,
      minecraftName: overview.minecraftName,
      games: overview.games,
      quota: this.deps.quota?.(f) ?? null,
      print: this.print(f, overview.games, extras, via),
      projects: extras?.projects(f) ?? [],
      invitations: extras?.invitations(f) ?? [],
    });
  }

  /**
   * Print jobs of all the friend's print owners (game grants with `print`, own access).
   * The quota shown is the one of the own access, else of the first game grant: each
   * owner has its own weekly quota on the printer that takes friends' jobs.
   */
  private print(
    f: StoredFriend,
    games: FriendPortal['games'],
    extras: PortalExtras | null,
    via: ShareVia,
  ): FriendPortal['print'] {
    const jobs = this.deps.printJobs;
    if (!jobs) return null;
    const own = extras?.ownPrint(f) ?? null;
    const owners: FriendLink[] = [
      ...(own ? [own] : []),
      ...games.filter((g) => g.perms.includes('print')).map((g) => ({ id: g.key, person: f.name })),
    ];
    const first = owners[0];
    if (first === undefined) return null;
    const statuses = owners.map((o) => jobs.friendStatus(o));
    const head = statuses[0];
    if (!head) return null;
    const all: SharePrintJob[] = statuses
      .flatMap((s) => s.jobs)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, JOBS_MAX);
    return {
      available: head.available,
      perWeek: head.perWeek,
      usedThisWeek: head.usedThisWeek,
      canUpload: own !== null && via === 'tailnet' && head.available,
      own: own !== null,
      jobs: all,
    };
  }
}

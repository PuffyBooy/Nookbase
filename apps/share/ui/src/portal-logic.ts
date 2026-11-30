import type { FriendPortal, SharePerm } from '@hz/shared';
import {
  formatWhen,
  isFriendOverview,
  isSharePrintStatus,
  isSleeping,
  type GameStatus,
} from './logic.js';

/**
 * M38 Freunde-Portal: pure logic of the friend's page (no DOM). The core checks every
 * right again on every request; this only decides what to show.
 */

export type { FriendPortal };
export type PortalGame = FriendPortal['games'][number];

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isIso = (x: unknown): boolean => isStr(x) && !Number.isNaN(Date.parse(x));
const isIsoOrNull = (x: unknown): boolean => x === null || isIso(x);

const PROJECT_STATUS = new Set(['up', 'warn', 'down', 'off']);
const INVITE_KINDS = new Set(['game', 'print', 'project']);

/** Answer of GET /s/api/friend/portal. */
export function isFriendPortal(x: unknown): x is FriendPortal {
  if (!isObj(x)) return false;
  const base = {
    person: x.person,
    expiresAt: x.expiresAt,
    minecraftName: x.minecraftName,
    games: x.games,
  };
  if (!isFriendOverview(base)) return false;
  if (x.print !== null) {
    const p = x.print;
    if (!isObj(p) || typeof p.canUpload !== 'boolean' || typeof p.own !== 'boolean') return false;
    if (!isSharePrintStatus(p)) return false;
  }
  if (!Array.isArray(x.projects) || !Array.isArray(x.invitations)) return false;
  const projectsOk = x.projects.every(
    (p) =>
      isObj(p) &&
      isStr(p.name) &&
      isStr(p.status) &&
      PROJECT_STATUS.has(p.status) &&
      isStr(p.statusText) &&
      (p.url === null || (isStr(p.url) && safeProjectUrl(p.url) !== null)) &&
      isIsoOrNull(p.expiresAt),
  );
  const invitesOk = x.invitations.every(
    (i) =>
      isObj(i) &&
      isStr(i.kind) &&
      INVITE_KINDS.has(i.kind) &&
      isStr(i.target) &&
      isIso(i.redeemedAt) &&
      isIsoOrNull(i.expiresAt) &&
      typeof i.active === 'boolean',
  );
  return projectsOk && invitesOk;
}

/** Only plain https links are shown as a link; anything else is text or nothing. */
export function safeProjectUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.href;
  } catch {
    return null;
  }
}

const RIGHT_TEXT: Partial<Record<SharePerm, string>> = {
  power: 'Starten und Stoppen',
  restart: 'Neu starten',
  console_read: 'Konsole lesen',
  console_write: 'Konsole',
  whitelist: 'Whitelist',
  whitelist_request: 'Whitelist-Anfrage',
  world_download: 'Welt herunterladen',
  print: '3D-Druck',
  wish: 'Wünsche',
};

/** "Starten und Stoppen · Konsole · Wünsche" (console_write hides console_read). */
export function rightsText(perms: readonly SharePerm[]): string {
  const set = new Set(perms);
  if (set.has('console_write')) set.delete('console_read');
  const parts = [...set].flatMap((p) => RIGHT_TEXT[p] ?? []);
  return parts.length ? parts.join(' · ') : 'Nur ansehen';
}

/** The portal offers "Starten" right on the tile when the friend may and the game is off. */
export function canStart(g: PortalGame): boolean {
  return g.perms.includes('power') && (g.game.status === 'off' || isSleeping(g.game));
}

/** The game page has more for this game (console, wishes, whitelist, world, print). */
export function hasMore(g: PortalGame): boolean {
  return g.perms.some((p) => p !== 'power');
}

export const PROJECT_DOT: Record<FriendPortal['projects'][number]['status'], GameStatus> = {
  up: 'ok',
  warn: 'warn',
  down: 'crit',
  off: 'off',
};

export const INVITE_KIND_TEXT: Record<FriendPortal['invitations'][number]['kind'], string> = {
  game: 'Gameserver',
  print: '3D-Drucker',
  project: 'Projekt',
};

/** "Diese Woche 1 von 3 Aufträgen." */
export function quotaText(p: NonNullable<FriendPortal['print']>): string {
  if (!p.available) return 'Der 3D-Drucker nimmt gerade keine Aufträge an.';
  return `Diese Woche ${p.usedThisWeek} von ${p.perWeek} Aufträgen.`;
}

/** "bis 05.12., 18:00" / "ohne Ende" / "abgelaufen". */
export function untilText(
  expiresAt: string | null,
  active: boolean,
  now: Date = new Date(),
): string {
  if (!active) return 'beendet';
  if (expiresAt === null) return 'ohne Ende';
  return `bis ${formatWhen(new Date(expiresAt), now)}`;
}

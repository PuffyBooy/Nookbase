import type { FriendPortal, InviteInfo, SharePerm } from '@hz/shared';
import {
  errorLine,
  formatWhen,
  isFriendOverview,
  isSharePrintStatus,
  isSleeping,
  type Failure,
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

// ---- M39 Teil 2: invitation page -------------------------------------------------------

export type { InviteInfo };

const INVITE_PATH = /^\/s\/e\/([A-Za-z0-9_-]{43})\/?$/;
const INVITE_IN_TEXT = /(?:^|\/s\/e\/)([A-Za-z0-9_-]{43})\/?$/;

/** `/s/e/<43 chars base64url>`. */
export function inviteTokenFromPath(pathname: string): string | null {
  return INVITE_PATH.exec(pathname)?.[1] ?? null;
}

/** A pasted invitation: the whole link or only the token. Never a friend or door link. */
export function inviteTokenFromText(text: string): string | null {
  const t = text.trim();
  if (/\/s\/(?:d\/)?[A-Za-z0-9_-]{43}\/?$/.test(t) && !/\/s\/e\//.test(t)) return null;
  return INVITE_IN_TEXT.exec(t)?.[1] ?? null;
}

const PERMS = new Set(Object.keys(RIGHT_TEXT));
const ACCESS = new Set(['1d', '7d', '14d', '30d', 'never']);

export function isInviteInfo(x: unknown): x is InviteInfo {
  if (!isObj(x) || !isStr(x.kind) || !INVITE_KINDS.has(x.kind)) return false;
  if (!isStr(x.label) || !isStr(x.target) || !isIso(x.expiresAt)) return false;
  if (!isStr(x.access) || !ACCESS.has(x.access)) return false;
  return Array.isArray(x.perms) && x.perms.every((p) => isStr(p) && PERMS.has(p));
}

export function isInviteAccepted(x: unknown): x is { token: string } {
  return isObj(x) && isStr(x.token) && /^[A-Za-z0-9_-]{43}$/.test(x.token);
}

const ACCESS_TEXT: Record<InviteInfo['access'], string> = {
  '1d': '1 Tag',
  '7d': '7 Tage',
  '14d': '14 Tage',
  '30d': '30 Tage',
  never: 'ohne Ende',
};

/** "Gameserver survival: Starten und Stoppen · Wünsche" */
export function inviteWhat(i: InviteInfo): string {
  if (i.kind === 'game') return `Gameserver ${i.target}: ${rightsText(i.perms)}`;
  if (i.kind === 'print') return 'Druckaufträge an den 3D-Drucker (der Admin gibt jeden frei).';
  return `Projekt ${i.target}: Status ansehen.`;
}

export function inviteTerms(i: InviteInfo, now: Date = new Date()): string {
  const dur = i.access === 'never' ? 'ohne Ende' : `für ${ACCESS_TEXT[i.access]}`;
  return `Einlösbar einmal, bis ${formatWhen(new Date(i.expiresAt), now)}. Das Recht gilt ${dur}.`;
}

/** Same rule as the core (sharePersonSchema). */
export function personError(name: string): string | null {
  if (!name) return 'Name eingeben.';
  if (name.length > 40 || !/^[\p{L}\p{N} ._'-]+$/u.test(name)) {
    return "Höchstens 40 Zeichen: Buchstaben, Ziffern, Leerzeichen und . _ ' -";
  }
  return null;
}

export interface InviteMessage {
  final: boolean;
  title: string;
  text: string;
}

export function inviteFailure(f: Failure): InviteMessage {
  switch (f.error) {
    case 'not_found':
      return {
        final: true,
        title: 'Einladung ungültig.',
        text: 'Prüf, ob der Link vollständig ist.',
      };
    case 'expired':
    case 'revoked':
      return {
        final: true,
        title: 'Diese Einladung gilt nicht mehr.',
        text: 'Sie wurde schon eingelöst, ist abgelaufen oder wurde widerrufen.',
      };
    case 'busy':
      return {
        final: false,
        title: 'Das ging gerade nicht.',
        text: 'Vielleicht gibt es schon zu viele Freunde. Frag den Admin.',
      };
    case 'invalid_input':
      return { final: false, title: 'Eingabe ungültig.', text: 'Bitte prüfen.' };
    case 'rate_limited':
      return { final: false, title: 'Bitte kurz warten.', text: errorLine(f) };
    default:
      return { final: false, title: 'Das ging gerade nicht.', text: errorLine(f) };
  }
}

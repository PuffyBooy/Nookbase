import type { FriendCreateInfo, FriendPortal, InviteInfo, SharePerm } from '@hz/shared';
import {
  errorLine,
  formatWhen,
  isFriendOverview,
  isSharePrintStatus,
  isSleeping,
  type Failure,
  type GameStatus,
} from './logic.js';
import { lazyRecord, tr } from './i18n.js';
import { friendOwnDict, portalDict } from './texts.js';

const tp = tr(portalDict);
const tf = tr(friendOwnDict);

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
/** The invitation page also knows the registration link. */
const INFO_KINDS = new Set([...INVITE_KINDS, 'account']);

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
  // M26c: own flag per game and the create quota at a glance.
  if (!(x.games as unknown[]).every((g) => isObj(g) && typeof g.own === 'boolean')) return false;
  if (x.quota !== null) {
    const q = x.quota;
    if (!isObj(q)) return false;
    const nums = [q.maxServers, q.usedServers, q.maxRamGb, q.usedRamGb];
    if (!nums.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return false;
  }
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

const RIGHT_TEXT: Partial<Record<SharePerm, string>> = lazyRecord(() => ({
  power: tp('power'),
  restart: tp('restart'),
  console_read: tp('consoleRead'),
  console_write: tp('console'),
  whitelist: tp('whitelist'),
  whitelist_request: tp('whitelistRequest'),
  world_download: tp('world'),
  print: tp('print'),
  wish: tp('wish'),
}));

/** "Starten und Stoppen · Konsole · Wünsche" (console_write hides console_read). */
export function rightsText(perms: readonly SharePerm[]): string {
  const set = new Set(perms);
  if (set.has('console_write')) set.delete('console_read');
  const parts = [...set].flatMap((p) => RIGHT_TEXT[p] ?? []);
  return parts.length ? parts.join(' · ') : tp('viewOnly');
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

export const INVITE_KIND_TEXT: Record<FriendPortal['invitations'][number]['kind'], string> =
  lazyRecord(() => ({
    game: tp('kindGame'),
    print: tp('kindPrint'),
    project: tp('kindProject'),
  }));

/** "Diese Woche 1 von 3 Aufträgen." */
export function quotaText(p: NonNullable<FriendPortal['print']>): string {
  if (!p.available) return tp('printOff');
  return tp('quota', { used: p.usedThisWeek, max: p.perWeek });
}

/** "bis 05.12., 18:00" / "ohne Ende" / "abgelaufen". */
export function untilText(
  expiresAt: string | null,
  active: boolean,
  now: Date = new Date(),
): string {
  if (!active) return tp('ended');
  if (expiresAt === null) return tp('noEnd');
  return tp('until', { when: formatWhen(new Date(expiresAt), now) });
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
  if (!isObj(x) || !isStr(x.kind) || !INFO_KINDS.has(x.kind)) return false;
  if (!isStr(x.label) || !isStr(x.target) || !isIso(x.expiresAt)) return false;
  if (x.role !== null && !isStr(x.role)) return false;
  if (x.roleId !== null && !isStr(x.roleId)) return false;
  if (!isStr(x.access) || !ACCESS.has(x.access)) return false;
  return Array.isArray(x.perms) && x.perms.every((p) => isStr(p) && PERMS.has(p));
}

export function isInviteAccepted(x: unknown): x is { token: string } {
  return isObj(x) && isStr(x.token) && /^[A-Za-z0-9_-]{43}$/.test(x.token);
}

const ACCESS_TEXT: Record<InviteInfo['access'], string> = lazyRecord(() => ({
  '1d': tp('day1'),
  '7d': tp('days7'),
  '14d': tp('days14'),
  '30d': tp('days30'),
  never: tp('noEnd'),
}));

/** "Gameserver survival: Starten und Stoppen · Wünsche" */
export function inviteWhat(i: InviteInfo): string {
  if (i.kind === 'account') return tp('whatAccount');
  if (i.kind === 'game') return tp('whatGame', { target: i.target, rights: rightsText(i.perms) });
  if (i.kind === 'print') return tp('whatPrint');
  return tp('whatProject', { target: i.target });
}

/** "Deine Rolle: Freund. …" (null: invitations without a role). */
export function inviteRole(i: InviteInfo): string | null {
  if (i.role === null) return null;
  // Built-in roles in the page's language, own roles as the admin named them.
  const builtin: Record<string, string> = {
    guest: tp('roleGuest'),
    friend: tp('roleFriend'),
    trusted: tp('roleTrusted'),
  };
  const role = (i.roleId === null ? undefined : builtin[i.roleId]) ?? i.role;
  return tp('roleLine', { role });
}

export function inviteTerms(i: InviteInfo, now: Date = new Date()): string {
  if (i.kind === 'account') {
    return tp('termsAccount', { when: formatWhen(new Date(i.expiresAt), now) });
  }
  const dur = i.access === 'never' ? tp('noEnd') : tp('forDur', { dur: ACCESS_TEXT[i.access] });
  return tp('terms', { when: formatWhen(new Date(i.expiresAt), now), dur });
}

/** Same rule as the core (sharePersonSchema). */
export function personError(name: string): string | null {
  if (!name) return tp('nameEnter');
  if (name.length > 40 || !/^[\p{L}\p{N} ._'-]+$/u.test(name)) {
    return tp('nameRule');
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
        title: tp('invalidTitle'),
        text: tp('invalidText'),
      };
    case 'expired':
    case 'revoked':
      return {
        final: true,
        title: tp('goneTitle'),
        text: tp('goneText'),
      };
    case 'busy':
      return {
        final: false,
        title: tp('failTitle'),
        text: tp('busyText'),
      };
    case 'invalid_input':
      return { final: false, title: tp('inputTitle'), text: tp('inputText') };
    case 'rate_limited':
      return { final: false, title: tp('waitTitle'), text: errorLine(f) };
    default:
      return { final: false, title: tp('failTitle'), text: errorLine(f) };
  }
}

// ---- M26b: friends create own game servers --------------------------------------------

export type { FriendCreateInfo };
export type FriendCreateState = FriendCreateInfo['requests'][number]['state'];

const CREATE_STATES = new Set(['pending', 'approved', 'rejected', 'failed']);
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);

/** Answer of GET/POST /s/api/friend/create. */
export function isFriendCreateInfo(x: unknown): x is FriendCreateInfo {
  if (!isObj(x) || !isObj(x.quota)) return false;
  const q = x.quota;
  if (![q.maxServers, q.maxRamGb, q.usedServers, q.usedRamGb].every(isInt)) return false;
  if (q.approval !== 'confirm' && q.approval !== 'auto') return false;
  if (!Array.isArray(x.templates) || !Array.isArray(x.requests)) return false;
  const templatesOk = x.templates.every(
    (t) => isObj(t) && isStr(t.id) && isStr(t.name) && isInt(t.ramGb),
  );
  const requestsOk = x.requests.every(
    (r) =>
      isObj(r) &&
      isStr(r.id) &&
      isStr(r.templateName) &&
      isStr(r.name) &&
      isInt(r.memoryGb) &&
      isStr(r.state) &&
      CREATE_STATES.has(r.state) &&
      isIso(r.createdAt) &&
      (r.reason === null || isStr(r.reason)),
  );
  return templatesOk && requestsOk;
}

/** "1 von 1 Server, 2 von 4 GB" */
export function createQuotaText(q: FriendCreateInfo['quota']): string {
  return tf('quotaLine', {
    usedServers: q.usedServers,
    maxServers: q.maxServers,
    usedRam: q.usedRamGb,
    maxRam: q.maxRamGb,
  });
}

/** GB still free for a new server (0 when no server slot is left). */
export function freeRamGb(q: FriendCreateInfo['quota']): number {
  if (q.usedServers >= q.maxServers) return 0;
  return Math.max(0, q.maxRamGb - q.usedRamGb);
}

/** Language at load time; the page uses quotaFull(). Kept for tests. */
export const QUOTA_FULL = tf('quotaFull');

export function quotaFull(): string {
  return tf('quotaFull');
}

/** What the friend can still pick; null when nothing is possible. */
export function createBlocked(info: FriendCreateInfo): string | null {
  if (info.templates.length === 0) return tf('noTemplates');
  return freeRamGb(info.quota) < 1 ? quotaFull() : null;
}

/** Suggested RAM for a template: its recommendation, at most what is free, at least 1. */
export function suggestRamGb(info: FriendCreateInfo, templateId: string): number {
  const t = info.templates.find((x) => x.id === templateId);
  return Math.max(1, Math.min(t?.ramGb ?? 1, freeRamGb(info.quota)));
}

export const CREATE_STATE_TEXT: Record<FriendCreateState, { status: GameStatus; text: string }> =
  lazyRecord(() => ({
    pending: { status: 'warn', text: tf('statePending') },
    approved: { status: 'ok', text: tf('stateApproved') },
    rejected: { status: 'off', text: tf('stateRejected') },
    failed: { status: 'crit', text: tf('stateFailed') },
  }));

/** Same rule as the core (gameNameSchema): a-z, 0-9 and -, 2 to 32, not starting or ending with -. */
export function gameNameError(name: string): string | null {
  if (!name) return tf('nameEnter');
  if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])$/.test(name)) {
    return tf('nameRule');
  }
  return null;
}

export interface CreateFormInput {
  templateId: string;
  name: string;
  memoryGb: string;
}

export type CreateFormErrors = Partial<Record<'templateId' | 'name' | 'memoryGb', string>>;

export function validateCreateForm(
  info: FriendCreateInfo,
  input: CreateFormInput,
): {
  errors: CreateFormErrors;
  body: { templateId: string; name: string; memoryGb: number } | null;
} {
  const errors: CreateFormErrors = {};
  if (!info.templates.some((t) => t.id === input.templateId)) errors.templateId = tf('pickGame');
  const name = input.name.trim().toLowerCase();
  const nameErr = gameNameError(name);
  if (nameErr) errors.name = nameErr;
  const free = freeRamGb(info.quota);
  const raw = input.memoryGb.trim();
  const ram = Number(raw);
  if (!/^\d+$/.test(raw) || ram < 1) errors.memoryGb = tf('wholeNumber');
  else if (ram > free) errors.memoryGb = tf('ramFree', { n: free });
  if (Object.keys(errors).length) return { errors, body: null };
  return { errors, body: { templateId: input.templateId, name, memoryGb: ram } };
}

/** Errors of POST friend/create: the core says busy (no slot) or insufficient_ram (quota). */
export function createErrorLine(f: Failure): string {
  if (f.error === 'busy') return quotaFull();
  if (f.error === 'insufficient_ram') return tf('ramQuota');
  if (f.error === 'invalid_input') return tf('createInvalid');
  return errorLine(f);
}

// ---- M26c: own servers, invite players, quota at a glance ------------------------------

/** "Noch 1 von 2 Servern frei, 2 von 4 GB RAM frei." */
export function portalQuotaText(q: NonNullable<FriendPortal['quota']>): string {
  const free = Math.max(0, q.maxServers - q.usedServers);
  const ram = Math.max(0, q.maxRamGb - q.usedRamGb);
  const servers =
    free === 0
      ? tf('noServerFree')
      : tf(q.maxServers === 1 ? 'serversFreeOne' : 'serversFree', { free, max: q.maxServers });
  return tf('portalQuota', { servers, ram, maxRam: q.maxRamGb });
}

/** "Komm auf meinen Minecraft-Server: spiele.example.at:25565" */
export function inviteShareText(g: PortalGame): string | null {
  if (!g.game.address) return null;
  return tf('shareText', { game: g.game.game, address: g.game.address });
}

/** Own Minecraft server with whitelist: the friend adds players directly. */
export function canAddPlayers(g: PortalGame): boolean {
  return g.own && g.game.whitelist && g.perms.includes('whitelist');
}

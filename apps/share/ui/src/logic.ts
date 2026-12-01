import type {
  FriendOverview,
  FriendPortal,
  SharePerm,
  SharePrintStatus,
  ShareStatus,
} from '@hz/shared';
import { lazyRecord, shareLang, shareLocale, tr } from './i18n.js';
import { logicDict } from './texts.js';

const t = tr(logicDict);

/**
 * Pure logic of the share page (no DOM): token from the path, answers of the share API
 * mapped to screens and texts (texts.ts), and which controls the link's rights allow.
 * The core checks every right again on every request; this only decides what to show.
 */

export type { FriendOverview, SharePrintStatus, ShareStatus };
export type GameStatus = ShareStatus['game']['status'];
export type ConsoleLine = { id: string; text: string; kind: 'out' | 'cmd' | 'err'; ts: string };

export type ShareErrorCode =
  | 'not_found'
  | 'revoked'
  | 'expired'
  | 'pin_required'
  | 'pin_wrong'
  | 'locked'
  | 'forbidden'
  | 'rate_limited'
  | 'invalid_input'
  | 'busy'
  | 'unavailable'
  /** M10: the game does not fit into free RAM minus the reserve (no numbers for links). */
  | 'insufficient_ram'
  /** M44 accounts. */
  | 'login_required'
  | 'login_failed'
  | 'disabled'
  | 'username_taken'
  /** M45 own servers. */
  | 'limit_reached'
  | 'not_ready'
  | 'name_taken';

/** A failed request: share API error codes plus two client-side ones. */
export interface Failure {
  status: number;
  error: ShareErrorCode | 'network' | 'bad_response';
  retryAfter?: number | undefined;
  triesLeft?: number | undefined;
}

const TOKEN_PATH = /^\/s\/([A-Za-z0-9_-]{43})\/?$/;

/** `/s/<43 chars base64url>`; anything else is not a link and nothing is sent. */
export function tokenFromPath(pathname: string): string | null {
  return TOKEN_PATH.exec(pathname)?.[1] ?? null;
}

// ---- screens ---------------------------------------------------------------------

export type Screen =
  | { kind: 'loading' }
  | { kind: 'invalid' }
  | { kind: 'expired' }
  | { kind: 'revoked' }
  | { kind: 'pin'; wrong: boolean; triesLeft: number | null }
  | { kind: 'locked'; until: Date }
  | { kind: 'ready'; status: ShareStatus }
  /** M26/M38: a friend's link, the friend's portal (games, print jobs, shared things). */
  | { kind: 'friend'; portal: FriendPortal }
  /** M44: the account login (/s/login), with a line why it is shown again. */
  | { kind: 'login'; message: string | null }
  /** M44: the personal link of an account with a login: set a new password (reset). */
  | { kind: 'setup' }
  /** M44: the admin locked the account. */
  | { kind: 'disabled' };

const LOCK_SECONDS = 15 * 60;

/** Answers that replace the whole page. Others (busy, forbidden …) are an inline line. */
export function screenFor(f: Failure, now: Date = new Date()): Screen | null {
  switch (f.error) {
    case 'not_found':
      return { kind: 'invalid' };
    case 'revoked':
      return { kind: 'revoked' };
    case 'expired':
      return { kind: 'expired' };
    case 'pin_required':
      return { kind: 'pin', wrong: false, triesLeft: f.triesLeft ?? null };
    case 'pin_wrong':
      return { kind: 'pin', wrong: true, triesLeft: f.triesLeft ?? null };
    case 'locked':
      return {
        kind: 'locked',
        until: new Date(now.getTime() + (f.retryAfter ?? LOCK_SECONDS) * 1000),
      };
    case 'login_required':
      return { kind: 'setup' };
    case 'disabled':
      return { kind: 'disabled' };
    default:
      return null;
  }
}

/** Screens after which nothing is polled any more. */
export function isFinal(s: Screen): boolean {
  return (
    s.kind === 'invalid' || s.kind === 'expired' || s.kind === 'revoked' || s.kind === 'disabled'
  );
}

export interface Message {
  tone: 'crit' | 'warn' | 'info';
  title: string;
  text: string;
}

export function messageFor(s: Screen): Message | null {
  switch (s.kind) {
    case 'invalid':
      return {
        tone: 'crit',
        title: t('invalidTitle'),
        text: t('invalidText'),
      };
    case 'expired':
      return {
        tone: 'warn',
        title: t('expiredTitle'),
        text: t('expiredText'),
      };
    case 'revoked':
      return { tone: 'warn', title: t('revokedTitle'), text: t('revokedText') };
    case 'disabled':
      return { tone: 'warn', title: t('disabledTitle'), text: t('disabledText') };
    case 'locked':
      return {
        tone: 'warn',
        title: t('lockedTitle', { time: formatTime(s.until) }),
        text: t('lockedText'),
      };
    default:
      return null;
  }
}

/** "PIN falsch. Noch 3 Versuche." */
export function pinText(s: Extract<Screen, { kind: 'pin' }>): string | null {
  if (!s.wrong) return null;
  if (s.triesLeft === null) return t('pinWrong');
  return t(s.triesLeft === 1 ? 'pinWrongLeftOne' : 'pinWrongLeft', { n: s.triesLeft });
}

/** Inline line for failures that do not replace the page. */
export function errorLine(f: Failure): string {
  switch (f.error) {
    case 'forbidden':
      return t('forbidden');
    case 'busy':
      return t('busy');
    case 'insufficient_ram':
      return t('insufficientRam');
    case 'rate_limited':
      return t('rateLimited', { n: retryMinutes(f.retryAfter) });
    case 'invalid_input':
      return t('invalidInput');
    case 'unavailable':
      return t('unavailable');
    case 'network':
      return t('network');
    case 'login_failed':
      return t('loginFailed');
    case 'username_taken':
      return t('usernameTaken');
    case 'disabled':
      return t('disabledTitle');
    default:
      return t('unexpected');
  }
}

export function retryMinutes(seconds: number | undefined): number {
  return Math.max(1, Math.ceil((seconds ?? 60) / 60));
}

// ---- rights -> controls ------------------------------------------------------------

export type PowerAction = 'start' | 'stop' | 'restart';

export interface Controls {
  /** Start when stopped, otherwise Stop (like the GameServer tile); null without the right. */
  power: 'start' | 'stop' | null;
  restart: boolean;
  /** busy: setup, backup or another action is running. */
  disabled: boolean;
  console: boolean;
  command: boolean;
  /** M27: only fixed building blocks (right `console`), no free text. */
  blocks: boolean;
  whitelist: boolean;
  /** M12: ask the admin to be put on the whitelist (Minecraft, links without `whitelist`). */
  whitelistRequest: boolean;
  /** M12: download the world as tar.zst. */
  worldDownload: boolean;
  /** M30: send print jobs to the 3D printer (the admin approves each one). */
  print: boolean;
  /** M24: the wish list (suggest a mod, a setting or a new game, +1). */
  wish: boolean;
}

export function controlsFor(s: Pick<ShareStatus, 'perms' | 'game'>): Controls {
  const p = new Set<SharePerm>(s.perms);
  return {
    power: p.has('power') ? (s.game.status === 'off' ? 'start' : 'stop') : null,
    restart: p.has('restart'),
    disabled: s.game.status === 'busy',
    console: p.has('console_read') || p.has('console_write') || p.has('console'),
    command: p.has('console_write'),
    blocks: p.has('console') && !p.has('console_write'),
    whitelist: p.has('whitelist') && s.game.whitelist,
    whitelistRequest: p.has('whitelist_request') && !p.has('whitelist') && s.game.whitelist,
    worldDownload: p.has('world_download'),
    print: p.has('print'),
    wish: p.has('wish'),
  };
}

export const ACTION_TEXT: Record<PowerAction, { verb: string; done: string }> = lazyRecord(() => ({
  start: { verb: t('start'), done: t('started') },
  stop: { verb: t('stop'), done: t('stopped') },
  restart: { verb: t('restart'), done: t('restarted') },
}));

// ---- texts and numbers -----------------------------------------------------------

/** Same tags as StatusDot (packages/ui). */
export const STATUS_TAG: Record<GameStatus, string> = {
  ok: 'UP',
  warn: 'WARN',
  crit: 'DOWN',
  off: 'OFF',
  busy: 'BOOT',
};

export function formatTime(d: Date): string {
  return new Intl.DateTimeFormat(shareLocale(), {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(d);
}

/** "23:04" for today, "03.12. 23:04" for other days. */
export function formatWhen(d: Date, now: Date = new Date()): string {
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return formatTime(d);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return shareLang() === 'de'
    ? `${day}.${month}. ${formatTime(d)}`
    : `${day}/${month} ${formatTime(d)}`;
}

/** M12: asleep (sleep mode); a start, or connecting if wake-on-connect is on, wakes it. */
export function isSleeping(g: Pick<ShareStatus['game'], 'status' | 'sleeping'>): boolean {
  return g.status === 'off' && g.sleeping;
}

/** "Läuft · 2 von 20 Spielern online", "Schläft – Starten weckt den Server" */
export function statusLine(g: ShareStatus['game']): string {
  if (isSleeping(g)) return t('sleeping');
  if (!g.players || g.status === 'off') return g.statusText;
  const { online, max } = g.players;
  return t(max === 1 ? 'playersOne' : 'players', { status: g.statusText, online, max });
}

export function expiresText(expiresAt: string | null, now: Date = new Date()): string {
  return expiresAt
    ? t('validUntil', { when: formatWhen(new Date(expiresAt), now) })
    : t('noExpiry');
}

// ---- M12: world download and whitelist requests ------------------------------------------

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
const numFmt = (): Intl.NumberFormat =>
  new Intl.NumberFormat(shareLocale(), { maximumFractionDigits: 1, useGrouping: false });

/** "7,8 GB", "512 MB", "0 B" (binary steps, like the admin app). */
export function formatBytes(bytes: number): string {
  let v = Math.max(0, bytes);
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  const r = v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${numFmt().format(r)} ${UNITS[i] ?? 'B'}`;
}

/** "1,2 GB von 3,4 GB" or "1,2 GB" without a known total. */
export function progressText(loaded: number, total: number | null): string {
  return total
    ? t('progress', { loaded: formatBytes(loaded), total: formatBytes(total) })
    : formatBytes(loaded);
}

const SAFE_FILE = /^[A-Za-z0-9._-]{1,120}$/;

/**
 * File name from Content-Disposition (`attachment; filename="survival-welt.tar.zst"`),
 * only plain characters; otherwise "<game>-welt.tar.zst".
 */
export function downloadName(header: string | null, game: string): string {
  const m = header ? /filename="?([^";]+)"?/i.exec(header) : null;
  const name = m?.[1]?.trim() ?? '';
  if (SAFE_FILE.test(name) && !name.startsWith('.')) return name;
  const base = game.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) || 'welt';
  return `${base}-welt.tar.zst`;
}

export const REQUEST_STATE_TEXT: Record<
  ShareStatus['whitelistRequests'][number]['state'],
  { status: GameStatus; text: string }
> = lazyRecord(() => ({
  pending: { status: 'warn', text: t('reqPending') },
  approved: { status: 'ok', text: t('reqApproved') },
  rejected: { status: 'off', text: t('reqRejected') },
}));

/** Inline text for a failed world download. */
export function downloadErrorLine(f: Failure): string {
  if (f.error === 'rate_limited') {
    return t('worldRate', { n: retryMinutes(f.retryAfter) });
  }
  if (f.error === 'unavailable') {
    return t('worldUnavailable');
  }
  return errorLine(f);
}

const PLAYER = /^[A-Za-z0-9_]{3,16}$/;

/** Minecraft player name, same rule as sharePlayerNameSchema. */
export function playerError(name: string): string | null {
  const n = name.trim();
  if (!n) return t('playerEnter');
  return PLAYER.test(n) ? null : t('playerRule');
}

export function commandError(command: string): string | null {
  const c = command.trim();
  if (!c) return t('commandEnter');
  if (c.length > 200) return t('max200');
  return null;
}

export const MAX_LINES = 500;

/** Appends new console lines (deduplicated by id) and keeps the last MAX_LINES. */
export function mergeLines(
  old: readonly ConsoleLine[],
  incoming: readonly ConsoleLine[],
): ConsoleLine[] {
  const seen = new Set(old.map((l) => l.id));
  const out = [...old];
  for (const l of incoming) {
    if (seen.has(l.id)) continue;
    seen.add(l.id);
    out.push(l);
  }
  return out.length > MAX_LINES ? out.slice(out.length - MAX_LINES) : out;
}

// ---- response guards (the page has no zod; same-origin answers are still checked) -----

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const isStr = (x: unknown): x is string => typeof x === 'string';
const STATUSES = new Set<string>(['ok', 'warn', 'crit', 'off', 'busy']);
const PERMS = new Set<string>([
  'power',
  'restart',
  'console_read',
  'console_write',
  'whitelist',
  'whitelist_request',
  'world_download',
  'print',
  'wish',
]);
const REQUEST_STATES = new Set<string>(['pending', 'approved', 'rejected']);

export function isShareStatus(x: unknown): x is ShareStatus {
  if (!isObj(x) || !isStr(x.person) || !Array.isArray(x.perms) || !isObj(x.game)) return false;
  if (!x.perms.every((p) => isStr(p) && PERMS.has(p))) return false;
  if (x.expiresAt !== null && !isStr(x.expiresAt)) return false;
  const g = x.game;
  if (!isStr(g.name) || !isStr(g.game) || !isStr(g.statusText)) return false;
  if (!isStr(g.status) || !STATUSES.has(g.status)) return false;
  if (g.version !== null && !isStr(g.version)) return false;
  if (g.address !== null && !isStr(g.address)) return false;
  if (typeof g.whitelist !== 'boolean' || typeof g.sleeping !== 'boolean') return false;
  if (!Array.isArray(x.whitelistRequests)) return false;
  const reqOk = x.whitelistRequests.every(
    (r) =>
      isObj(r) &&
      isStr(r.player) &&
      isStr(r.createdAt) &&
      isStr(r.state) &&
      REQUEST_STATES.has(r.state),
  );
  if (!reqOk) return false;
  if (g.players !== null) {
    const p = g.players;
    if (!isObj(p) || typeof p.online !== 'number' || typeof p.max !== 'number') return false;
    if (!Array.isArray(p.names) || !p.names.every(isStr)) return false;
  }
  return true;
}

const FRIEND_WL = new Set<string>(['none', 'pending', 'approved', 'rejected']);

/** M26: answer of GET /s/api/friend (the games carry the same game part as the status). */
export function isFriendOverview(x: unknown): x is FriendOverview {
  if (!isObj(x) || !isStr(x.person) || !Array.isArray(x.games)) return false;
  if (x.expiresAt !== null && !isStr(x.expiresAt)) return false;
  if (x.minecraftName !== null && !isStr(x.minecraftName)) return false;
  return x.games.every(
    (g) =>
      isObj(g) &&
      isStr(g.key) &&
      isStr(g.whitelist) &&
      FRIEND_WL.has(g.whitelist) &&
      isShareStatus({
        person: x.person,
        perms: g.perms,
        expiresAt: null,
        game: g.game,
        whitelistRequests: [],
      }),
  );
}

/** M26: the friend can enter a Minecraft name for the whitelist on at least one game. */
export function wantsMinecraftName(o: Pick<FriendOverview, 'games'>): boolean {
  return o.games.some(
    (g) =>
      g.game.whitelist && (g.perms.includes('whitelist') || g.perms.includes('whitelist_request')),
  );
}

export const FRIEND_WL_TEXT: Record<FriendOverview['games'][number]['whitelist'], string> =
  lazyRecord(() => ({
    none: '',
    pending: t('wlPending'),
    approved: t('wlApproved'),
    rejected: t('wlRejected'),
  }));

export function isConsoleResponse(x: unknown): x is { lines: ConsoleLine[] } {
  if (!isObj(x) || !Array.isArray(x.lines)) return false;
  return x.lines.every(
    (l) =>
      isObj(l) &&
      isStr(l.id) &&
      isStr(l.text) &&
      isStr(l.ts) &&
      (l.kind === 'out' || l.kind === 'cmd' || l.kind === 'err'),
  );
}

export function isOutputResponse(x: unknown): x is { output: string } {
  return isObj(x) && isStr(x.output);
}

/** M27: one console building block of the link (GET /s/api/console/blocks). */
export interface ConsoleBlockView {
  id: string;
  label: string;
  description: string;
  usage: string;
}

export function isBlocksResponse(x: unknown): x is { blocks: ConsoleBlockView[] } {
  return (
    isObj(x) &&
    Array.isArray(x.blocks) &&
    x.blocks.every(
      (b) => isObj(b) && isStr(b.id) && isStr(b.label) && isStr(b.description) && isStr(b.usage),
    )
  );
}

/** M27: the client modpack friends need (GET /s/api/modpack). */
export interface SharePack {
  name: string;
  version: string;
  gameVersion: string;
  loader: string;
  link: string | null;
}

export function isModpackResponse(x: unknown): x is { pack: SharePack | null } {
  if (!isObj(x)) return false;
  const p = x.pack;
  if (p === null) return true;
  return (
    isObj(p) &&
    isStr(p.name) &&
    isStr(p.version) &&
    isStr(p.gameVersion) &&
    isStr(p.loader) &&
    (p.link === null || isStr(p.link))
  );
}

/** Only Modrinth project pages are shown as a link (no other hosts in the page). */
export function safePackLink(link: string | null): string | null {
  if (!link) return null;
  return /^https:\/\/modrinth\.com\/modpack\/[A-Za-z0-9_-]{1,64}$/.test(link) ? link : null;
}

const LOADER_TEXT: Record<string, string> = {
  fabric: 'Fabric',
  forge: 'Forge',
  neoforge: 'NeoForge',
  quilt: 'Quilt',
};
/** "Create Pack 1.2 · NeoForge · Minecraft 1.21.1". */
export function packText(p: SharePack): string {
  return `${p.name} ${p.version} · ${LOADER_TEXT[p.loader] ?? p.loader} · Minecraft ${p.gameVersion}`;
}

const CODES = new Set<string>([
  'not_found',
  'revoked',
  'expired',
  'pin_required',
  'pin_wrong',
  'locked',
  'forbidden',
  'rate_limited',
  'invalid_input',
  'busy',
  'unavailable',
  'insufficient_ram',
  'login_required',
  'login_failed',
  'disabled',
  'username_taken',
  'limit_reached',
  'not_ready',
  'name_taken',
]);

function fallbackCode(status: number): Failure['error'] {
  if (status === 404) return 'not_found';
  if (status === 401) return 'pin_required';
  if (status === 403) return 'forbidden';
  if (status === 409) return 'busy';
  if (status === 423) return 'locked';
  if (status === 429) return 'rate_limited';
  if (status === 400) return 'invalid_input';
  if (status === 503 || status === 502 || status === 504) return 'unavailable';
  return 'bad_response';
}

/** Error body `{ ok: false, error, retryAfter?, triesLeft? }`, or a guess from the status. */
export function failureOf(status: number, body: unknown, retryAfterHeader: string | null): Failure {
  const header = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const headerRetry = Number.isFinite(header) && header >= 0 ? Math.ceil(header) : undefined;
  if (isObj(body) && isStr(body.error) && CODES.has(body.error)) {
    return {
      status,
      error: body.error as ShareErrorCode,
      retryAfter: typeof body.retryAfter === 'number' ? body.retryAfter : headerRetry,
      triesLeft: typeof body.triesLeft === 'number' ? body.triesLeft : undefined,
    };
  }
  // 410 without a known body: gone either way; "widerrufen" is the safer word.
  if (status === 410) return { status, error: 'revoked' };
  return { status, error: fallbackCode(status), retryAfter: headerRetry };
}

// ---- M30: print jobs ---------------------------------------------------------------------

/** Same rule as the core (printerFileNameSchema, friends at most 100 characters). */
export function printFileError(file: { name: string; size: number }): string | null {
  if (!/^[A-Za-z0-9_()-][A-Za-z0-9 _.()-]*\.(?:3mf|gcode)$/i.test(file.name)) {
    return t('printName');
  }
  if (file.name.includes('..') || file.name.length > 104) return t('printNameBad');
  if (file.size < 1) return t('printEmpty');
  if (file.size > 200 * 1024 * 1024) return t('printBig');
  return null;
}

export const PRINT_STATE_TEXT: Record<
  SharePrintStatus['jobs'][number]['state'],
  { status: GameStatus; text: string }
> = lazyRecord(() => ({
  pending: { status: 'warn', text: t('jobPending') },
  sending: { status: 'busy', text: t('jobSending') },
  printing: { status: 'busy', text: t('jobPrinting') },
  finished: { status: 'ok', text: t('jobFinished') },
  failed: { status: 'crit', text: t('jobFailed') },
  rejected: { status: 'off', text: t('jobRejected') },
  withdrawn: { status: 'off', text: t('jobWithdrawn') },
}));

export function printErrorLine(f: Failure): string {
  if (f.error === 'busy') return t('printBusy');
  if (f.error === 'rate_limited') return t('printRate');
  if (f.error === 'unavailable') return t('printUnavailable');
  if (f.error === 'invalid_input') return t('printInvalid');
  return errorLine(f);
}

const PRINT_STATES = new Set<string>(Object.keys(PRINT_STATE_TEXT));
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x);

export function isSharePrintStatus(x: unknown): x is SharePrintStatus {
  if (!isObj(x) || typeof x.available !== 'boolean') return false;
  if (!isInt(x.perWeek) || !isInt(x.usedThisWeek) || !Array.isArray(x.jobs)) return false;
  return x.jobs.every(
    (j) =>
      isObj(j) &&
      isStr(j.id) &&
      /^[A-Za-z0-9_-]{16}$/.test(j.id) &&
      isStr(j.fileName) &&
      isInt(j.bytes) &&
      isStr(j.state) &&
      PRINT_STATES.has(j.state) &&
      isStr(j.createdAt) &&
      (j.progress === null || isInt(j.progress)) &&
      (j.remainingMin === null || isInt(j.remainingMin)),
  );
}

// ---- M24: wish list ------------------------------------------------------------------

export type WishTarget =
  | { kind: 'mod'; projectId: string; title: string }
  | { kind: 'setting'; key: string; value: string | number | boolean }
  | { kind: 'game'; templateId: string };

export interface ShareWish {
  id: string;
  target: WishTarget;
  label: string;
  note: string;
  votes: number;
  own: boolean;
  voted: boolean;
  state: 'open' | 'accepted' | 'rejected' | 'done';
  reply: string | null;
  createdAt: string;
}

export interface WishSettingOption {
  key: string;
  label: string;
  type: 'select' | 'boolean' | 'number' | 'text';
  options: { value: string; label: string }[];
  min: number | null;
  max: number | null;
}

export interface ShareWishes {
  wishes: ShareWish[];
  options: {
    settings: WishSettingOption[];
    templates: { id: string; name: string }[];
    mods: boolean;
  };
  openMax: number;
}

export interface ModHit {
  projectId: string;
  title: string;
  description: string;
}

/** Same limit as the core (packages/shared WISH_NOTE_MAX). */
export const WISH_NOTE_MAX = 280;

const WISH_STATES = new Set<string>(['open', 'accepted', 'rejected', 'done']);

function isWishTarget(x: unknown): x is WishTarget {
  if (!isObj(x)) return false;
  if (x.kind === 'mod') return isStr(x.projectId) && isStr(x.title);
  if (x.kind === 'setting') {
    const v = x.value;
    return isStr(x.key) && (isStr(v) || typeof v === 'number' || typeof v === 'boolean');
  }
  return x.kind === 'game' && isStr(x.templateId);
}

function isWish(x: unknown): x is ShareWish {
  return (
    isObj(x) &&
    isStr(x.id) &&
    isWishTarget(x.target) &&
    isStr(x.label) &&
    isStr(x.note) &&
    typeof x.votes === 'number' &&
    typeof x.own === 'boolean' &&
    typeof x.voted === 'boolean' &&
    isStr(x.state) &&
    WISH_STATES.has(x.state) &&
    (x.reply === null || isStr(x.reply)) &&
    isStr(x.createdAt)
  );
}

const SETTING_TYPES = new Set<string>(['select', 'boolean', 'number', 'text']);

function isSettingOption(x: unknown): x is WishSettingOption {
  return (
    isObj(x) &&
    isStr(x.key) &&
    isStr(x.label) &&
    isStr(x.type) &&
    SETTING_TYPES.has(x.type) &&
    Array.isArray(x.options) &&
    x.options.every((o) => isObj(o) && isStr(o.value) && isStr(o.label)) &&
    (x.min === null || typeof x.min === 'number') &&
    (x.max === null || typeof x.max === 'number')
  );
}

export function isShareWishes(x: unknown): x is ShareWishes {
  if (!isObj(x) || !Array.isArray(x.wishes) || !isObj(x.options)) return false;
  if (typeof x.openMax !== 'number' || !x.wishes.every(isWish)) return false;
  const o = x.options;
  return (
    Array.isArray(o.settings) &&
    o.settings.every(isSettingOption) &&
    Array.isArray(o.templates) &&
    o.templates.every((t) => isObj(t) && isStr(t.id) && isStr(t.name)) &&
    typeof o.mods === 'boolean'
  );
}

export function isModHits(x: unknown): x is { hits: ModHit[] } {
  return (
    isObj(x) &&
    Array.isArray(x.hits) &&
    x.hits.every((h) => isObj(h) && isStr(h.projectId) && isStr(h.title) && isStr(h.description))
  );
}

export const WISH_STATE_TEXT: Record<ShareWish['state'], { status: GameStatus; text: string }> =
  lazyRecord(() => ({
    open: { status: 'busy', text: t('wishOpen') },
    accepted: { status: 'ok', text: t('wishAccepted') },
    rejected: { status: 'off', text: t('wishRejected') },
    done: { status: 'ok', text: t('wishDone') },
  }));

/** Note check before sending: at most 280 characters, no control characters. */
export function wishNoteError(note: string): string | null {
  if (note.length > WISH_NOTE_MAX) return t('noteMax', { n: WISH_NOTE_MAX });
  // Control and format (bidi) characters are refused by the core too.
  if (/[\p{Cc}\p{Cf}]/u.test(note)) return t('noteText');
  return null;
}

/** Answers to POST /wishes that are not a page error. */
export function wishError(f: Failure): string | null {
  if (f.error === 'rate_limited') return t('wishRate');
  if (f.error === 'busy') return t('wishBusy');
  if (f.error === 'invalid_input') return t('wishInvalid');
  return null;
}

/** "1 Stimme", "3 Stimmen". */
export function votesText(n: number): string {
  return t(n === 1 ? 'voteOne' : 'votes', { n });
}

/** Setting value from the form: number and boolean typed, select as string. */
export function settingValue(
  opt: Pick<WishSettingOption, 'type'>,
  raw: string,
): string | number | boolean | null {
  if (opt.type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : null;
  if (opt.type === 'number') {
    const n = Number(raw);
    return raw.trim() !== '' && Number.isFinite(n) ? n : null;
  }
  return raw === '' ? null : raw;
}

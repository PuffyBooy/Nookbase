import {
  okResponseSchema,
  shareAuditResponseSchema,
  shareCreateResponseSchema,
  shareGatewaySettingsSchema,
  shareGatewayTokenResponseSchema,
  shareListResponseSchema,
  sharePersonSchema,
  sharePinSchema,
  shareResponseSchema,
  type SharePerm,
  type ShareLink,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatAgo, formatWhen } from './format.js';
import { tr } from '../i18n/dict.js';
import { shareLibDict } from '../pages/games/i18n.js';
import { lazyLabels, lazyOptions } from './lazyLabels.js';

const st = tr(shareLibDict);

/** Inferred from the shared schemas, so web needs no direct zod import. */
export type ShareAuditEntry = ReturnType<typeof shareAuditResponseSchema.parse>['entries'][number];
export type ShareGatewaySettings = ReturnType<typeof shareGatewaySettingsSchema.parse>;
export type ShareCreated = ReturnType<typeof shareCreateResponseSchema.parse>;
export type ShareExpiry = '1d' | '7d' | '14d' | '30d' | 'never';

// ---------------------------------------------------------------------------
// Query keys and REST calls (routes from packages/shared/src/api/share.ts)

export const sharesKey = (gameId: string) => ['shares', gameId] as const;
export const shareAuditKey = (gameId: string) => ['share-audit', gameId] as const;
export const shareGatewayKey = ['settings', 'share-gateway'] as const;

const enc = encodeURIComponent;

export async function fetchShares(gameId: string, signal?: AbortSignal): Promise<ShareLink[]> {
  const res = await api(`/api/games/${enc(gameId)}/shares`, {
    schema: shareListResponseSchema,
    signal,
  });
  return res.shares;
}

export interface ShareCreateInput {
  person: string;
  perms: SharePerm[];
  expires: ShareExpiry;
  pin?: string;
}

export function createShare(gameId: string, body: ShareCreateInput): Promise<ShareCreated> {
  return api(`/api/games/${enc(gameId)}/shares`, {
    method: 'POST',
    body,
    schema: shareCreateResponseSchema,
  });
}

export async function revokeShare(id: string): Promise<ShareLink> {
  const res = await api(`/api/shares/${enc(id)}/revoke`, {
    method: 'POST',
    schema: shareResponseSchema,
  });
  return res.share;
}

export async function removeShare(id: string): Promise<void> {
  await api(`/api/shares/${enc(id)}`, { method: 'DELETE', schema: okResponseSchema });
}

export async function fetchShareAudit(
  gameId: string,
  signal?: AbortSignal,
  limit = 50,
): Promise<ShareAuditEntry[]> {
  const res = await api(`/api/games/${enc(gameId)}/share-audit?limit=${limit}`, {
    schema: shareAuditResponseSchema,
    signal,
  });
  return res.entries;
}

export function fetchShareGateway(signal?: AbortSignal): Promise<ShareGatewaySettings> {
  return api('/api/settings/share-gateway', { schema: shareGatewaySettingsSchema, signal });
}

/** Step-up route: api() asks for the TOTP code and retries once. */
export function saveShareGateway(body: {
  enabled: boolean;
  publicUrl: string | null;
}): Promise<ShareGatewaySettings> {
  return api('/api/settings/share-gateway', {
    method: 'PUT',
    body,
    schema: shareGatewaySettingsSchema,
  });
}

/** Step-up route. The token is shown once; the old one stops working. */
export async function createGatewayToken(): Promise<string> {
  const res = await api('/api/settings/share-gateway/token', {
    method: 'POST',
    schema: shareGatewayTokenResponseSchema,
  });
  return res.token;
}

// ---------------------------------------------------------------------------
// Texts (SPEC 6.4, "Stimme und Text")

export const PERM_ORDER: readonly SharePerm[] = [
  'power',
  'restart',
  'console_read',
  'console_write',
  'whitelist',
  'whitelist_request',
  'world_download',
  'print',
  'wish',
  'console',
];

export const PERM_TEXT: Record<SharePerm, string> = lazyLabels(st, {
  power: 'permPower',
  restart: 'permRestart',
  console_read: 'permConsoleRead',
  console_write: 'permConsoleWrite',
  whitelist: 'permWhitelist',
  whitelist_request: 'permWhitelistRequest',
  world_download: 'permWorldDownload',
  print: 'permPrint',
  wish: 'permWish',
  console: 'permConsole',
});

const MINECRAFT_ONLY: readonly SharePerm[] = ['whitelist', 'whitelist_request', 'console'];

/** Whitelist editing and whitelist requests only exist for Minecraft Java. */
export function permsFor(templateId: string): SharePerm[] {
  return PERM_ORDER.filter((p) => !MINECRAFT_ONLY.includes(p) || templateId === 'minecraft-java');
}

/** Hint under a right in "Link erstellen". */
export const PERM_HINT: Partial<Record<SharePerm, string>> = lazyLabels(st, {
  console_write: 'hintConsoleWrite',
  whitelist_request: 'hintWhitelistRequest',
  world_download: 'hintWorldDownload',
  print: 'hintPrint',
  wish: 'hintWish',
  console: 'hintConsole',
});

/** "Starten/Stoppen · Konsole lesen", in the fixed order. */
export function permsText(perms: readonly SharePerm[]): string {
  const list = PERM_ORDER.filter((p) => perms.includes(p));
  return list.length ? list.map((p) => PERM_TEXT[p]).join(' · ') : st('noRights');
}

export const EXPIRY_OPTIONS: readonly { value: ShareExpiry; label: string }[] = lazyOptions(st, [
  ['1d', 'day1'],
  ['7d', 'days7'],
  ['14d', 'days14'],
  ['30d', 'days30'],
  ['never', 'never'],
]);

export interface ShareStateView {
  status: Status;
  /** Short tag next to the shape. */
  tag: string;
  /** "läuft ab 03.12. 23:04", "abgelaufen 24.11. 09:00" … */
  when: string;
  locked: boolean;
}

function lockedNow(s: Pick<ShareLink, 'lockedUntil'>, now: Date): boolean {
  return !!s.lockedUntil && new Date(s.lockedUntil).getTime() > now.getTime();
}

export function shareState(s: ShareLink, now: Date = new Date()): ShareStateView {
  if (s.state === 'revoked') {
    return {
      status: 'off',
      tag: st('tagRevoked'),
      when: s.revokedAt
        ? st('revokedAt', { when: formatWhen(new Date(s.revokedAt), now) })
        : st('revoked'),
      locked: false,
    };
  }
  if (s.state === 'expired') {
    return {
      status: 'off',
      tag: st('tagExpired'),
      when: s.expiresAt
        ? st('expiredAt', { when: formatWhen(new Date(s.expiresAt), now) })
        : st('expired'),
      locked: false,
    };
  }
  const when = s.expiresAt
    ? st('expiresAt', { when: formatWhen(new Date(s.expiresAt), now) })
    : st('neverExpires');
  if (lockedNow(s, now) && s.lockedUntil) {
    return {
      status: 'warn',
      tag: st('tagLocked'),
      when: st('pinLocked', { when, until: formatWhen(new Date(s.lockedUntil), now) }),
      locked: true,
    };
  }
  return { status: 'ok', tag: st('tagActive'), when, locked: false };
}

/** "mit PIN · zuletzt vor 4 Min" */
export function shareSub(s: ShareLink, now: Date = new Date()): string {
  const used = s.lastUsedAt
    ? st('lastUsed', { ago: formatAgo(new Date(s.lastUsedAt), now) })
    : st('neverUsed');
  return `${s.hasPin ? st('withPin') : st('withoutPin')} · ${used}`;
}

/** Active links first (newest first), then expired and revoked. */
export function sortShares(list: readonly ShareLink[]): ShareLink[] {
  const rank = { active: 0, expired: 1, revoked: 2 } as const;
  return [...list].sort(
    (a, b) => rank[a.state] - rank[b.state] || b.createdAt.localeCompare(a.createdAt),
  );
}

export const AUDIT_TEXT: Record<ShareAuditEntry['action'], string> = lazyLabels(st, {
  view: 'auView',
  start: 'auStart',
  stop: 'auStop',
  restart: 'auRestart',
  console_read: 'auConsoleRead',
  console_write: 'auConsoleWrite',
  whitelist_add: 'auWhitelistAdd',
  whitelist_remove: 'auWhitelistRemove',
  whitelist_request: 'auWhitelistRequest',
  world_download: 'auWorldDownload',
  print_request: 'auPrintRequest',
  print_withdraw: 'auPrintWithdraw',
  wish: 'auWish',
  wish_vote: 'auWishVote',
  console_command: 'auConsoleCommand',
  pin_failed: 'auPinFailed',
  pin_locked: 'auPinLocked',
  denied: 'auDenied',
});

/** Failed or refused attempts get the warn shape in the audit list. */
export function auditIsWarning(action: ShareAuditEntry['action']): boolean {
  return action === 'pin_failed' || action === 'pin_locked' || action === 'denied';
}

/** "23:04 · über Gateway · 203.0.113.7" */
export function auditSub(e: ShareAuditEntry, now: Date = new Date()): string {
  const via = e.via === 'gateway' ? st('viaGateway') : st('inTailnet');
  return [formatWhen(new Date(e.ts), now), via, e.ip].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------------------
// Create form

export interface ShareDraft {
  person: string;
  perms: SharePerm[];
  expires: ShareExpiry;
  pin: string;
}

export const emptyDraft = (): ShareDraft => ({
  person: '',
  perms: ['power'],
  expires: '7d',
  pin: '',
});

/** Konsole schreiben includes reading; switching reading off also switches writing off. */
export function togglePerm(perms: readonly SharePerm[], p: SharePerm, on: boolean): SharePerm[] {
  const next = new Set(perms);
  if (on) {
    next.add(p);
    if (p === 'console_write') next.add('console_read');
    // Editing the whitelist makes a request pointless, and the other way round.
    if (p === 'whitelist') next.delete('whitelist_request');
    if (p === 'whitelist_request') next.delete('whitelist');
  } else {
    next.delete(p);
    if (p === 'console_read') next.delete('console_write');
  }
  return PERM_ORDER.filter((x) => next.has(x));
}

export type ShareDraftErrors = Partial<Record<'person' | 'perms' | 'pin', string>>;

export function validateDraft(
  d: ShareDraft,
  allowed: readonly SharePerm[],
): { errors: ShareDraftErrors; body: ShareCreateInput | null } {
  const errors: ShareDraftErrors = {};
  const person = sharePersonSchema.safeParse(d.person);
  if (!person.success) {
    errors.person = d.person.trim() ? st('nameRule') : st('personEnter');
  }
  const perms = d.perms.filter((p) => allowed.includes(p));
  if (perms.length === 0) errors.perms = st('pickPerm');
  const pin = d.pin.trim();
  if (pin && !sharePinSchema.safeParse(pin).success) errors.pin = st('pinRule');
  if (Object.keys(errors).length || !person.success) return { errors, body: null };
  return {
    errors,
    body: { person: person.data, perms, expires: d.expires, ...(pin ? { pin } : {}) },
  };
}

// ---------------------------------------------------------------------------
// Share-Gateway settings

/** Public URL of the gateway: https only, no path, query or credentials; needed when on. */
export function publicUrlError(value: string, enabled: boolean): string | null {
  const v = value.trim();
  if (!v) return enabled ? st('urlNeeded') : null;
  if (v.length > 200) return st('max200');
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return st('urlFull');
  }
  if (u.protocol !== 'https:') return st('httpsOnly');
  if (u.username || u.password) return st('noCredentials');
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    return st('noPath');
  }
  return null;
}

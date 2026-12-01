import {
  adminFriendCreateRequestListSchema,
  adminFriendCreateRequestResponseSchema,
  discordUserIdSchema,
  FRIEND_CREATE_RAM_GB_MAX,
  FRIEND_CREATE_SERVERS_MAX,
  friendCreateResponseSchema,
  friendListResponseSchema,
  friendResponseSchema,
  okResponseSchema,
  shareAllowResponseSchema,
  shareSetupAclSchema,
  shareSetupViewSchema,
  sharePersonSchema,
  sharePinSchema,
  type AdminFriendCreateRequest,
  type Friend,
  type FriendCreateQuota,
  type ShareAllowRequest,
  type ShareAllowResponse,
  type SharePerm,
  type ShareSetupView,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatAgo, formatWhen } from './format.js';
import { PERM_ORDER, permsFor, type ShareExpiry } from './shares.js';
import { tr } from '../i18n/dict.js';
import { gameFriendCreateDict, shareLibDict } from '../pages/games/i18n.js';
import { lazyLabels } from './lazyLabels.js';

const st = tr(shareLibDict);
const fcx = tr(gameFriendCreateDict);

/** M26 Freunde (packages/shared/src/api/friends.ts) and the share gateway assistant. */

export type FriendCreated = ReturnType<typeof friendCreateResponseSchema.parse>;
export type ShareSetupAcl = ReturnType<typeof shareSetupAclSchema.parse>;
export type { AdminFriendCreateRequest, Friend, FriendCreateQuota, ShareSetupView };

export const friendsKey = ['friends'] as const;
export const shareSetupKey = ['share-setup'] as const;
export const friendCreateRequestsKey = ['friends', 'create-requests'] as const;
export const FRIENDS_HREF = '/games/friends';

const enc = encodeURIComponent;

export async function fetchFriends(signal?: AbortSignal): Promise<Friend[]> {
  const res = await api('/api/friends', { schema: friendListResponseSchema, signal });
  return res.friends;
}

export interface FriendGrantInput {
  gameId: string;
  perms: SharePerm[];
}

export interface FriendCreateInput {
  name: string;
  discordId?: string;
  expires: ShareExpiry;
  pin?: string;
  autoWhitelist: boolean;
  grants: FriendGrantInput[];
  /** M26b: may create own game servers within this quota (needs a PIN). */
  create?: FriendCreateQuota;
}

export interface FriendUpdateInput {
  autoWhitelist: boolean;
  grants: FriendGrantInput[];
  /** null takes the right away, a quota sets it. */
  create: FriendCreateQuota | null;
}

/** Step-up route. The link is shown once. */
export function createFriend(body: FriendCreateInput): Promise<FriendCreated> {
  return api('/api/friends', { method: 'POST', body, schema: friendCreateResponseSchema });
}

/** Step-up route. Replaces the grants; removed games are revoked at once. */
export async function updateFriend(id: string, body: FriendUpdateInput): Promise<Friend> {
  const res = await api(`/api/friends/${enc(id)}`, {
    method: 'PUT',
    body,
    schema: friendResponseSchema,
  });
  return res.friend;
}

/** Step-up route. Revokes every game of the friend at once. */
export async function revokeFriend(id: string): Promise<Friend> {
  const res = await api(`/api/friends/${enc(id)}/revoke`, {
    method: 'POST',
    schema: friendResponseSchema,
  });
  return res.friend;
}

/** Step-up route. The old link stops working at once. */
export function renewFriendLink(id: string): Promise<FriendCreated> {
  return api(`/api/friends/${enc(id)}/link`, {
    method: 'POST',
    schema: friendCreateResponseSchema,
  });
}

export async function removeFriend(id: string): Promise<void> {
  await api(`/api/friends/${enc(id)}`, { method: 'DELETE', schema: okResponseSchema });
}

// ---- M26b: friends create own game servers -------------------------------------------

/** Pending requests first, then newest first. */
export async function fetchCreateRequests(
  signal?: AbortSignal,
): Promise<AdminFriendCreateRequest[]> {
  const res = await api('/api/friends/create-requests', {
    schema: adminFriendCreateRequestListSchema,
    signal,
  });
  return sortCreateRequests(res.requests);
}

/** Step-up route. The core creates the game server on the first allowed server that fits. */
export async function decideCreateRequest(
  id: string,
  decision: 'approve' | 'reject',
): Promise<AdminFriendCreateRequest> {
  const res = await api(`/api/friends/create-requests/${enc(id)}/${decision}`, {
    method: 'POST',
    body: {},
    schema: adminFriendCreateRequestResponseSchema,
  });
  return res.request;
}

/**
 * Game servers the friend created (approved requests). The core keeps these grants
 * whatever the edit sends, so the dialog shows them locked.
 */
export function ownGameIds(
  requests: readonly AdminFriendCreateRequest[],
  friendId: string,
): Set<string> {
  return new Set(
    requests.flatMap((r) =>
      r.friendId === friendId && r.state === 'approved' && r.gameId ? [r.gameId] : [],
    ),
  );
}

export function sortCreateRequests(list: AdminFriendCreateRequest[]): AdminFriendCreateRequest[] {
  return [...list].sort((a, b) => {
    const pa = a.state === 'pending' ? 0 : 1;
    const pb = b.state === 'pending' ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return b.createdAt.localeCompare(a.createdAt);
  });
}

export const CREATE_STATE: Record<
  AdminFriendCreateRequest['state'],
  { status: Status; tag: string; text: string }
> = {
  pending: {
    status: 'warn',
    get tag() {
      return fcx('tagPending');
    },
    get text() {
      return fcx('textPending');
    },
  },
  approved: {
    status: 'ok',
    get tag() {
      return fcx('tagApproved');
    },
    get text() {
      return fcx('textApproved');
    },
  },
  rejected: {
    status: 'off',
    get tag() {
      return fcx('tagRejected');
    },
    get text() {
      return fcx('textRejected');
    },
  },
  failed: {
    status: 'crit',
    get tag() {
      return fcx('tagFailed');
    },
    get text() {
      return fcx('textFailed');
    },
  },
};

/** "Lena · Minecraft Java · 4 GB · auf heimserver · vor 4 Min" */
export function createRequestSub(r: AdminFriendCreateRequest, now: Date = new Date()): string {
  return [
    r.friendName,
    r.templateName,
    `${r.memoryGb} GB`,
    r.serverName ? fcx('onServer', { name: r.serverName }) : null,
    formatAgo(new Date(r.createdAt), now),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Darf erstellen: 1 Server, 4 GB" (with "mit Freigabe" when the admin confirms). */
export function friendQuotaText(q: FriendCreateQuota): string {
  const servers = q.maxServers === 1 ? fcx('oneServer') : fcx('nServers', { n: q.maxServers });
  const approval = q.approval === 'confirm' ? fcx('youConfirm') : fcx('instant');
  return fcx('mayCreate', { servers, ram: q.maxRamGb, approval });
}

// ---- texts -----------------------------------------------------------------------------

export interface FriendStateView {
  status: Status;
  tag: string;
  when: string;
}

export function friendState(f: Friend, now: Date = new Date()): FriendStateView {
  if (f.state === 'revoked') {
    return {
      status: 'off',
      tag: st('tagRevoked'),
      when: f.revokedAt
        ? st('revokedAt', { when: formatWhen(new Date(f.revokedAt), now) })
        : st('revoked'),
    };
  }
  if (f.state === 'expired') {
    return {
      status: 'off',
      tag: st('tagExpired'),
      when: f.expiresAt
        ? st('expiredAt', { when: formatWhen(new Date(f.expiresAt), now) })
        : st('expired'),
    };
  }
  const when = f.expiresAt
    ? st('expiresAt', { when: formatWhen(new Date(f.expiresAt), now) })
    : st('neverExpires');
  if (f.lockedUntil && new Date(f.lockedUntil).getTime() > now.getTime()) {
    return {
      status: 'warn',
      tag: st('tagLocked'),
      when: st('pinLocked', { when, until: formatWhen(new Date(f.lockedUntil), now) }),
    };
  }
  return { status: 'ok', tag: st('tagActive'), when };
}

/** "mit PIN · Minecraft: Max_123 · zuletzt aktiv vor 4 Min" */
export function friendSub(f: Friend, now: Date = new Date()): string {
  const used = f.lastUsedAt
    ? st('lastActive', { ago: formatAgo(new Date(f.lastUsedAt), now) })
    : st('neverOpened');
  return [
    f.hasPin ? st('withPin') : st('withoutPin'),
    f.minecraftName ? st('minecraft', { name: f.minecraftName }) : null,
    used,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The link the friend gets: public when the gateway is on, else the tailnet one. */
export function inviteUrl(c: FriendCreated): string {
  return c.urls.public ?? c.urls.tailnet;
}

/** Text for the phone's share menu (Web Share API). */
export function inviteText(name: string): string {
  return st('inviteText', { name });
}

// ---- create form -----------------------------------------------------------------------

export interface FriendDraft {
  name: string;
  discordId: string;
  expires: ShareExpiry;
  pin: string;
  autoWhitelist: boolean;
  /** gameId -> rights; a game without entry is not shared. */
  grants: Record<string, SharePerm[]>;
  /** M26b: "Darf Server erstellen". */
  canCreate: boolean;
  quota: QuotaDraft;
}

export interface QuotaDraft {
  maxServers: string;
  maxRamGb: string;
  templateIds: string[];
  /** In the order the admin ticked them (= order of preference). */
  serverIds: string[];
  approval: 'confirm' | 'auto';
  /** M26c: how players reach the friend's servers. '' = no ingress (address below). */
  ingressServerId: string;
  address: string;
  portForward: boolean;
}

export const emptyQuotaDraft = (): QuotaDraft => ({
  maxServers: '1',
  maxRamGb: '4',
  templateIds: [],
  serverIds: [],
  approval: 'confirm',
  ingressServerId: '',
  address: '',
  portForward: false,
});

export function quotaDraftOf(q: FriendCreateQuota | null): QuotaDraft {
  if (!q) return emptyQuotaDraft();
  return {
    maxServers: String(q.maxServers),
    maxRamGb: String(q.maxRamGb),
    templateIds: [...q.templateIds],
    serverIds: [...q.serverIds],
    approval: q.approval,
    ingressServerId: q.connect.ingressServerId ?? '',
    address: q.connect.address,
    portForward: q.connect.portForward,
  };
}

export const SERVER_COUNT_OPTIONS = Array.from({ length: FRIEND_CREATE_SERVERS_MAX }, (_, i) => ({
  value: String(i + 1),
  label: String(i + 1),
}));

/** Labels are getters: they follow the current language. */
export const APPROVAL_OPTIONS: readonly {
  readonly value: 'confirm' | 'auto';
  readonly label: string;
}[] = [
  {
    value: 'confirm',
    get label() {
      return fcx('approvalConfirm');
    },
  },
  {
    value: 'auto',
    get label() {
      return fcx('approvalAuto');
    },
  },
];

export type QuotaErrors = Partial<
  Record<'maxRamGb' | 'templateIds' | 'serverIds' | 'address', string | undefined>
>;

export function validateQuota(
  q: QuotaDraft,
  fritzbox = false,
): {
  errors: QuotaErrors;
  quota: FriendCreateQuota | null;
} {
  const errors: QuotaErrors = {};
  const maxServers = Number(q.maxServers);
  const ram = q.maxRamGb.trim();
  const maxRamGb = Number(ram);
  if (!/^\d+$/.test(ram) || maxRamGb < 1 || maxRamGb > FRIEND_CREATE_RAM_GB_MAX) {
    errors.maxRamGb = fcx('ramRange', { max: FRIEND_CREATE_RAM_GB_MAX });
  }
  if (q.templateIds.length === 0) errors.templateIds = fcx('pickGame');
  if (q.serverIds.length === 0) errors.serverIds = fcx('pickServer');
  const { connect, approval } = connectOf(q, fritzbox);
  const addrErr = connectAddressError(connect.address);
  if (addrErr) errors.address = addrErr;
  if (Object.keys(errors).length) return { errors, quota: null };
  return {
    errors,
    quota: {
      maxServers: Math.min(Math.max(1, Math.trunc(maxServers) || 1), FRIEND_CREATE_SERVERS_MAX),
      maxRamGb,
      templateIds: [...new Set(q.templateIds)],
      serverIds: [...new Set(q.serverIds)],
      approval,
      connect,
    },
  };
}

/**
 * Address players use (DDNS name or public IPv4), empty is allowed. Never a tailnet
 * address: friends of the friend are not in the tailnet (the core rejects it too).
 */
export function connectAddressError(address: string): string | null {
  if (!address) return null;
  if (address.length > 253 || !HOSTNAME_RE.test(address)) {
    return fcx('addrRule');
  }
  const lower = address.toLowerCase().replace(/\.$/, '');
  if (lower.endsWith('.ts.net')) return fcx('addrTailnet');
  if (lower === 'localhost' || /\.(local|lan|internal|home\.arpa)$/.test(lower))
    return fcx('addrHome');
  const ip = ipv4(lower);
  if (ip === null) {
    return /[a-z]/.test(lower) && lower.includes('.') ? null : fcx('addrDot');
  }
  const [x = 0, y = 0] = ip;
  if (x === 100 && y >= 64 && y <= 127) return fcx('addrTailnet');
  if (
    x === 0 ||
    x === 10 ||
    x === 127 ||
    x >= 224 ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168)
  ) {
    return fcx('addrHome');
  }
  return null;
}

// Same rules as friendAddressOk in apps/core/src/share/friend-create.ts.
const HOSTNAME_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function ipv4(a: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/**
 * What the core accepts: port forward only with module fritzbox and an address; an
 * ingress or a port forward only with approval "confirm" (the admin sees each server).
 */
export function connectOf(
  q: QuotaDraft,
  fritzbox: boolean,
): { connect: FriendCreateQuota['connect']; approval: FriendCreateQuota['approval'] } {
  const ingress = q.ingressServerId || null;
  const address = ingress ? '' : q.address.trim();
  const portForward = !ingress && fritzbox && address !== '' && q.portForward;
  return {
    connect: { address, ingressServerId: ingress, portForward },
    approval: ingress || portForward ? 'confirm' : q.approval,
  };
}

/** True when the Freigabe must be "Ich bestätige" (ingress or router port forward). */
export function mustConfirm(q: QuotaDraft, fritzbox: boolean): boolean {
  const { connect } = connectOf(q, fritzbox);
  return connect.ingressServerId !== null || connect.portForward;
}

export const emptyFriendDraft = (): FriendDraft => ({
  name: '',
  discordId: '',
  expires: '30d',
  pin: '',
  autoWhitelist: false,
  grants: {},
  canCreate: false,
  quota: emptyQuotaDraft(),
});

export type FriendDraftErrors = Partial<
  Record<'name' | 'discordId' | 'pin' | 'grants', string | undefined>
> &
  QuotaErrors;

export function pinForCreate(): string {
  return fcx('pinForCreate');
}

/** Language at load time; the UI uses pinForCreate(). Kept for existing callers and tests. */
export const PIN_FOR_CREATE = pinForCreate();

function grantsOf(d: FriendDraft): FriendGrantInput[] {
  return Object.entries(d.grants)
    .map(([gameId, perms]) => ({
      gameId,
      perms: PERM_ORDER.filter((p) => perms.includes(p)),
    }))
    .filter((g) => g.perms.length > 0);
}

export function validateFriend(
  d: FriendDraft,
  fritzbox = false,
): {
  errors: FriendDraftErrors;
  body: FriendCreateInput | null;
} {
  const errors: FriendDraftErrors = {};
  const name = sharePersonSchema.safeParse(d.name);
  if (!name.success) {
    errors.name = d.name.trim() ? st('nameRule') : st('nameEnter');
  }
  const discord = d.discordId.trim();
  if (discord && !discordUserIdSchema.safeParse(discord).success) {
    errors.discordId = st('discordRule');
  }
  const pin = d.pin.trim();
  if (pin && !sharePinSchema.safeParse(pin).success) {
    errors.pin = d.canCreate ? fcx('pin4') : st('pinRule');
  } else if (!pin && d.canCreate) {
    errors.pin = fcx('pinEnter4');
  }
  const grants = grantsOf(d);
  if (grants.length === 0 && !d.canCreate) {
    errors.grants = fcx('pickGrantOrCreate');
  }
  const q = d.canCreate ? validateQuota(d.quota, fritzbox) : null;
  if (q) Object.assign(errors, q.errors);
  if (Object.keys(errors).length || !name.success) return { errors, body: null };
  return {
    errors,
    body: {
      name: name.data,
      expires: d.expires,
      autoWhitelist: d.autoWhitelist,
      grants,
      ...(discord ? { discordId: discord } : {}),
      ...(pin ? { pin } : {}),
      ...(q?.quota ? { create: q.quota } : {}),
    },
  };
}

/** Draft for the edit dialog (only active grants; removed ones stay removed). */
export function draftOfFriend(f: Friend): FriendDraft {
  return {
    ...emptyFriendDraft(),
    name: f.name,
    autoWhitelist: f.autoWhitelist,
    grants: Object.fromEntries(
      f.grants.filter((g) => g.state === 'active').map((g) => [g.gameId, [...g.perms]]),
    ),
    canCreate: f.create !== null,
    quota: quotaDraftOf(f.create),
  };
}

/** PUT body. Turning the right on needs a PIN the friend already has. */
export function validateFriendUpdate(
  d: FriendDraft,
  hasPin: boolean,
  fritzbox = false,
): { errors: FriendDraftErrors; body: FriendUpdateInput | null } {
  const errors: FriendDraftErrors = {};
  const grants = grantsOf(d);
  if (d.canCreate && !hasPin) errors.pin = pinForCreate();
  // No game is fine: the role (or nothing) decides what the account may do.
  const q = d.canCreate ? validateQuota(d.quota, fritzbox) : null;
  if (q) Object.assign(errors, q.errors);
  if (Object.keys(errors).length) return { errors, body: null };
  return {
    errors,
    body: { autoWhitelist: d.autoWhitelist, grants, create: q?.quota ?? null },
  };
}

/**
 * Every right of a game: with a role the role caps them, so the role decides. For an
 * account with a role the core drops what the game cannot do (e.g. world download).
 */
export function allGrantPerms(templateId: string, rcon: boolean): SharePerm[] {
  return permsFor(templateId).filter((p) => p !== 'whitelist_request' || rcon);
}

/** Rights a new grant starts with: start/stop, plus the whitelist request for Minecraft. */
export function defaultGrantPerms(templateId: string, rcon: boolean): SharePerm[] {
  return templateId === 'minecraft-java' && rcon ? ['power', 'whitelist_request'] : ['power'];
}

// ---- share gateway assistant (Weg A) ---------------------------------------------------

export function fetchShareSetup(signal?: AbortSignal): Promise<ShareSetupView> {
  return api('/api/share-setup', { schema: shareSetupViewSchema, signal });
}

export function fetchShareSetupAcl(signal?: AbortSignal): Promise<ShareSetupAcl> {
  return api('/api/share-setup/acl', { schema: shareSetupAclSchema, signal });
}

/** Step-up routes. */
export function startShareSetup(body: {
  serverId: string;
  acl: 'auto' | 'manual';
}): Promise<ShareSetupView> {
  return api('/api/share-setup/start', { method: 'POST', body, schema: shareSetupViewSchema });
}

export function continueShareSetup(): Promise<ShareSetupView> {
  return api('/api/share-setup/continue', {
    method: 'POST',
    body: {},
    schema: shareSetupViewSchema,
  });
}

/** 2026-11-30: allow or forbid the friends gateway on a server (step-up via api()). */
export function allowShareServer(body: ShareAllowRequest): Promise<ShareAllowResponse> {
  return api('/api/share-setup/allow', {
    method: 'POST',
    body,
    schema: shareAllowResponseSchema,
  });
}

export function removeShareSetup(): Promise<ShareSetupView> {
  return api('/api/share-setup/remove', {
    method: 'POST',
    body: {},
    schema: shareSetupViewSchema,
  });
}

export const SETUP_STEP_TEXT: Record<ShareSetupView['steps'][number]['id'], string> = lazyLabels(
  st,
  {
    oauth: 'stepOauth',
    acl: 'stepAcl',
    key: 'stepKey',
    install: 'stepInstall',
    verify: 'stepVerify',
    activate: 'stepActivate',
  },
);

const SETUP_TAG = lazyLabels(st, {
  todo: 'tagTodo',
  running: 'tagRunning',
  done: 'tagDone',
  waiting: 'tagWaiting',
  failed: 'tagFailed',
});
const setupStep = (
  status: Status,
  key: keyof typeof SETUP_TAG,
): { status: Status; tag: string } => ({
  status,
  get tag() {
    return SETUP_TAG[key];
  },
});

export const SETUP_STEP_STATUS: Record<
  ShareSetupView['steps'][number]['status'],
  { status: Status; tag: string }
> = {
  todo: setupStep('off', 'todo'),
  running: setupStep('busy', 'running'),
  done: setupStep('ok', 'done'),
  waiting: setupStep('warn', 'waiting'),
  failed: setupStep('crit', 'failed'),
};

export function setupBusy(v: ShareSetupView | undefined): boolean {
  return v?.state === 'running' || v?.state === 'removing';
}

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
import { PERM_ORDER, type ShareExpiry } from './shares.js';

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
  pending: { status: 'warn', tag: 'WARTET', text: 'Wartet auf dich' },
  approved: { status: 'ok', tag: 'ANGENOMMEN', text: 'Angenommen' },
  rejected: { status: 'off', tag: 'ABGELEHNT', text: 'Abgelehnt' },
  failed: { status: 'crit', tag: 'FEHLER', text: 'Fehlgeschlagen' },
};

/** "Lena · Minecraft Java · 4 GB · auf heimserver · vor 4 Min" */
export function createRequestSub(r: AdminFriendCreateRequest, now: Date = new Date()): string {
  return [
    r.friendName,
    r.templateName,
    `${r.memoryGb} GB`,
    r.serverName ? `auf ${r.serverName}` : null,
    formatAgo(new Date(r.createdAt), now),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Darf erstellen: 1 Server, 4 GB" (with "mit Freigabe" when the admin confirms). */
export function friendQuotaText(q: FriendCreateQuota): string {
  const servers = q.maxServers === 1 ? '1 Server' : `${q.maxServers} Server`;
  const approval = q.approval === 'confirm' ? 'du bestätigst' : 'sofort';
  return `Darf erstellen: ${servers}, ${q.maxRamGb} GB · ${approval}`;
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
      tag: 'WIDERRUFEN',
      when: f.revokedAt ? `widerrufen ${formatWhen(new Date(f.revokedAt), now)}` : 'widerrufen',
    };
  }
  if (f.state === 'expired') {
    return {
      status: 'off',
      tag: 'ABGELAUFEN',
      when: f.expiresAt ? `abgelaufen ${formatWhen(new Date(f.expiresAt), now)}` : 'abgelaufen',
    };
  }
  const when = f.expiresAt ? `läuft ab ${formatWhen(new Date(f.expiresAt), now)}` : 'läuft nie ab';
  if (f.lockedUntil && new Date(f.lockedUntil).getTime() > now.getTime()) {
    return {
      status: 'warn',
      tag: 'GESPERRT',
      when: `${when} · PIN gesperrt bis ${formatWhen(new Date(f.lockedUntil), now)}`,
    };
  }
  return { status: 'ok', tag: 'AKTIV', when };
}

/** "mit PIN · Minecraft: Max_123 · zuletzt aktiv vor 4 Min" */
export function friendSub(f: Friend, now: Date = new Date()): string {
  const used = f.lastUsedAt
    ? `zuletzt aktiv ${formatAgo(new Date(f.lastUsedAt), now)}`
    : 'noch nie geöffnet';
  return [
    f.hasPin ? 'mit PIN' : 'ohne PIN',
    f.minecraftName ? `Minecraft: ${f.minecraftName}` : null,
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
  return `Hallo ${name}, hier ist dein Link zu unseren Gameservern. Speicher ihn dir am besten am Startbildschirm.`;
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

export const APPROVAL_OPTIONS = [
  { value: 'confirm', label: 'Ich bestätige jeden neuen Server' },
  { value: 'auto', label: 'Sofort erstellen' },
] as const;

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
    errors.maxRamGb = `Ganze Zahl von 1 bis ${FRIEND_CREATE_RAM_GB_MAX}.`;
  }
  if (q.templateIds.length === 0) errors.templateIds = 'Mindestens ein Spiel wählen.';
  if (q.serverIds.length === 0) errors.serverIds = 'Mindestens einen Server wählen.';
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
    return 'Nur ein Name (z. B. spiele.example.at) oder eine IPv4-Adresse.';
  }
  const lower = address.toLowerCase().replace(/\.$/, '');
  if (lower.endsWith('.ts.net')) return TAILNET_TEXT;
  if (lower === 'localhost' || /\.(local|lan|internal|home\.arpa)$/.test(lower)) return HOME_TEXT;
  const ip = ipv4(lower);
  if (ip === null) {
    return /[a-z]/.test(lower) && lower.includes('.')
      ? null
      : 'Ganzer Name mit Punkt nötig, z. B. spiele.example.at.';
  }
  const [x = 0, y = 0] = ip;
  if (x === 100 && y >= 64 && y <= 127) return TAILNET_TEXT;
  if (
    x === 0 ||
    x === 10 ||
    x === 127 ||
    x >= 224 ||
    (x === 169 && y === 254) ||
    (x === 172 && y >= 16 && y <= 31) ||
    (x === 192 && y === 168)
  ) {
    return HOME_TEXT;
  }
  return null;
}

// Same rules as friendAddressOk in apps/core/src/share/friend-create.ts.
const HOSTNAME_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const TAILNET_TEXT = 'Keine Tailnet-Adresse: Mitspieler sind nicht im Tailnet.';
const HOME_TEXT = 'Keine Heimnetz-Adresse: nur ein öffentlicher Name oder eine öffentliche IPv4.';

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

export const PIN_FOR_CREATE = 'Wer Server erstellen darf, braucht eine PIN.';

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
    errors.name = d.name.trim()
      ? "Höchstens 40 Zeichen: Buchstaben, Ziffern, Leerzeichen und . _ ' -"
      : 'Name eingeben.';
  }
  const discord = d.discordId.trim();
  if (discord && !discordUserIdSchema.safeParse(discord).success) {
    errors.discordId = 'Discord-ID: 17 bis 20 Ziffern oder leer.';
  }
  const pin = d.pin.trim();
  if (pin && !sharePinSchema.safeParse(pin).success) {
    errors.pin = d.canCreate ? 'Genau 4 Ziffern.' : 'Genau 4 Ziffern oder leer.';
  } else if (!pin && d.canCreate) {
    errors.pin = 'PIN eingeben: 4 Ziffern.';
  }
  const grants = grantsOf(d);
  if (grants.length === 0 && !d.canCreate) {
    errors.grants =
      'Mindestens einen Gameserver mit einem Recht wählen oder „Darf Server erstellen“.';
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
  if (d.canCreate && !hasPin) errors.pin = PIN_FOR_CREATE;
  if (grants.length === 0 && !d.canCreate) {
    errors.grants =
      'Mindestens einen Gameserver mit einem Recht wählen oder „Darf Server erstellen“.';
  }
  const q = d.canCreate ? validateQuota(d.quota, fritzbox) : null;
  if (q) Object.assign(errors, q.errors);
  if (Object.keys(errors).length) return { errors, body: null };
  return {
    errors,
    body: { autoWhitelist: d.autoWhitelist, grants, create: q?.quota ?? null },
  };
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

export const SETUP_STEP_TEXT: Record<ShareSetupView['steps'][number]['id'], string> = {
  oauth: 'Tailscale-Anbindung',
  acl: 'ACL: Funnel nur für das Gateway, Gateway nur zur Zentrale',
  key: 'Einmal-Schlüssel für den Gateway-Knoten',
  install: 'Gateway-Container starten',
  verify: 'Prüfen: Knoten online, Funnel an, Gateway antwortet',
  activate: 'Freunde-Zugang einschalten',
};

export const SETUP_STEP_STATUS: Record<
  ShareSetupView['steps'][number]['status'],
  { status: Status; tag: string }
> = {
  todo: { status: 'off', tag: 'OFFEN' },
  running: { status: 'busy', tag: 'LÄUFT' },
  done: { status: 'ok', tag: 'FERTIG' },
  waiting: { status: 'warn', tag: 'WARTET' },
  failed: { status: 'crit', tag: 'FEHLER' },
};

export function setupBusy(v: ShareSetupView | undefined): boolean {
  return v?.state === 'running' || v?.state === 'removing';
}

import {
  discordUserIdSchema,
  friendCreateResponseSchema,
  friendListResponseSchema,
  friendResponseSchema,
  okResponseSchema,
  shareAllowResponseSchema,
  shareSetupAclSchema,
  shareSetupViewSchema,
  sharePersonSchema,
  sharePinSchema,
  type Friend,
  type ShareAllowRequest,
  type ShareAllowResponse,
  type SharePerm,
  type ShareSetupView,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatAgo, formatWhen } from './format.js';
import { PERM_ORDER, type ShareExpiry } from './shares.js';
import { tr } from '../i18n/dict.js';
import { shareLibDict } from '../pages/games/i18n.js';
import { lazyLabels } from './lazyLabels.js';

const st = tr(shareLibDict);

/** M26 Freunde (packages/shared/src/api/friends.ts) and the share gateway assistant. */

export type FriendCreated = ReturnType<typeof friendCreateResponseSchema.parse>;
export type ShareSetupAcl = ReturnType<typeof shareSetupAclSchema.parse>;
export type { Friend, ShareSetupView };

export const friendsKey = ['friends'] as const;
export const shareSetupKey = ['share-setup'] as const;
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
}

/** Step-up route. The link is shown once. */
export function createFriend(body: FriendCreateInput): Promise<FriendCreated> {
  return api('/api/friends', { method: 'POST', body, schema: friendCreateResponseSchema });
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
}

export const emptyFriendDraft = (): FriendDraft => ({
  name: '',
  discordId: '',
  expires: '30d',
  pin: '',
  autoWhitelist: false,
  grants: {},
});

export type FriendDraftErrors = Partial<Record<'name' | 'discordId' | 'pin' | 'grants', string>>;

export function validateFriend(d: FriendDraft): {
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
  if (pin && !sharePinSchema.safeParse(pin).success) errors.pin = st('pinRule');
  const grants = Object.entries(d.grants)
    .map(([gameId, perms]) => ({
      gameId,
      perms: PERM_ORDER.filter((p) => perms.includes(p)),
    }))
    .filter((g) => g.perms.length > 0);
  if (grants.length === 0) errors.grants = st('pickGrant');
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
    },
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

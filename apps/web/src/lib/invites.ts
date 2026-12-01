import {
  BUILTIN_ROLE_IDS,
  DEFAULT_ROLE_ID,
  DOOR_GUEST_MAX_HOURS,
  inviteCreateResponseSchema,
  inviteListResponseSchema,
  inviteResponseSchema,
  sharePersonSchema,
  type Invite,
  type InviteCreateRequest,
  type InviteKind,
  type InviteLinkExpiry,
  type SharePerm,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { roleName } from './accounts.js';
import { api } from './api.js';
import { formatWhen } from './format.js';
import { PERM_ORDER, type ShareExpiry } from './shares.js';
import { tr } from '../i18n/dict.js';
import { gameExtrasDict } from '../pages/games/i18n.js';
import { lazyLabels } from './lazyLabels.js';

const gx = tr(gameExtrasDict);

/** M39 Teil 2 "Einladungslink für alles" (packages/shared/src/api/invites.ts). */

export type InviteCreated = ReturnType<typeof inviteCreateResponseSchema.parse>;
export type { Invite, InviteKind };

export const invitesKey = ['invites'] as const;

export async function fetchInvites(signal?: AbortSignal): Promise<Invite[]> {
  const res = await api('/api/invites', { schema: inviteListResponseSchema, signal });
  return res.invites;
}

/** Step-up route. The link is shown once. */
export function createInvite(body: InviteCreateRequest): Promise<InviteCreated> {
  return api('/api/invites', { method: 'POST', body, schema: inviteCreateResponseSchema });
}

/** Revokes at once and takes a redeemed right away. */
export async function revokeInvite(id: string): Promise<Invite> {
  const res = await api(`/api/invites/${encodeURIComponent(id)}/revoke`, {
    method: 'POST',
    body: {},
    schema: inviteResponseSchema,
  });
  return res.invite;
}

export const KIND_TEXT: Record<InviteKind, string> = lazyLabels(gx, {
  game: 'kindGame',
  print: 'kindPrint',
  project: 'kindProject',
  door: 'kindDoor',
  account: 'kindAccount',
});

const EXPIRY_LABEL = lazyLabels(gx, {
  '1h': 'hour1',
  '1d': 'day1',
  '7d': 'days7',
  '30d': 'days30',
});

/** Labels are getters: they follow the current language. */
export const LINK_EXPIRY_OPTIONS: readonly { value: InviteLinkExpiry; label: string }[] = (
  ['1h', '1d', '7d', '30d'] as const
).map((value) => ({
  value,
  get label() {
    return EXPIRY_LABEL[value];
  },
}));

export const DOOR_HOUR_OPTIONS: readonly { value: string; label: string }[] = [
  1,
  2,
  4,
  8,
  12,
  DOOR_GUEST_MAX_HOURS,
].map((n) => ({
  value: String(n),
  get label() {
    return n === 1 ? gx('hour1') : gx('hoursN', { n });
  },
}));

export interface InviteStateView {
  status: Status;
  tag: string;
  when: string;
}

export function inviteState(i: Invite, now: Date = new Date()): InviteStateView {
  switch (i.state) {
    case 'open':
      return {
        status: 'ok',
        tag: gx('tagOpen'),
        when: gx('validUntil', { when: formatWhen(new Date(i.expiresAt), now) }),
      };
    case 'redeemed':
      return i.kind === 'door'
        ? {
            status: 'warn',
            tag: gx('tagUsed'),
            when: i.windowUntil
              ? gx('pressableUntil', { when: formatWhen(new Date(i.windowUntil), now) })
              : gx('used'),
          }
        : {
            status: 'ok',
            tag: gx('tagRedeemed'),
            when: i.friend ? gx('byFriend', { name: i.friend }) : gx('redeemed'),
          };
    case 'used':
      // A registration link is done once the account exists.
      return i.kind === 'account'
        ? {
            status: 'ok',
            tag: gx('tagRedeemed'),
            when: i.friend ? gx('byFriend', { name: i.friend }) : gx('redeemed'),
          }
        : { status: 'off', tag: gx('tagSpent'), when: gx('windowOver') };
    case 'expired':
      return { status: 'off', tag: gx('tagExpired'), when: gx('expired') };
    case 'revoked':
      return {
        status: 'off',
        tag: gx('tagRevoked'),
        when: i.revokedAt
          ? gx('revokedAt', { when: formatWhen(new Date(i.revokedAt), now) })
          : gx('revoked'),
      };
  }
}

/** "Gameserver survival · 2× geöffnet" */
export function inviteSub(i: Invite): string {
  // A sign-up link names its role: built-in roles in the UI language.
  const target =
    i.kind === 'account' && i.roleId !== null
      ? roleName({
          id: i.roleId,
          name: i.target,
          builtin: (BUILTIN_ROLE_IDS as readonly string[]).includes(i.roleId),
        })
      : i.target;
  const parts = [`${KIND_TEXT[i.kind]}: ${target}`];
  if (i.kind === 'door')
    parts.push(i.opens === 1 ? gx('openedOnce') : gx('openedN', { n: i.opens }));
  return parts.join(' · ');
}

export function inviteActive(i: Invite): boolean {
  return i.state === 'open' || i.state === 'redeemed';
}

// ---- create form -----------------------------------------------------------------------

export interface InviteDraft {
  kind: InviteKind;
  label: string;
  /** Role of a new person: it decides every right. */
  roleId: string;
  /** "Erweitert": fewer rights on this game than the role (off: the role decides). */
  except: boolean;
  expires: InviteLinkExpiry;
  access: ShareExpiry;
  gameId: string;
  perms: SharePerm[];
  projectId: string;
  hours: string;
}

export const emptyInviteDraft = (): InviteDraft => ({
  kind: 'account',
  label: '',
  roleId: DEFAULT_ROLE_ID,
  except: false,
  expires: '7d',
  access: '30d',
  gameId: '',
  perms: ['power'],
  projectId: '',
  hours: '4',
});

export type InviteDraftErrors = Partial<Record<'label' | 'target' | 'perms', string>>;

export function validateInvite(d: InviteDraft): {
  errors: InviteDraftErrors;
  body: InviteCreateRequest | null;
} {
  const errors: InviteDraftErrors = {};
  const label = sharePersonSchema.safeParse(d.label);
  if (!label.success) {
    errors.label = d.label.trim() ? gx('labelRule') : gx('labelEnter');
  }
  if (d.kind === 'game' && !d.gameId) errors.target = gx('pickGame');
  if (d.kind === 'project' && !d.projectId) errors.target = gx('pickProject');
  const perms = PERM_ORDER.filter((p) => d.perms.includes(p));
  if (d.kind === 'game' && d.except && perms.length === 0) errors.perms = gx('pickPerm');
  if (Object.keys(errors).length || !label.success) return { errors, body: null };
  const common = { label: label.data, expires: d.expires, access: d.access, roleId: d.roleId };
  switch (d.kind) {
    case 'account':
      return {
        errors,
        body: { kind: 'account', label: label.data, expires: d.expires, roleId: d.roleId },
      };
    case 'game':
      return {
        errors,
        body: {
          kind: 'game',
          ...common,
          gameId: d.gameId,
          // Without the exception the role decides (the core gives every game right).
          ...(d.except ? { perms } : {}),
        },
      };
    case 'print':
      return { errors, body: { kind: 'print', ...common } };
    case 'project':
      return { errors, body: { kind: 'project', ...common, projectId: d.projectId } };
    case 'door':
      return {
        errors,
        body: {
          kind: 'door',
          label: label.data,
          hours: Math.min(DOOR_GUEST_MAX_HOURS, Math.max(1, Number(d.hours) || 1)),
        },
      };
  }
}

/** Text for the phone's share menu. */
export function inviteShareText(c: InviteCreated): string {
  if (c.invite.kind === 'door') return gx('shareDoor', { name: c.invite.label });
  if (c.invite.kind === 'account') return gx('shareRegister', { name: c.invite.label });
  return gx('shareInvite', { name: c.invite.label, target: c.invite.target });
}

/** Hint in the create dialog of a guest door link (the picture needs a camera). */
export function doorHint(): string {
  return gx('doorHint');
}

/** Language at load time; the UI uses doorHint(). Kept for existing callers and tests. */
export const DOOR_HINT = doorHint();

import {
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
import { api } from './api.js';
import { formatWhen } from './format.js';
import { PERM_ORDER, type ShareExpiry } from './shares.js';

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

export const KIND_TEXT: Record<InviteKind, string> = {
  game: 'Gameserver',
  print: '3D-Druck',
  project: 'Projekt (nur lesen)',
  door: 'Haustür (Gast-Link)',
};

export const LINK_EXPIRY_OPTIONS: readonly { value: InviteLinkExpiry; label: string }[] = [
  { value: '1h', label: '1 Stunde' },
  { value: '1d', label: '1 Tag' },
  { value: '7d', label: '7 Tage' },
  { value: '30d', label: '30 Tage' },
];

export const DOOR_HOUR_OPTIONS: readonly { value: string; label: string }[] = [
  1,
  2,
  4,
  8,
  12,
  DOOR_GUEST_MAX_HOURS,
].map((n) => ({ value: String(n), label: n === 1 ? '1 Stunde' : `${n} Stunden` }));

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
        tag: 'OFFEN',
        when: `gilt bis ${formatWhen(new Date(i.expiresAt), now)}`,
      };
    case 'redeemed':
      return i.kind === 'door'
        ? {
            status: 'warn',
            tag: 'BENUTZT',
            when: i.windowUntil
              ? `noch drückbar bis ${formatWhen(new Date(i.windowUntil), now)}`
              : 'benutzt',
          }
        : {
            status: 'ok',
            tag: 'EINGELÖST',
            when: i.friend ? `von ${i.friend}` : 'eingelöst',
          };
    case 'used':
      return { status: 'off', tag: 'VERBRAUCHT', when: 'Fenster vorbei' };
    case 'expired':
      return { status: 'off', tag: 'ABGELAUFEN', when: 'abgelaufen' };
    case 'revoked':
      return {
        status: 'off',
        tag: 'WIDERRUFEN',
        when: i.revokedAt ? `widerrufen ${formatWhen(new Date(i.revokedAt), now)}` : 'widerrufen',
      };
  }
}

/** "Gameserver survival · 2× geöffnet" */
export function inviteSub(i: Invite): string {
  const parts = [`${KIND_TEXT[i.kind]}: ${i.target}`];
  if (i.kind === 'door') parts.push(i.opens === 1 ? '1× geöffnet' : `${i.opens}× geöffnet`);
  return parts.join(' · ');
}

export function inviteActive(i: Invite): boolean {
  return i.state === 'open' || i.state === 'redeemed';
}

// ---- create form -----------------------------------------------------------------------

export interface InviteDraft {
  kind: InviteKind;
  label: string;
  expires: InviteLinkExpiry;
  access: ShareExpiry;
  gameId: string;
  perms: SharePerm[];
  projectId: string;
  hours: string;
}

export const emptyInviteDraft = (): InviteDraft => ({
  kind: 'game',
  label: '',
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
    errors.label = d.label.trim()
      ? "Höchstens 40 Zeichen: Buchstaben, Ziffern, Leerzeichen und . _ ' -"
      : 'Für wen? Namen eingeben.';
  }
  if (d.kind === 'game' && !d.gameId) errors.target = 'Gameserver wählen.';
  if (d.kind === 'project' && !d.projectId) errors.target = 'Projekt wählen.';
  const perms = PERM_ORDER.filter((p) => d.perms.includes(p));
  if (d.kind === 'game' && perms.length === 0) errors.perms = 'Mindestens ein Recht wählen.';
  if (Object.keys(errors).length || !label.success) return { errors, body: null };
  const common = { label: label.data, expires: d.expires, access: d.access };
  switch (d.kind) {
    case 'game':
      return { errors, body: { kind: 'game', ...common, gameId: d.gameId, perms } };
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
  return c.invite.kind === 'door'
    ? `Hallo ${c.invite.label}, mit diesem Link kannst du einmal die Haustür öffnen.`
    : `Hallo ${c.invite.label}, hier ist deine Einladung: ${c.invite.target}.`;
}

/** Hint in the create dialog of a guest door link (the picture needs a camera). */
export const DOOR_HINT =
  'Ohne Anmeldung, einmal, danach noch 5 Minuten. Jedes Öffnen schickt dir eine Push und steht im Verlauf der Tür, mit Bild, wenn eine Kamera eingestellt ist.';

import { z } from 'zod';
import {
  accountPasswordSchema,
  accountSessionSchema,
  accountUsernameSchema,
  DEFAULT_ROLE_ID,
  roleIdSchema,
} from './accounts.js';
import { projectIdSchema } from './projects.js';
import {
  shareExpirySchema,
  sharePermSchema,
  sharePersonSchema,
  shareTokenSchema,
} from './share.js';

/**
 * M38 Freunde-Portal and M39 Teil 2 "Einladungslink für alles"
 * (docs/M38-M39B-PLAN.md).
 *
 * Invitations (admin, step-up to create, module games):
 * - kind `game`: rights on one game server (a friend grant, M26),
 * - kind `print`: the friend may send print jobs (M30, quota of the printer),
 * - kind `project`: read-only status of one hosted project (M28),
 * - kind `door`: a guest door link (M31), see below. It is no friend right.
 * - kind `account` (registration link): only a lasting account with a role, nothing else.
 *
 * Roles decide (M44 follow-up): every invitation except door carries the role a new
 * person gets (default `friend`). A game invitation without `perms` gives every right the
 * game supports; the role caps them. `perms` is only the optional per-person exception.
 *
 * An invitation link `/s/e/<token>` (256 bit, only SHA-256 stored, own hash domain
 * `invite:`) is usable once, until `expires`. Redeeming it either creates a new friend
 * (POST invite/accept, the page then shows the friend's own link once) or adds the right
 * to an existing friend (the friend pastes the link on their portal: POST friend/invite).
 * The granted right lasts `access` (shareExpirySchema). Revoking an invitation takes the
 * granted right away at once. Everything is in the audit log (`invite.*`).
 *
 * Guest door link `/s/d/<token>` (own hash domain `door-guest:`), the owner's explicit
 * exception to "friends can never open": created with step-up, only with module door on,
 * valid at most DOOR_GUEST_MAX_HOURS. The first press opens the door (same HA path and
 * safeguards as M31) and starts a DOOR_GUEST_WINDOW_MS window in which it can be pressed
 * again; then the link is dead. Every opening sends a push to the admin and lands in the
 * door history with a snapshot (source `guest`). The guest page shows nothing about the
 * home: no name, address, entity, camera or history.
 *
 * Admin API (session):
 * GET  /api/invites                    -> InviteListResponse
 * POST /api/invites (step-up)          InviteCreateRequest -> 201 InviteCreateResponse
 * POST /api/invites/:id/revoke         -> { invite } (takes the granted right away)
 *
 * Friend side (tailnet /s/api/*, gateway /api/share-gateway/*), token in
 * `Authorization: Share <token>`, never X-Share-Game:
 * POST friend/invite  { invite }       friend token -> FriendPortal (M38)
 * GET  friend/print                    friend token -> SharePrintStatus (own print access)
 * POST friend/print?name=  (tailnet)   friend token, octet-stream -> SharePrintStatus
 * DELETE friend/print/:jobId (tailnet) friend token -> SharePrintStatus
 * GET  invite                          invitation token -> InviteInfo
 * POST invite/accept  { name }         invitation token -> { token } (new friend, once)
 * GET  door                            guest door token -> DoorGuestState
 * POST door/open  { confirm: true }    guest door token -> DoorGuestState
 */

export const INVITES_MAX = 200;
/** A guest door link lives at most this long. */
export const DOOR_GUEST_MAX_HOURS = 24;
/** After the first press the guest may press again for this long, then the link is dead. */
export const DOOR_GUEST_WINDOW_MS = 5 * 60_000;
/** Presses per guest link and minute (the door itself allows one open per 10 s and 3 per minute). */
export const DOOR_GUEST_PER_MIN = 3;

export const inviteIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const inviteIdParamsSchema = z.strictObject({ id: inviteIdSchema });

export const inviteKindSchema = z.enum(['game', 'print', 'project', 'door', 'account']);
export type InviteKind = z.infer<typeof inviteKindSchema>;

/** How long the invitation link can be redeemed. */
export const inviteLinkExpirySchema = z.enum(['1h', '1d', '7d', '30d']);
export type InviteLinkExpiry = z.infer<typeof inviteLinkExpirySchema>;

const gameIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const common = {
  /** Who the invitation is for ("Lena"), shown to the admin and as the new friend's name. */
  label: sharePersonSchema,
};

/** Role of a new person (an existing account keeps its role). */
const roleField = { roleId: roleIdSchema.default(DEFAULT_ROLE_ID) };

// POST /api/invites (step-up)
export const inviteCreateRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('game'),
    ...common,
    expires: inviteLinkExpirySchema,
    access: shareExpirySchema,
    ...roleField,
    gameId: gameIdSchema,
    /** Optional exception: fewer rights on this game than the role (omitted: the role). */
    perms: z.array(sharePermSchema).min(1).max(sharePermSchema.options.length).optional(),
  }),
  z.strictObject({
    kind: z.literal('print'),
    ...common,
    ...roleField,
    expires: inviteLinkExpirySchema,
    access: shareExpirySchema,
  }),
  z.strictObject({
    kind: z.literal('project'),
    ...common,
    expires: inviteLinkExpirySchema,
    access: shareExpirySchema,
    ...roleField,
    projectId: projectIdSchema,
  }),
  z.strictObject({
    kind: z.literal('account'),
    ...common,
    ...roleField,
    expires: inviteLinkExpirySchema,
  }),
  z.strictObject({
    kind: z.literal('door'),
    ...common,
    /** Valid this many hours from now (1 to 24). */
    hours: z.number().int().min(1).max(DOOR_GUEST_MAX_HOURS),
  }),
]);
export type InviteCreateRequest = z.input<typeof inviteCreateRequestSchema>;

export const inviteStateSchema = z.enum([
  /** Waiting to be redeemed (door: not pressed yet). */
  'open',
  /** Redeemed; the right is active (door: inside the 5 min window). */
  'redeemed',
  /** Door link: pressed and the window is over. */
  'used',
  'expired',
  'revoked',
]);
export type InviteState = z.infer<typeof inviteStateSchema>;

export const inviteSchema = z.strictObject({
  id: inviteIdSchema,
  kind: inviteKindSchema,
  label: z.string(),
  /** Game, project, role name (account) or "3D-Drucker" / "Haustür". */
  target: z.string().max(80),
  /** Role of a new person (null: door links and invitations from before). */
  roleId: roleIdSchema.nullable(),
  perms: z.array(sharePermSchema),
  state: inviteStateSchema,
  createdAt: z.iso.datetime(),
  /** End of the invitation link (door: end of the guest link). */
  expiresAt: z.iso.datetime(),
  /** Duration of the granted right (null for door links). */
  access: shareExpirySchema.nullable(),
  redeemedAt: z.iso.datetime().nullable(),
  /** Name of the friend who redeemed it. */
  friend: z.string().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  /** Door links: number of openings and the end of the re-press window. */
  opens: z.number().int().min(0),
  windowUntil: z.iso.datetime().nullable(),
});
export type Invite = z.infer<typeof inviteSchema>;

export const inviteListResponseSchema = z.strictObject({
  invites: z.array(inviteSchema).max(INVITES_MAX),
});

/** Shown once: tailnet link always, public link only while the share gateway is on. */
export const inviteCreateResponseSchema = z.strictObject({
  invite: inviteSchema,
  urls: z.strictObject({ tailnet: z.string(), public: z.string().nullable() }),
});

export const inviteResponseSchema = z.strictObject({ invite: inviteSchema });

// ---- invitation page (/s/e/<token>) --------------------------------------------------

// GET /s/api/invite
export const inviteInfoSchema = z.strictObject({
  kind: z.enum(['game', 'print', 'project', 'account']),
  /** Who it is for (the admin's label). */
  label: z.string().max(40),
  /** Game or project name, or "3D-Drucker". */
  target: z.string().max(80),
  perms: z.array(sharePermSchema),
  expiresAt: z.iso.datetime(),
  access: shareExpirySchema,
  /** Role a new account gets (null: the default rule); built-in ones are named by the page. */
  roleId: roleIdSchema.nullable(),
  role: z.string().max(40).nullable(),
});
export type InviteInfo = z.infer<typeof inviteInfoSchema>;

// POST /s/api/invite/accept { name } -> { token } (the new friend's own link, shown once)
/**
 * M44: a new person makes a lasting account (user name and password); the answer is a
 * session token (api/accounts.ts), not a link.
 */
export const inviteAcceptRequestSchema = z.strictObject({
  name: sharePersonSchema,
  username: accountUsernameSchema,
  password: accountPasswordSchema,
});
export const inviteAcceptResponseSchema = accountSessionSchema;

// POST /s/api/friend/invite { invite } (friend token) -> FriendPortal
export const friendInviteRedeemSchema = z.strictObject({ invite: shareTokenSchema });

// ---- guest door page (/s/d/<token>) -----------------------------------------------------

export const doorGuestStateSchema = z.strictObject({
  /** ready: not pressed yet; window: pressed, may press again until windowUntil. */
  state: z.enum(['ready', 'window']),
  expiresAt: z.iso.datetime(),
  windowUntil: z.iso.datetime().nullable(),
  /** Set after a successful press. */
  openedAt: z.iso.datetime().nullable(),
});
export type DoorGuestState = z.infer<typeof doorGuestStateSchema>;

export const doorGuestOpenRequestSchema = z.strictObject({ confirm: z.literal(true) });

import { z } from 'zod';
import {
  shareExpirySchema,
  sharePermSchema,
  sharePersonSchema,
  sharePinSchema,
  sharePlayerNameSchema,
  shareStatusResponseSchema,
} from './share.js';
import { friendAccountSchema } from './accounts.js';
import { friendCreateQuotaSchema } from './friend-create.js';

/**
 * M26 "Freunde": one personal link per friend that works for several game servers,
 * each with its own rights (docs/M26-FREUNDE-ZUGANG-PLAN.md, SPEC 6.4).
 *
 * - A friend is no admin and has no account: the personal link `/s/<token>` (256 bit,
 *   only SHA-256 stored, own hash domain) is the account, an optional 4-digit PIN
 *   protects it (5 wrong -> 15 min locked, like share links).
 * - Each game of a friend is a grant: an ordinary share link (share_links row, own random
 *   token that is never shown) owned by the friend. Rights, audit (share_audit), RAM
 *   reserve and whitelist requests therefore work exactly like share links. The friend
 *   addresses a game by the grant id (`key`), never by a game or server id.
 * - The friend's page sends the token as `Authorization: Share <token>` like a share
 *   link, plus `X-Share-Game: <key>` for every game call (status, action, console,
 *   whitelist, world). A key that is not one of the friend's grants is 403.
 * - Revoking a friend revokes every grant at once (410 for the friend); a new link makes
 *   the old one invalid. Friends never see servers, IPs, other games or other friends.
 */

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const friendIdParamsSchema = z.strictObject({ id: idSchema });
/** Grant key = id of the grant's share link. */
export const friendGameKeySchema = idSchema;
/** Header that selects the game of a friend request. */
export const FRIEND_GAME_HEADER = 'x-share-game';
export const FRIEND_GRANTS_MAX = 20;
export const FRIENDS_MAX = 200;

/** Discord user id (snowflake), optional, for later invites over the bot. */
export const discordUserIdSchema = z.string().regex(/^\d{17,20}$/);

export const friendStateSchema = z.enum(['active', 'expired', 'revoked']);

export const friendGrantInputSchema = z.strictObject({
  gameId: idSchema,
  /** With a role every right of the game may be stored: the role caps them. */
  perms: z.array(sharePermSchema).min(1).max(sharePermSchema.options.length),
});

export const friendGrantSchema = z.strictObject({
  key: friendGameKeySchema,
  gameId: idSchema,
  gameName: z.string(),
  perms: z.array(sharePermSchema),
  /** State of the grant's share link (revoked when the admin took this game away). */
  state: z.enum(['active', 'expired', 'revoked']),
});

export const friendSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  discordId: discordUserIdSchema.nullable(),
  hasPin: z.boolean(),
  state: friendStateSchema,
  /** Approve the friend's Minecraft name on the whitelist without asking the admin. */
  autoWhitelist: z.boolean(),
  /** Minecraft name the friend entered on the page, null until then. */
  minecraftName: sharePlayerNameSchema.nullable(),
  grants: z.array(friendGrantSchema),
  /** M26b: may create own game servers within this quota (null: no). */
  create: friendCreateQuotaSchema.nullable(),
  /** M44: login, role and lock of the account. */
  account: friendAccountSchema,
  expiresAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  lockedUntil: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type Friend = z.infer<typeof friendSchema>;

const uniqueGames = (grants: { gameId: string }[]): boolean =>
  new Set(grants.map((g) => g.gameId)).size === grants.length;

// GET /api/friends
export const friendListResponseSchema = z.strictObject({ friends: z.array(friendSchema) });

// POST /api/friends (step-up) -> 201
export const friendCreateRequestSchema = z
  .strictObject({
    name: sharePersonSchema,
    discordId: discordUserIdSchema.optional(),
    expires: shareExpirySchema,
    pin: sharePinSchema.optional(),
    autoWhitelist: z.boolean().default(false),
    /**
     * M44: may be empty (an account that only gets rights from its role, made when the
     * friend sets the login).
     */
    grants: z
      .array(friendGrantInputSchema)
      .max(FRIEND_GRANTS_MAX)
      .refine(uniqueGames, { message: 'Jeder Gameserver nur einmal' }),
    /** M26b: right to create own game servers (needs a PIN). */
    create: friendCreateQuotaSchema.optional(),
  })
  .refine((r) => r.create === undefined || r.pin !== undefined, {
    message: 'Wer Server erstellen darf, braucht eine PIN',
    path: ['pin'],
  });
export type FriendCreateRequest = z.input<typeof friendCreateRequestSchema>;

/** Shown once: tailnet link always, public link only while the share gateway is on. */
export const friendLinkUrlsSchema = z.strictObject({
  tailnet: z.string(),
  public: z.string().nullable(),
});
export const friendCreateResponseSchema = z.strictObject({
  friend: friendSchema,
  urls: friendLinkUrlsSchema,
});

// PUT /api/friends/:id (step-up): replaces the grants (removed games are revoked at once).
// M26b: `create` null takes the right away (own servers stay, new requests are refused);
// omitted keeps it. Setting it on a friend without PIN is 400.
export const friendUpdateRequestSchema = z.strictObject({
  autoWhitelist: z.boolean(),
  grants: z
    .array(friendGrantInputSchema)
    .max(FRIEND_GRANTS_MAX)
    .refine(uniqueGames, { message: 'Jeder Gameserver nur einmal' }),
  create: friendCreateQuotaSchema.nullable().optional(),
});

// POST /api/friends/:id/adopt { shareId } (step-up): an existing share link becomes a
// grant of the friend (its own link keeps working until it is revoked).
export const friendAdoptRequestSchema = z.strictObject({ shareId: idSchema });

// POST /api/friends/:id/revoke (step-up) -> { friend }
// POST /api/friends/:id/link (step-up) -> { friend, urls } (old link invalid at once)
// DELETE /api/friends/:id -> { ok } (only revoked or expired friends)
export const friendResponseSchema = z.strictObject({ friend: friendSchema });

// ---- friend side (share API, /s/api/friend and /api/share-gateway/friend) -------------

const friendGameSchema = shareStatusResponseSchema.shape.game;

// GET /s/api/friend -> overview of all games of the friend
export const friendOverviewResponseSchema = z.strictObject({
  person: z.string(),
  expiresAt: z.iso.datetime().nullable(),
  minecraftName: sharePlayerNameSchema.nullable(),
  games: z
    .array(
      z.strictObject({
        key: friendGameKeySchema,
        perms: z.array(sharePermSchema),
        game: friendGameSchema,
        /** Minecraft name of the friend on this game's whitelist request, if any. */
        whitelist: z.enum(['none', 'pending', 'approved', 'rejected']),
        /** M26c: the friend created this server (may invite players to it). */
        own: z.boolean(),
      }),
    )
    .max(FRIEND_GRANTS_MAX),
});
export type FriendOverview = z.infer<typeof friendOverviewResponseSchema>;

// POST /s/api/friend/minecraft { player } -> overview. The name is asked for on every
// Minecraft game of the friend with right whitelist or whitelist_request (admin approves,
// or automatically when autoWhitelist is on). At most 5 changes per hour.
export const friendMinecraftRequestSchema = z.strictObject({ player: sharePlayerNameSchema });

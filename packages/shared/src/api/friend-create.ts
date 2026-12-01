import { z } from 'zod';
import { gameNameSchema } from './games.js';
import { serverIdSchema } from './servers.js';
import type { sharePermSchema } from './share.js';

/**
 * M26b "Freunde dürfen Server erstellen" (docs/M26-FREUNDE-ZUGANG-PLAN.md, section
 * "Freunde dürfen eigene Gameserver erstellen"). A friend with a create quota asks for
 * a new game server on the own page; the admin approves (push) or the quota says
 * "auto". The core then creates an ordinary game server and adds it to the friend as a
 * grant with FRIEND_OWN_PERMS. No migration: quota on the friend, requests and owners in
 * settings (`share.friendCreate`).
 *
 * Rules:
 * - The friend never sees or picks a server: the core takes the first allowed server
 *   (quota.serverIds, in order) that is connected, fits the template's architecture and
 *   passes the RAM reserve. No server name, id or address reaches the friend.
 * - Only templates in quota.templateIds. RAM per server 1..maxRamGb, sum over the
 *   friend's own servers (pending requests included) <= maxRamGb. Count of own servers
 *   (pending included) <= maxServers. Checked on request and again on approval.
 * - The right needs a PIN on the friend (the link alone would be too much power).
 * - Friend servers get priority "low" and "may be stopped" (M10). Revoking the friend
 *   stops all own servers at once; they stay (owned by the admin from then on).
 * - Friend side: GET/POST `friend/create` on /s/api (tailnet) and /api/share-gateway
 *   (gateway), friend token in `Authorization: Share <token>`, never X-Share-Game.
 *   404 when the friend has no create quota.
 * - Admin side: GET /api/friends/create-requests; POST
 *   /api/friends/create-requests/:id/approve and /reject (both step-up).
 */

export const FRIEND_CREATE_SERVERS_MAX = 5;
export const FRIEND_CREATE_RAM_GB_MAX = 64;
export const FRIEND_CREATE_REQUESTS_MAX = 50;

/** Rights a friend gets on an own server. Never console_write, never print. */
export const FRIEND_OWN_PERMS = [
  'power',
  'restart',
  'console_read',
  'whitelist',
  'world_download',
] as const satisfies readonly z.infer<typeof sharePermSchema>[];

export const friendTemplateIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
export const friendCreateRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

const unique = (xs: string[]): boolean => new Set(xs).size === xs.length;

export const friendConnectSchema = z
  .strictObject({
    address: z
      .string()
      .trim()
      .max(253)
      .regex(/^$|^[A-Za-z0-9.-]+$/, { message: 'Nur ein Name oder eine IPv4-Adresse' })
      .default(''),
    ingressServerId: serverIdSchema.nullable().default(null),
    portForward: z.boolean().default(false),
  })
  .default({ address: '', ingressServerId: null, portForward: false });

export const friendCreateQuotaSchema = z.strictObject({
  maxServers: z.number().int().min(1).max(FRIEND_CREATE_SERVERS_MAX).default(1),
  maxRamGb: z.number().int().min(1).max(FRIEND_CREATE_RAM_GB_MAX).default(4),
  templateIds: z
    .array(friendTemplateIdSchema)
    .min(1)
    .max(20)
    .refine(unique, { message: 'Jedes Spiel nur einmal' }),
  /** Allowed target servers in order of preference. */
  serverIds: z
    .array(serverIdSchema)
    .min(1)
    .max(10)
    .refine(unique, { message: 'Jeder Server nur einmal' }),
  /** confirm: the admin approves every new server (push). auto: created at once. */
  approval: z.enum(['confirm', 'auto']).default('confirm'),
  /**
   * M26c: how players reach a friend's server. Applied on approval:
   * - ingressServerId (M15): relay through that ingress, ports picked inside its range;
   *   the friend sees the ingress address.
   * - else address (DDNS name or public IPv4) as the game's external address, and with
   *   portForward (M32, module fritzbox) the ports open on the router while it runs.
   * Never a tailnet address (rejected).
   */
  connect: friendConnectSchema,
});
export type FriendCreateQuota = z.infer<typeof friendCreateQuotaSchema>;
export type FriendCreateQuotaInput = z.input<typeof friendCreateQuotaSchema>;

export const friendCreateStateSchema = z.enum([
  /** Waits for the admin. */
  'pending',
  /** Approved, the game server is being set up or runs. */
  'approved',
  'rejected',
  /** Approved, but no allowed server could take it (offline, RAM, port, conflict). */
  'failed',
]);

// ---- friend side --------------------------------------------------------------------

// POST friend/create { templateId, name, memoryGb } -> FriendCreateInfo
export const friendCreateGameRequestSchema = z.strictObject({
  templateId: friendTemplateIdSchema,
  name: gameNameSchema,
  memoryGb: z.number().int().min(1).max(FRIEND_CREATE_RAM_GB_MAX),
});
export type FriendCreateGameRequest = z.infer<typeof friendCreateGameRequestSchema>;

// GET friend/create -> FriendCreateInfo (404 without quota)
export const friendCreateInfoSchema = z.strictObject({
  quota: z.strictObject({
    maxServers: z.number().int(),
    maxRamGb: z.number().int(),
    /** Own servers plus pending requests. */
    usedServers: z.number().int().min(0),
    usedRamGb: z.number().int().min(0),
    approval: z.enum(['confirm', 'auto']),
  }),
  /** Allowed games (only what the friend may pick). */
  templates: z
    .array(
      z.strictObject({
        id: friendTemplateIdSchema,
        name: z.string().max(60),
        /** Suggested RAM (template recommendation, at most maxRamGb). */
        ramGb: z.number().int().min(1),
      }),
    )
    .max(20),
  /** The friend's own requests, newest first. */
  requests: z
    .array(
      z.strictObject({
        id: friendCreateRequestIdSchema,
        templateName: z.string().max(60),
        name: gameNameSchema,
        memoryGb: z.number().int(),
        state: friendCreateStateSchema,
        createdAt: z.iso.datetime(),
        /** German, short ("Kein Platz frei, frag den Admin"). Never a server name. */
        reason: z.string().max(120).nullable(),
      }),
    )
    .max(FRIEND_CREATE_REQUESTS_MAX),
});
export type FriendCreateInfo = z.infer<typeof friendCreateInfoSchema>;

// ---- admin side ---------------------------------------------------------------------

export const friendCreateRequestParamsSchema = z.strictObject({
  id: friendCreateRequestIdSchema,
});

export const adminFriendCreateRequestSchema = z.strictObject({
  id: friendCreateRequestIdSchema,
  friendId: z.string(),
  friendName: z.string(),
  templateId: friendTemplateIdSchema,
  templateName: z.string().max(60),
  name: gameNameSchema,
  memoryGb: z.number().int(),
  state: friendCreateStateSchema,
  createdAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
  /** The created game server (approved). */
  gameId: z.string().nullable(),
  /** Server it landed on (admin only). */
  serverName: z.string().nullable(),
  reason: z.string().max(120).nullable(),
});
export type AdminFriendCreateRequest = z.infer<typeof adminFriendCreateRequestSchema>;

// GET /api/friends/create-requests
export const adminFriendCreateRequestListSchema = z.strictObject({
  requests: z.array(adminFriendCreateRequestSchema).max(200),
});
// POST /api/friends/create-requests/:id/approve|reject (step-up) -> { request }
export const adminFriendCreateRequestResponseSchema = z.strictObject({
  request: adminFriendCreateRequestSchema,
});

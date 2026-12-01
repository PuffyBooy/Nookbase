import { z } from 'zod';
import { serverIdSchema, serverStatusSchema } from './servers.js';

/**
 * M45 "Eigene Server von Freunden" (docs/M45-FRIEND-SERVERS-PLAN.md). A friend with an
 * account (M44) whose role allows it (`ownServers` > 0) connects own Linux servers. They
 * join the admin's tailnet with their own tag (FRIEND_SERVER_TAG); the tailnet policy lets
 * that tag reach only the core on port 443 (agent path), nothing else.
 *
 * - The friend sees and controls only own servers: status, values, remove. Own game
 *   servers (M26b quota) are placed on own servers first.
 * - Friend servers never serve the admin automatically: not in a role's "every server",
 *   not in the scheduled updates, not as a move target.
 * - Opening the door, the console of the host and every other admin area stay closed.
 */

/** Tag of friend server nodes in the tailnet. */
export const FRIEND_SERVER_TAG = 'tag:nookbase-friend';
/** Highest `ownServers` of a role. */
export const FRIEND_SERVERS_MAX = 5;

/** The friend's part of the name; the full name is `<user>-<name>`. */
export const friendServerNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,23}$/, {
    message: 'Nur a-z, 0-9 und Minus (1 bis 24 Zeichen)',
  });

export const friendServerStateSchema = z.enum(['waiting', 'connected']);

export const friendServerSchema = z.strictObject({
  /** Onboarding id while waiting, then the server id. */
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  name: z.string().max(63),
  state: friendServerStateSchema,
  /** Only while waiting: until when the command works. */
  expiresAt: z.iso.datetime().nullable(),
  status: serverStatusSchema.nullable(),
  online: z.boolean(),
  lastSeen: z.iso.datetime().nullable(),
  cpu: z.number().nullable(),
  ramPct: z.number().nullable(),
  diskPct: z.number().nullable(),
  /** Own game servers on it. */
  games: z.number().int().min(0),
});
export type FriendServer = z.infer<typeof friendServerSchema>;

// GET account/servers (session) -> FriendServerList
export const friendServerListSchema = z.strictObject({
  servers: z.array(friendServerSchema).max(FRIEND_SERVERS_MAX),
  max: z.number().int().min(0).max(FRIEND_SERVERS_MAX),
  /** False: the admin has not set up the tailnet rule yet (adding is refused). */
  ready: z.boolean(),
});
export type FriendServerList = z.infer<typeof friendServerListSchema>;

// POST account/servers (session) { name } -> FriendServerEnroll
export const friendServerEnrollRequestSchema = z.strictObject({ name: friendServerNameSchema });
export const friendServerEnrollSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  name: z.string().max(63),
  /** Run once as root on the server. Holds a single-use key: shown once, never stored. */
  command: z.string().max(4000),
  expiresAt: z.iso.datetime(),
});
export type FriendServerEnroll = z.infer<typeof friendServerEnrollSchema>;

// POST account/servers/remove (session) { id } -> FriendServerList
export const friendServerIdParamsSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
});
export const friendServerRemoveRequestSchema = friendServerIdParamsSchema;

// ---- admin side (/api/accounts/servers) --------------------------------------------

export const friendServerAdminSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  serverId: serverIdSchema.nullable(),
  name: z.string().max(63),
  friendId: z.string().max(64),
  friendName: z.string().max(80),
  state: friendServerStateSchema,
  online: z.boolean(),
});
export type FriendServerAdmin = z.infer<typeof friendServerAdminSchema>;

// GET /api/accounts/servers -> FriendServerOverview
export const friendServerAclStateSchema = z.enum(['ready', 'missing', 'no_tailscale']);
/** auto: the core writes the rule (needs the policy scope); manual: the admin pasted it. */
export const friendServerAclRequestSchema = z.strictObject({ mode: z.enum(['auto', 'manual']) });
export const friendServerOverviewSchema = z.strictObject({
  servers: z.array(friendServerAdminSchema).max(200),
  /** ready: rule set; missing: rule needed first; no_tailscale: no OAuth client stored. */
  acl: friendServerAclStateSchema,
  /** The policy entries to copy (null without a core address). */
  snippet: z.string().max(4000).nullable(),
});
export type FriendServerOverview = z.infer<typeof friendServerOverviewSchema>;

// POST /api/accounts/servers/acl (step-up) { mode } -> FriendServerOverview
// DELETE /api/accounts/servers/:id (step-up) -> FriendServerOverview

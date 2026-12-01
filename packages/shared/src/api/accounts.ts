import { z } from 'zod';
import {
  FRIEND_CREATE_RAM_GB_MAX,
  FRIEND_CREATE_SERVERS_MAX,
  friendConnectSchema,
  friendTemplateIdSchema,
} from './friend-create.js';
import { FRIEND_SERVERS_MAX } from './friend-servers.js';
import { serverIdSchema } from './servers.js';
import { sharePermSchema, shareTokenSchema } from './share.js';

/**
 * M44 "Konten und Rechte" (docs/M44-ACCOUNTS-PLAN.md). A friend (M26) becomes a lasting
 * account: own user name and password, a role with rights per area, and the admin can
 * lock, log out, reset or delete it.
 *
 * - Login: POST `account/login` { username, password } on /s/api (tailnet) and
 *   /api/share-gateway (gateway) -> a session token. The share page keeps it and sends
 *   it like a friend link token (`Authorization: Share <token>`). Sessions end after 30
 *   days without use and after 180 days at the latest; the admin can end all at once.
 * - 5 wrong passwords lock the account for 15 minutes. Unknown user and wrong password
 *   give the same answer (401 login_failed).
 * - An account with a login can no longer be opened with its personal link: the link
 *   only sets (or, after "Passwort zurücksetzen", resets) the password, once
 *   (POST `account/setup`), and is then invalid.
 * - Roles: built-in `guest`, `friend`, `trusted` plus own ones. A role caps the rights
 *   on every game server of the account (gamePerms), allows the own print access
 *   (print) and the creation of own game servers within a quota (create). Opening the
 *   door is never a right of an account (only the admin's one-time guest link).
 */

export const ACCOUNT_SESSION_IDLE_MS = 30 * 24 * 60 * 60_000;
export const ACCOUNT_SESSION_MAX_MS = 180 * 24 * 60 * 60_000;
export const ACCOUNT_SESSIONS_MAX = 10;
export const ACCOUNT_LOGIN_MAX_FAILURES = 5;
export const ACCOUNT_LOGIN_LOCK_MS = 15 * 60_000;
export const ACCOUNT_ROLES_MAX = 20;

export const BUILTIN_ROLE_IDS = ['guest', 'friend', 'trusted'] as const;
/** Role a new account gets (invitation, first login of a link friend). */
export const DEFAULT_ROLE_ID = 'friend';

/** Lower case, 3 to 32 characters, starts with a letter or digit. */
export const accountUsernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]{2,31}$/, {
    message: 'Nur a-z, 0-9, Punkt, Minus, Unterstrich (3 bis 32 Zeichen)',
  });

export const accountPasswordSchema = z
  .string()
  .min(10, { message: 'Mindestens 10 Zeichen' })
  .max(128);

export const roleIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,31}$/);
export const roleIdParamsSchema = z.strictObject({ roleId: roleIdSchema });

const unique = (xs: string[]): boolean => new Set(xs).size === xs.length;

/**
 * Create right of a role. Empty templateIds: every game; empty serverIds: every server
 * (in the order of the server list). Same limits and connect rules as the quota of a
 * single friend (friend-create.ts).
 */
export const roleCreateSchema = z.strictObject({
  maxServers: z.number().int().min(1).max(FRIEND_CREATE_SERVERS_MAX).default(1),
  maxRamGb: z.number().int().min(1).max(FRIEND_CREATE_RAM_GB_MAX).default(4),
  templateIds: z
    .array(friendTemplateIdSchema)
    .max(20)
    .refine(unique, { message: 'Jedes Spiel nur einmal' })
    .default([]),
  serverIds: z
    .array(serverIdSchema)
    .max(10)
    .refine(unique, { message: 'Jeder Server nur einmal' })
    .default([]),
  approval: z.enum(['confirm', 'auto']).default('confirm'),
  connect: friendConnectSchema,
});
export type RoleCreate = z.infer<typeof roleCreateSchema>;
export type RoleCreateInput = z.input<typeof roleCreateSchema>;

const roleNameSchema = z.string().trim().min(1).max(40);

/** What a role allows. Strict: no other area (and never the door) can be added. */
export const roleRightsSchema = z.strictObject({
  /** Highest rights on any game server of the account (grant rights are cut to these). */
  gamePerms: z.array(sharePermSchema).max(20).refine(unique, { message: 'Jedes Recht nur einmal' }),
  /** Own print access (send print jobs; the admin approves each job). */
  print: z.boolean(),
  /** Create own game servers (null: no). */
  create: roleCreateSchema.nullable(),
  /** M45: how many own servers the account may connect (0: none; needs a login). */
  ownServers: z.number().int().min(0).max(FRIEND_SERVERS_MAX).default(0),
});
export type RoleRights = z.infer<typeof roleRightsSchema>;

export const roleSchema = roleRightsSchema.extend({
  id: roleIdSchema,
  name: roleNameSchema,
  builtin: z.boolean(),
  /** Accounts with this role. */
  members: z.number().int().min(0),
});
export type Role = z.infer<typeof roleSchema>;

// GET /api/accounts/roles
export const roleListResponseSchema = z.strictObject({
  roles: z.array(roleSchema).max(ACCOUNT_ROLES_MAX),
});
// POST /api/accounts/roles (step-up) -> 201 { role }
export const roleCreateRequestSchema = roleRightsSchema.extend({ name: roleNameSchema });
export type RoleCreateRequest = z.input<typeof roleCreateRequestSchema>;
// PUT /api/accounts/roles/:roleId (step-up) -> { role }. Built-in roles keep their name.
export const roleUpdateRequestSchema = roleCreateRequestSchema;
// DELETE /api/accounts/roles/:roleId (step-up) -> { ok } (own roles without members only)
export const roleResponseSchema = z.strictObject({ role: roleSchema });

/** Account part of a friend in the admin list (api/friends.ts friendSchema). */
export const friendAccountSchema = z.strictObject({
  /** Null: no login yet (only the personal link). */
  username: accountUsernameSchema.nullable(),
  /** Null: no role (friend from before M44, rights only from the friend itself). */
  roleId: roleIdSchema.nullable(),
  /** Own print access for this account only (null: from the role). */
  print: z.boolean().nullable(),
  /** Locked by the admin: no login, no session, no link. */
  disabled: z.boolean(),
  sessions: z.number().int().min(0),
  lastLoginAt: z.iso.datetime().nullable(),
  /** Locked after wrong passwords until then. */
  loginLockedUntil: z.iso.datetime().nullable(),
});
export type FriendAccount = z.infer<typeof friendAccountSchema>;

// PUT /api/friends/:id/access (step-up) { roleId, print } -> { friend }
export const friendAccessRequestSchema = z.strictObject({
  roleId: roleIdSchema.nullable(),
  print: z.boolean().nullable(),
});
// POST /api/friends/:id/disable -> { friend }; /enable (step-up) -> { friend }
// POST /api/friends/:id/logout -> { friend } (ends every session)
// POST /api/friends/:id/reset (step-up) -> { friend, urls }: one-time link that sets a
//   new password (sessions end at once).

// ---- friend side (/s/api/account/*, /api/share-gateway/account/*) ----------------------

// POST account/login (no token) -> AccountSession
export const accountLoginRequestSchema = z.strictObject({
  username: accountUsernameSchema,
  password: z.string().min(1).max(128),
});
export const accountSessionSchema = z.strictObject({
  token: shareTokenSchema,
  expiresAt: z.iso.datetime(),
});
export type AccountSession = z.infer<typeof accountSessionSchema>;

// POST account/setup (personal link, PIN if set) -> AccountSession. Without a login the
// username is required; on a reset link it must be left out (the name stays).
export const accountSetupRequestSchema = z.strictObject({
  username: accountUsernameSchema.optional(),
  password: accountPasswordSchema,
});

// POST account/logout (session) -> { ok }
export const accountLogoutResponseSchema = z.strictObject({ ok: z.literal(true) });

/** Shown on the portal. */
export const friendPortalAccountSchema = z.strictObject({
  username: accountUsernameSchema.nullable(),
  /** Built-in roles are named by the page in its language. */
  roleId: roleIdSchema.nullable(),
  role: roleNameSchema.nullable(),
  /** M45: own servers the account may connect (0: none). */
  servers: z.number().int().min(0).max(FRIEND_SERVERS_MAX),
});

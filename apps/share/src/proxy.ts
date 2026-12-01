import { z } from 'zod';
import {
  accountLoginRequestSchema,
  accountLogoutResponseSchema,
  accountSessionSchema,
  accountSetupRequestSchema,
  doorGuestOpenRequestSchema,
  doorGuestStateSchema,
  friendInviteRedeemSchema,
  inviteAcceptRequestSchema,
  inviteAcceptResponseSchema,
  inviteInfoSchema,
  friendCreateGameRequestSchema,
  friendCreateInfoSchema,
  friendGameKeySchema,
  friendMinecraftRequestSchema,
  friendOverviewResponseSchema,
  friendPortalSchema,
  friendServerEnrollRequestSchema,
  friendServerEnrollSchema,
  friendServerListSchema,
  friendServerRemoveRequestSchema,
  shareActionRequestSchema,
  shareCommandRequestSchema,
  shareCommandResponseSchema,
  shareConsoleBlocksResponseSchema,
  shareConsoleQuerySchema,
  shareConsoleResponseSchema,
  shareErrorResponseSchema,
  shareModpackResponseSchema,
  sharePinSchema,
  shareStatusResponseSchema,
  shareTokenSchema,
  shareWhitelistAskSchema,
  shareWhitelistRequestSchema,
  shareWishCreateSchema,
  shareWishesResponseSchema,
  shareWishModSearchQuerySchema,
  shareWishModSearchResponseSchema,
  shareWishVoteSchema,
  WORLD_DOWNLOAD_MAX_BYTES,
} from '@hz/shared';

export type ShareErrorBody = z.infer<typeof shareErrorResponseSchema>;

/** The only API routes of the gateway. Each maps to `${core}/api/share-gateway/<name>`. */
export interface ApiRoute {
  method: 'GET' | 'POST';
  name:
    | 'status'
    | 'action'
    | 'console'
    | 'whitelist'
    | 'whitelist-request'
    | 'world'
    | 'friend'
    | 'friend/minecraft'
    | 'wishes'
    | 'wishes/vote'
    | 'wishes/mods'
    | 'console/blocks'
    | 'modpack'
    | 'friend/portal'
    | 'friend/invite'
    | 'friend/create'
    | 'invite'
    | 'invite/accept'
    | 'door'
    | 'door/open'
    | 'account/login'
    | 'account/setup'
    | 'account/logout'
    | 'account/servers'
    | 'account/servers/remove';
  request?: z.ZodType;
  query?: z.ZodType;
  response: z.ZodType;
  /** Free-text fields (game output) get tailnet addresses masked instead of refused. */
  freeText: boolean;
  /** GET console polls have their own, larger budget; the guest door page a strict one. */
  budget: 'api' | 'poll' | 'door';
  /** M12: the answer is a file (world download), streamed through, never buffered. */
  download?: true;
  /**
   * M26: a friend-level call (overview, Minecraft name). It never takes X-Share-Game;
   * every other route forwards a valid X-Share-Game (the friend's game key).
   */
  friend?: true;
  /**
   * M39 Teil 2: the token is an invitation or a guest door link, not a friend or a share
   * link. These routes never take X-Share-Game or X-Share-Pin. M44 `none`: no token at
   * all (account login); an Authorization header is not forwarded.
   */
  token?: 'invite' | 'door' | 'none';
  /**
   * M45: the answer's `command` (the friend's server joins the tailnet) may name the
   * core's own tailnet host, and only that one. Everything else stays guarded.
   */
  hubCommand?: true;
}

export const API_ROUTES: readonly ApiRoute[] = [
  {
    method: 'GET',
    name: 'status',
    query: z.strictObject({}),
    response: shareStatusResponseSchema,
    freeText: false,
    budget: 'api',
  },
  {
    method: 'POST',
    name: 'action',
    request: shareActionRequestSchema,
    response: shareStatusResponseSchema,
    freeText: false,
    budget: 'api',
  },
  {
    method: 'GET',
    name: 'console',
    query: shareConsoleQuerySchema,
    response: shareConsoleResponseSchema,
    freeText: true,
    budget: 'poll',
  },
  {
    method: 'POST',
    name: 'console',
    request: shareCommandRequestSchema,
    response: shareCommandResponseSchema,
    freeText: true,
    budget: 'api',
  },
  {
    method: 'POST',
    name: 'whitelist',
    request: shareWhitelistRequestSchema,
    response: shareCommandResponseSchema,
    freeText: true,
    budget: 'api',
  },
  {
    method: 'POST',
    name: 'whitelist-request',
    request: shareWhitelistAskSchema,
    response: shareStatusResponseSchema,
    freeText: false,
    budget: 'api',
  },
  // M24 Wunschliste: the notes are friend text, shown as text only (freeText masks
  // tailnet addresses instead of refusing the answer).
  {
    method: 'GET',
    name: 'wishes',
    query: z.strictObject({}),
    response: shareWishesResponseSchema,
    freeText: true,
    budget: 'api',
  },
  {
    method: 'POST',
    name: 'wishes',
    request: shareWishCreateSchema,
    response: shareWishesResponseSchema,
    freeText: true,
    budget: 'api',
  },
  {
    method: 'POST',
    name: 'wishes/vote',
    request: shareWishVoteSchema,
    response: shareWishesResponseSchema,
    freeText: true,
    budget: 'api',
  },
  {
    method: 'GET',
    name: 'wishes/mods',
    query: shareWishModSearchQuerySchema,
    response: shareWishModSearchResponseSchema,
    freeText: true,
    budget: 'api',
  },
  // M27: building blocks of the restricted console and the friends' modpack info.
  {
    method: 'GET',
    name: 'console/blocks',
    query: z.strictObject({}),
    response: shareConsoleBlocksResponseSchema,
    freeText: false,
    budget: 'api',
  },
  {
    method: 'GET',
    name: 'modpack',
    query: z.strictObject({}),
    response: shareModpackResponseSchema,
    freeText: true,
    budget: 'api',
  },
  {
    method: 'GET',
    name: 'world',
    query: z.strictObject({}),
    // Only errors are JSON; a 200 is checked by checkDownloadHeaders.
    response: z.never(),
    freeText: false,
    budget: 'api',
    download: true,
  },
  // M26 friends: one link for several games.
  {
    method: 'GET',
    name: 'friend',
    query: z.strictObject({}),
    response: friendOverviewResponseSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  {
    method: 'POST',
    name: 'friend/minecraft',
    request: friendMinecraftRequestSchema,
    response: friendOverviewResponseSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  // M38 Freunde-Portal: everything of the friend in one answer (strict schema).
  {
    method: 'GET',
    name: 'friend/portal',
    query: z.strictObject({}),
    response: friendPortalSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  // M39 Teil 2: redeem an invitation on the portal (body: the invitation token).
  {
    method: 'POST',
    name: 'friend/invite',
    request: friendInviteRedeemSchema,
    response: friendPortalSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  // M26b: own game servers within the friend's quota (only ids and numbers from lists).
  {
    method: 'GET',
    name: 'friend/create',
    query: z.strictObject({}),
    response: friendCreateInfoSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  {
    method: 'POST',
    name: 'friend/create',
    request: friendCreateGameRequestSchema,
    response: friendCreateInfoSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  // M44 accounts: login (no token), password from the personal link, logout.
  {
    method: 'POST',
    name: 'account/login',
    request: accountLoginRequestSchema,
    response: accountSessionSchema,
    freeText: false,
    budget: 'api',
    token: 'none',
  },
  {
    method: 'POST',
    name: 'account/setup',
    request: accountSetupRequestSchema,
    response: accountSessionSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  {
    method: 'POST',
    name: 'account/logout',
    request: z.strictObject({}),
    response: accountLogoutResponseSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  // M45: own servers of an account.
  {
    method: 'GET',
    name: 'account/servers',
    query: z.strictObject({}),
    response: friendServerListSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  {
    method: 'POST',
    name: 'account/servers',
    request: friendServerEnrollRequestSchema,
    response: friendServerEnrollSchema,
    freeText: false,
    budget: 'api',
    friend: true,
    hubCommand: true,
  },
  {
    method: 'POST',
    name: 'account/servers/remove',
    request: friendServerRemoveRequestSchema,
    response: friendServerListSchema,
    freeText: false,
    budget: 'api',
    friend: true,
  },
  // M39 Teil 2: invitation page /s/e/<token>.
  {
    method: 'GET',
    name: 'invite',
    query: z.strictObject({}),
    response: inviteInfoSchema,
    freeText: false,
    budget: 'api',
    token: 'invite',
  },
  {
    method: 'POST',
    name: 'invite/accept',
    request: inviteAcceptRequestSchema,
    response: inviteAcceptResponseSchema,
    freeText: false,
    budget: 'api',
    token: 'invite',
  },
  // M39 Teil 2: the guest door page, the only door route through the gateway. No image,
  // no history, no settings: those stay in the tailnet.
  {
    method: 'GET',
    name: 'door',
    query: z.strictObject({}),
    response: doorGuestStateSchema,
    freeText: false,
    budget: 'door',
    token: 'door',
  },
  {
    method: 'POST',
    name: 'door/open',
    request: doorGuestOpenRequestSchema,
    response: doorGuestStateSchema,
    freeText: false,
    budget: 'door',
    token: 'door',
  },
];

/**
 * M26 `X-Share-Game`: undefined when absent, null when malformed (or more than one).
 * Only the grant key format; whether it belongs to the friend decides the core.
 */
export function shareGameFrom(header: string | string[] | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== 'string') return null;
  return friendGameKeySchema.safeParse(header).success ? header : null;
}

/** "<game name>-welt.tar.zst", nothing else may name the file. */
const DISPOSITION = /^attachment; filename="[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])-welt\.tar\.zst"$/;

/**
 * Headers of a world download from the core: exactly application/zstd, a size
 * within WORLD_DOWNLOAD_MAX_BYTES and our fixed file name. Null when anything
 * else comes back (then the gateway answers 502 and sends no byte).
 */
export function checkDownloadHeaders(h: {
  type: string | null;
  length: string | null;
  disposition: string | null;
}): { length: number; disposition: string } | null {
  if (h.type !== 'application/zstd') return null;
  if (h.length === null || !/^\d{1,15}$/.test(h.length)) return null;
  const length = Number(h.length);
  if (length < 1 || length > WORLD_DOWNLOAD_MAX_BYTES) return null;
  if (h.disposition === null || !DISPOSITION.test(h.disposition)) return null;
  return { length, disposition: h.disposition };
}

export function findRoute(method: string, pathname: string): ApiRoute | undefined {
  return API_ROUTES.find((r) => r.method === method && `/s/api/${r.name}` === pathname);
}

const AUTH = /^Share ([A-Za-z0-9_-]{43})$/;

/** Friend token from `Authorization: Share <token>`; null when missing or malformed. */
export function shareTokenFrom(header: string | undefined): string | null {
  const m = header === undefined ? null : AUTH.exec(header);
  const token = m?.[1];
  return token !== undefined && shareTokenSchema.safeParse(token).success ? token : null;
}

/** `X-Share-Pin`: undefined when absent, null when malformed. */
export function sharePinFrom(header: string | string[] | undefined): string | null | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== 'string') return null;
  return sharePinSchema.safeParse(header).success ? header : null;
}

// ---- internal data guard --------------------------------------------------------

/** Tailscale IPv4 (100.64.0.0/10), Tailscale IPv6 ULA, MagicDNS names. */
const INTERNAL = [
  /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
  /\bfd7a:115c:a1e0:[0-9a-f:]*/gi,
  /\b[a-z0-9.-]*\.ts\.net\b/gi,
];
export const INTERNAL_MASK = '[intern]';

export function containsInternal(s: string): boolean {
  return INTERNAL.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

function maskInternal(value: unknown): unknown {
  if (typeof value === 'string') {
    return INTERNAL.reduce((s, re) => s.replace(re, INTERNAL_MASK), value);
  }
  if (Array.isArray(value)) return value.map(maskInternal);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskInternal(v)]));
  }
  return value;
}

const HOST_RE = /^[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*\.ts\.net$/;

/**
 * M45: only `command` may name a tailnet host, and only the core's own (the server must
 * reach it). No tailnet IP, no other host, nothing internal in the other fields.
 */
function hubCommandOk(data: unknown, coreHost: string | undefined): boolean {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  const { command, ...rest } = data as Record<string, unknown>;
  if (typeof command !== 'string' || containsInternal(JSON.stringify(rest))) return false;
  if (coreHost === undefined || !HOST_RE.test(coreHost)) return !containsInternal(command);
  const hosts = command.match(/[a-z0-9.-]*\.ts\.net\b/gi) ?? [];
  if (hosts.some((h) => h.toLowerCase() !== coreHost)) return false;
  return !containsInternal(command.replace(/[a-z0-9.-]*\.ts\.net\b/gi, ''));
}

/** Statuses the core may answer with; anything else becomes 502. */
const ERROR_STATUS = new Set([400, 401, 403, 404, 409, 410, 423, 429, 503]);

export type CoreOutcome =
  | { kind: 'ok'; status: 200; body: unknown }
  | { kind: 'error'; status: number; body: ShareErrorBody }
  | { kind: 'bad' };

/**
 * Checks a core answer against the strict shared schemas. Strict objects refuse any
 * extra field (serverId, containerId ...). Structured answers (status) that contain a
 * tailnet address are refused; game output (console, command output) gets such
 * addresses masked, because game logs are free text.
 */
export function checkCoreAnswer(
  route: ApiRoute,
  status: number,
  json: unknown,
  coreHost?: string,
): CoreOutcome {
  if (status === 200) {
    const parsed = route.response.safeParse(json);
    if (!parsed.success) return { kind: 'bad' };
    if (route.freeText) return { kind: 'ok', status: 200, body: maskInternal(parsed.data) };
    if (route.hubCommand) {
      return hubCommandOk(parsed.data, coreHost)
        ? { kind: 'ok', status: 200, body: parsed.data }
        : { kind: 'bad' };
    }
    if (containsInternal(JSON.stringify(parsed.data))) return { kind: 'bad' };
    return { kind: 'ok', status: 200, body: parsed.data };
  }
  if (!ERROR_STATUS.has(status)) return { kind: 'bad' };
  const parsed = shareErrorResponseSchema.safeParse(json);
  if (!parsed.success) return { kind: 'bad' };
  return { kind: 'error', status, body: parsed.data };
}

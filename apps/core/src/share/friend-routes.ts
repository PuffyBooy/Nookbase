import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import { extname, join, sep } from 'node:path';
import type {
  FastifyError,
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import fastifyRateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import {
  accountLoginRequestSchema,
  accountLogoutResponseSchema,
  accountSessionSchema,
  accountSetupRequestSchema,
  friendServerEnrollRequestSchema,
  friendServerEnrollSchema,
  friendServerListSchema,
  friendServerRemoveRequestSchema,
  FRIEND_GAME_HEADER,
  friendCreateGameRequestSchema,
  friendCreateInfoSchema,
  friendMinecraftRequestSchema,
  friendOverviewResponseSchema,
  friendPortalSchema,
  shareActionRequestSchema,
  shareCommandRequestSchema,
  shareCommandResponseSchema,
  shareConsoleQuerySchema,
  shareConsoleBlocksResponseSchema,
  shareConsoleResponseSchema,
  shareErrorResponseSchema,
  sharePrintParamsSchema,
  sharePrintStatusSchema,
  sharePrintUploadQuerySchema,
  shareModpackResponseSchema,
  shareStatusResponseSchema,
  shareWhitelistAskSchema,
  shareWhitelistRequestSchema,
  shareWishCreateSchema,
  shareWishesResponseSchema,
  shareWishModSearchQuerySchema,
  shareWishModSearchResponseSchema,
  shareWishVoteSchema,
} from '@hz/shared';
import { originAllowed } from '../auth/guard.js';
import { FailureLimiter, loginLimits } from '../auth/rate-limit.js';
import type { Clock } from '../clock.js';
import { sendError } from '../http/errors.js';
import type { PrintJobService } from '../printer/jobs.js';
import type { AccountService } from './accounts.js';
import type { FriendCreateService } from './friend-create.js';
import type { FriendServerService } from './friend-servers.js';
import type { FriendService } from './friends.js';
import { WindowLimiter } from './limits.js';
import { inviteApi } from './invite-api.js';
import type { InviteService } from './invites.js';
import type { FriendPortalService } from './portal.js';
import {
  ResponseShapeError,
  SHARE_CONSOLE_IP_LIMIT,
  SHARE_CONSOLE_TOKEN_LIMIT,
  SHARE_IP_LIMIT,
  SHARE_LIMIT_WINDOW_MS,
  SHARE_TOKEN_LIMIT,
  ShareError,
  shareErrorOf,
  shareTokenHash,
  strictOut,
  type ShareContext,
  type ShareService,
  type ShareVia,
} from './service.js';

const shareEmptyQuerySchema = z.strictObject({});
/** Outer per-IP limit of the friend API per minute (the finer budgets are 10 + 30). */
const SHARE_OUTER_IP_LIMIT = 600;

/** Strict CSP for the share page: own files only, no inline code, no framing. */
export const SHARE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const UI_MISSING =
  'Die Freigabe-Seite ist gerade nicht verfügbar. Bitte später noch einmal versuchen.';
const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

declare module 'fastify' {
  interface FastifyRequest {
    /** Friend IP reported by the gateway (X-Share-Client-Ip), set by the gateway hook. */
    shareClientIp?: string;
  }
}

function header(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return typeof v === 'string' ? v : undefined;
}

function sendShareError(reply: FastifyReply, err: ShareError): FastifyReply {
  const body = shareErrorResponseSchema.parse({ ok: false, error: err.code, ...err.extra });
  if (err.extra.retryAfter !== undefined) {
    void reply.header('retry-after', String(err.extra.retryAfter));
  }
  return reply.code(err.status).send(body);
}

/** Friend API errors use only the share error codes and never echo input. */
function shareErrorHandler(
  err: FastifyError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (err instanceof ShareError) return sendShareError(reply, err);
  if (err instanceof z.ZodError) return sendShareError(reply, new ShareError(400, 'invalid_input'));
  if (err instanceof ResponseShapeError) {
    request.log.error({ err: { name: err.name } }, 'share response refused');
    return sendShareError(reply, new ShareError(503, 'unavailable'));
  }
  const status = 'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : 500;
  if (status >= 400 && status < 500) {
    return sendShareError(reply, new ShareError(400, 'invalid_input'));
  }
  const mapped = shareErrorOf(err);
  if (mapped.status >= 500) {
    request.log.error({ err: { name: err.name, stack: err.stack } }, 'share request failed');
  }
  return sendShareError(reply, mapped);
}

interface FriendApiOptions {
  shares: ShareService;
  /** M26: friends with one link for several games (header X-Share-Game). */
  friends: FriendService;
  now: Clock;
  via: ShareVia;
  /** Friend's share token from the request (header), or undefined. */
  token: (request: FastifyRequest) => string | undefined;
  /** Friend's IP. */
  ip: (request: FastifyRequest) => string;
  /** M30 friends' print jobs (right `print`). */
  printJobs?: PrintJobService;
  /** M38 Freunde-Portal (GET friend/portal). */
  portal?: FriendPortalService;
  /** M39 Teil 2: invitations, own print access, guest door link. */
  invites?: InviteService;
  /** M26b: friends create own game servers (GET/POST friend/create). */
  friendCreate?: FriendCreateService;
  /** M44: login, password setup and logout of accounts. */
  accounts?: AccountService;
  /** M45: own servers of an account. */
  friendServers?: FriendServerService;
}

/** M44: login tries per IP and 15 minutes (on top of the per-account lock). */
export const ACCOUNT_LOGIN_IP_LIMIT = 10;
const ACCOUNT_LOGIN_WINDOW_MS = 15 * 60_000;

/**
 * status, action, console (GET/POST), whitelist. Same handlers for the
 * tailnet (`/s/api`) and the gateway (`/api/share-gateway`). Order per request:
 * rate limit per IP, rate limit per token, token/state/PIN, permission, action.
 */
async function friendApi(app: FastifyInstance, o: FriendApiOptions): Promise<void> {
  // Coarse outer limit per friend IP (above the finer budgets below), so every
  // route of this API, including the M12 world download, is rate limited.
  await app.register(fastifyRateLimit, {
    max: SHARE_OUTER_IP_LIMIT,
    timeWindow: SHARE_LIMIT_WINDOW_MS,
    hook: 'preHandler',
    keyGenerator: (request) => o.ip(request),
    errorResponseBuilder: (_request, ctx) => ({
      statusCode: 429,
      ok: false,
      error: 'rate_limited',
      retryAfter: Math.max(1, Math.ceil(ctx.ttl / 1000)),
    }),
    addHeaders: {
      'x-ratelimit-limit': false,
      'x-ratelimit-remaining': false,
      'x-ratelimit-reset': false,
      'retry-after': true,
    },
  });
  // Two budgets like the gateway: API calls, and GET console polls.
  const limits = {
    api: {
      ip: new WindowLimiter(SHARE_IP_LIMIT, SHARE_LIMIT_WINDOW_MS, o.now),
      token: new WindowLimiter(SHARE_TOKEN_LIMIT, SHARE_LIMIT_WINDOW_MS, o.now),
    },
    poll: {
      ip: new WindowLimiter(SHARE_CONSOLE_IP_LIMIT, SHARE_LIMIT_WINDOW_MS, o.now),
      token: new WindowLimiter(SHARE_CONSOLE_TOKEN_LIMIT, SHARE_LIMIT_WINDOW_MS, o.now),
    },
  };

  const ctxOf = async (
    request: FastifyRequest,
    budget: 'api' | 'poll' = 'api',
  ): Promise<ShareContext> => {
    const ip = o.ip(request);
    const l = limits[budget];
    const waitIp = l.ip.hit(ip);
    if (waitIp !== null) throw new ShareError(429, 'rate_limited', { retryAfter: waitIp });
    const token = o.token(request);
    if (token !== undefined && token !== '') {
      const waitToken = l.token.hit(shareTokenHash(token));
      if (waitToken !== null) throw new ShareError(429, 'rate_limited', { retryAfter: waitToken });
    }
    const pin = header(request, 'x-share-pin');
    // M26: a friend's game call names the game by its grant key.
    const game = header(request, FRIEND_GAME_HEADER);
    if (game !== undefined) return o.friends.gameContext(token, pin, ip, o.via, game);
    return o.shares.authenticate(token, pin, ip, o.via);
  };

  /** M26: friend-level calls (overview, Minecraft name); same limits as the game API. */
  const friendOf = async (request: FastifyRequest) => {
    const ip = o.ip(request);
    const waitIp = limits.api.ip.hit(ip);
    if (waitIp !== null) throw new ShareError(429, 'rate_limited', { retryAfter: waitIp });
    const token = o.token(request);
    if (token !== undefined && token !== '') {
      const waitToken = limits.api.token.hit(shareTokenHash(token));
      if (waitToken !== null) throw new ShareError(429, 'rate_limited', { retryAfter: waitToken });
    }
    if (header(request, FRIEND_GAME_HEADER) !== undefined) {
      throw new ShareError(400, 'invalid_input');
    }
    const friend = await o.friends.authenticate(token, header(request, 'x-share-pin'), ip, o.via);
    return { friend, ip };
  };

  app.get('/friend', async (request) => {
    shareEmptyQuerySchema.parse(request.query ?? {});
    const { friend, ip } = await friendOf(request);
    return strictOut(friendOverviewResponseSchema, o.friends.overview(friend, ip, o.via));
  });

  app.post('/friend/minecraft', async (request) => {
    const { friend, ip } = await friendOf(request);
    const { player } = friendMinecraftRequestSchema.parse(request.body);
    return strictOut(
      friendOverviewResponseSchema,
      await o.friends.setMinecraft(friend, player, ip, o.via),
    );
  });

  // M38: everything of the friend on one page (games, print jobs, shared things).
  const portal = o.portal;
  if (portal) {
    app.get('/friend/portal', async (request) => {
      shareEmptyQuerySchema.parse(request.query ?? {});
      const { friend, ip } = await friendOf(request);
      return strictOut(friendPortalSchema, portal.portal(friend, ip, o.via));
    });
  }

  // M26b: own game servers within the friend's quota (404 without quota).
  const fc = o.friendCreate;
  if (fc) {
    app.get('/friend/create', async (request) => {
      shareEmptyQuerySchema.parse(request.query ?? {});
      const { friend } = await friendOf(request);
      return strictOut(friendCreateInfoSchema, fc.info(friend));
    });
    app.post('/friend/create', async (request) => {
      const { friend, ip } = await friendOf(request);
      const body = friendCreateGameRequestSchema.parse(request.body);
      return strictOut(friendCreateInfoSchema, await fc.request(friend, body, ip, o.via));
    });
  }

  // M44: accounts. Login needs no token; setup takes the personal link (and its PIN).
  const accounts = o.accounts;
  if (accounts) {
    const loginLimit = new WindowLimiter(ACCOUNT_LOGIN_IP_LIMIT, ACCOUNT_LOGIN_WINDOW_MS, o.now);
    app.post('/account/login', async (request) => {
      const ip = o.ip(request);
      const waitIp = limits.api.ip.hit(ip) ?? loginLimit.hit(ip);
      if (waitIp !== null) throw new ShareError(429, 'rate_limited', { retryAfter: waitIp });
      if (header(request, FRIEND_GAME_HEADER) !== undefined) {
        throw new ShareError(400, 'invalid_input');
      }
      const parsed = accountLoginRequestSchema.safeParse(request.body);
      // A malformed name is a failed login like an unknown one (no hint which it was).
      if (!parsed.success) throw new ShareError(401, 'login_failed');
      const { username, password } = parsed.data;
      return strictOut(accountSessionSchema, await accounts.login(username, password, ip, o.via));
    });
    app.post('/account/setup', async (request) => {
      const ip = o.ip(request);
      const waitIp = limits.api.ip.hit(ip) ?? loginLimit.hit(ip);
      if (waitIp !== null) throw new ShareError(429, 'rate_limited', { retryAfter: waitIp });
      if (header(request, FRIEND_GAME_HEADER) !== undefined) {
        throw new ShareError(400, 'invalid_input');
      }
      const body = accountSetupRequestSchema.parse(request.body);
      const friend = await o.friends.authenticateLink(
        o.token(request),
        header(request, 'x-share-pin'),
        ip,
        o.via,
      );
      return strictOut(accountSessionSchema, await accounts.setup(friend, body, ip, o.via));
    });
    app.post('/account/logout', async (request) => {
      const { friend } = await friendOf(request);
      const token = o.token(request);
      // Only a session ends here; a personal link stays as it is.
      if (token !== undefined && accounts.sessionFriend(token) === friend.id) {
        accounts.logout(token);
      }
      return strictOut(accountLogoutResponseSchema, { ok: true });
    });
  }

  // M45: own servers of an account (list, add with a one-time command, remove).
  const fs = o.friendServers;
  if (fs) {
    app.get('/account/servers', async (request) => {
      shareEmptyQuerySchema.parse(request.query ?? {});
      const { friend } = await friendOf(request);
      return strictOut(friendServerListSchema, fs.list(friend));
    });
    app.post('/account/servers', async (request) => {
      const { friend, ip } = await friendOf(request);
      const { name } = friendServerEnrollRequestSchema.parse(request.body);
      return strictOut(friendServerEnrollSchema, await fs.enroll(friend, name, ip, o.via));
    });
    app.post('/account/servers/remove', async (request) => {
      const { friend, ip } = await friendOf(request);
      const { id } = friendServerRemoveRequestSchema.parse(request.body);
      return strictOut(friendServerListSchema, fs.remove(friend, id, ip, o.via));
    });
  }

  // M39 Teil 2: invitations, the friend's own print access and the guest door link.
  if (o.invites && portal) {
    await inviteApi(app, {
      invites: o.invites,
      portal,
      now: o.now,
      via: o.via,
      token: o.token,
      ip: o.ip,
      friendOf,
      printJobs: o.printJobs,
    });
  }

  app.get('/status', async (request) => {
    const ctx = await ctxOf(request);
    return strictOut(shareStatusResponseSchema, o.shares.status(ctx));
  });

  app.post('/action', async (request) => {
    const ctx = await ctxOf(request);
    const { action } = shareActionRequestSchema.parse(request.body);
    return strictOut(shareStatusResponseSchema, await o.shares.action(ctx, action));
  });

  app.get('/console', async (request) => {
    const ctx = await ctxOf(request, 'poll');
    const { after } = shareConsoleQuerySchema.parse(request.query ?? {});
    return strictOut(shareConsoleResponseSchema, o.shares.console(ctx, after));
  });

  app.post('/console', async (request) => {
    const ctx = await ctxOf(request);
    const { command } = shareCommandRequestSchema.parse(request.body);
    return strictOut(shareCommandResponseSchema, await o.shares.command(ctx, command));
  });

  app.post('/whitelist', async (request) => {
    const ctx = await ctxOf(request);
    const { op, player } = shareWhitelistRequestSchema.parse(request.body);
    return strictOut(shareCommandResponseSchema, await o.shares.whitelist(ctx, op, player));
  });

  // M12: whitelist request (the admin approves after a push).
  app.post('/whitelist-request', async (request) => {
    const ctx = await ctxOf(request);
    const { player } = shareWhitelistAskSchema.parse(request.body);
    return strictOut(shareStatusResponseSchema, o.shares.whitelistAsk(ctx, player));
  });

  // M12: world download, streamed (never buffered) from game.export.
  app.get('/world', async (request, reply) => {
    const ctx = await ctxOf(request);
    shareEmptyQuerySchema.parse(request.query ?? {});
    const dl = await o.shares.world(ctx);
    reply.raw.once('close', () => {
      if (!dl.stream.writableFinished) dl.stream.destroy();
    });
    return reply
      .code(200)
      .header('content-type', 'application/zstd')
      .header('content-disposition', `attachment; filename="${dl.fileName}"`)
      .header('content-length', String(dl.bytes))
      .header('x-content-type-options', 'nosniff')
      .send(dl.stream);
  });

  // M30: print jobs (right `print`). The file waits in the core until the admin approves.
  const jobs = o.printJobs;
  if (jobs) {
    app.addContentTypeParser('application/octet-stream', (_request, payload, done) => {
      done(null, payload);
    });
    app.get('/print', async (request) => {
      const ctx = await ctxOf(request);
      shareEmptyQuerySchema.parse(request.query ?? {});
      o.shares.require(ctx, ['print'], 'print');
      return strictOut(sharePrintStatusSchema, jobs.friendStatus(ctx.link));
    });
    app.post('/print', async (request, reply) => {
      const ctx = await ctxOf(request);
      o.shares.require(ctx, ['print'], 'print');
      const { name } = sharePrintUploadQuerySchema.parse(request.query ?? {});
      if (request.headers['content-type'] !== 'application/octet-stream') {
        throw new ShareError(400, 'invalid_input');
      }
      const declared = Number(request.headers['content-length']);
      const job = await jobs.submit(ctx.link, name, declared, request.body as Readable);
      o.shares.record(ctx, 'print_request', name, {
        action: 'share.print_request',
        details: { job: job.id, file: name, bytes: job.bytes },
      });
      return reply.code(201).send(strictOut(sharePrintStatusSchema, jobs.friendStatus(ctx.link)));
    });
    app.delete('/print/:jobId', async (request) => {
      const ctx = await ctxOf(request);
      o.shares.require(ctx, ['print'], 'print');
      const { jobId } = sharePrintParamsSchema.parse(request.params);
      await jobs.withdraw(ctx.link, jobId);
      o.shares.record(ctx, 'print_withdraw', null, {
        action: 'share.print_withdraw',
        details: { job: jobId },
      });
      return strictOut(sharePrintStatusSchema, jobs.friendStatus(ctx.link));
    });
  }
  // M24 Wunschliste (right wish). The friend's text is stored as data and only
  // ever rendered as text.
  app.get('/wishes', async (request) => {
    const ctx = await ctxOf(request);
    shareEmptyQuerySchema.parse(request.query ?? {});
    return strictOut(shareWishesResponseSchema, o.shares.wishes(ctx));
  });

  app.post('/wishes', async (request) => {
    const ctx = await ctxOf(request);
    const { target, note } = shareWishCreateSchema.parse(request.body);
    return strictOut(shareWishesResponseSchema, await o.shares.wishCreate(ctx, target, note));
  });

  app.post('/wishes/vote', async (request) => {
    const ctx = await ctxOf(request);
    const { id } = shareWishVoteSchema.parse(request.body);
    return strictOut(shareWishesResponseSchema, o.shares.wishVote(ctx, id));
  });

  app.get('/wishes/mods', async (request) => {
    const ctx = await ctxOf(request);
    const { q } = shareWishModSearchQuerySchema.parse(request.query ?? {});
    return strictOut(shareWishModSearchResponseSchema, await o.shares.wishModSearch(ctx, q));
  });

  // M27: building blocks of the restricted console (right `console`).
  app.get('/console/blocks', async (request) => {
    const ctx = await ctxOf(request);
    shareEmptyQuerySchema.parse(request.query ?? {});
    return strictOut(shareConsoleBlocksResponseSchema, o.shares.consoleBlocks(ctx));
  });

  // M27: the modpack friends need on their side (name, version, Modrinth link).
  app.get('/modpack', async (request) => {
    const ctx = await ctxOf(request);
    shareEmptyQuerySchema.parse(request.query ?? {});
    return strictOut(shareModpackResponseSchema, o.shares.modpack(ctx));
  });

  // Nothing else exists under this API.
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/*',
    handler: async () => {
      throw new ShareError(404, 'not_found');
    },
  });
}

export interface ShareTailnetOptions {
  shares: ShareService;
  friends: FriendService;
  now: Clock;
  baseUrl: string | undefined;
  /** Directory of the built share UI (index.html, assets/). */
  uiDir: string;
  printJobs?: PrintJobService;
  portal?: FriendPortalService;
  invites?: InviteService;
  friendCreate?: FriendCreateService;
  accounts?: AccountService;
  friendServers?: FriendServerService;
}

function shareTokenFromAuthorization(request: FastifyRequest): string | undefined {
  const auth = header(request, 'authorization');
  const m = auth === undefined ? null : /^Share ([^\s]+)$/.exec(auth);
  return m?.[1];
}

/**
 * Tailnet share page and API (prefix `/s`): no admin session. The page path
 * contains the token, so these responses are never cached, never indexed and
 * send no Referer; the logger redacts `/s/<token>` (app.ts).
 */
export const shareTailnetRoutes: FastifyPluginAsync<ShareTailnetOptions> = async (app, o) => {
  app.setErrorHandler(shareErrorHandler);
  app.addHook('onSend', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    void reply.header('referrer-policy', 'no-referrer');
    void reply.header('x-robots-tag', 'noindex, nofollow');
    void reply.header('content-security-policy', SHARE_CSP);
  });

  await app.register(
    async (api) => {
      api.setErrorHandler(shareErrorHandler);
      // The token travels in a header, so CSRF needs no cookie defence; still,
      // a browser POST from another origin is refused.
      api.addHook('onRequest', async (request) => {
        if (request.method !== 'POST' && request.method !== 'DELETE') return;
        if (request.headers.origin === undefined) return;
        if (!originAllowed(request, o.baseUrl)) throw new ShareError(403, 'forbidden');
      });
      await friendApi(api, {
        shares: o.shares,
        friends: o.friends,
        now: o.now,
        via: 'tailnet',
        token: shareTokenFromAuthorization,
        ip: (request) => request.ip,
        ...(o.printJobs ? { printJobs: o.printJobs } : {}),
        ...(o.portal ? { portal: o.portal } : {}),
        ...(o.invites ? { invites: o.invites } : {}),
        ...(o.friendCreate ? { friendCreate: o.friendCreate } : {}),
        ...(o.accounts ? { accounts: o.accounts } : {}),
        ...(o.friendServers ? { friendServers: o.friendServers } : {}),
        ...(o.friendServers ? { friendServers: o.friendServers } : {}),
      });
    },
    { prefix: '/api' },
  );

  const uiRoot = (): string | null => {
    try {
      return existsSync(join(o.uiDir, 'index.html')) ? realpathSync(o.uiDir) : null;
    } catch {
      return null;
    }
  };
  const missing = (reply: FastifyReply) =>
    reply.code(503).type('text/plain; charset=utf-8').send(UI_MISSING);

  app.get('/assets/*', async (request, reply) => {
    const name = (request.params as Record<string, string | undefined>)['*'] ?? '';
    const root = uiRoot();
    if (root === null) return missing(reply);
    if (!ASSET_RE.test(name)) return reply.code(404).type('text/plain').send('Nicht gefunden');
    const assets = join(root, 'assets');
    let file: string;
    try {
      file = realpathSync(join(assets, name));
    } catch {
      return reply.code(404).type('text/plain').send('Nicht gefunden');
    }
    if (!file.startsWith(assets + sep) || !statSync(file).isFile()) {
      return reply.code(404).type('text/plain').send('Nicht gefunden');
    }
    const type = TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    return reply.type(type).header('x-content-type-options', 'nosniff').send(readFileSync(file));
  });

  // M39 Teil 2: the guest door page (door.html) and the invitation page. Both are read
  // once at start (they ship with the image), so these public handlers touch no files.
  const startRoot = uiRoot();
  const readPage = (name: string): Buffer | null => {
    if (startRoot === null) return null;
    try {
      return readFileSync(join(startRoot, name));
    } catch {
      return null;
    }
  };
  const doorPage = readPage('door.html');
  const invitePage = readPage('index.html');
  app.get('/d/:token', async (_request, reply) => {
    if (doorPage === null) return missing(reply);
    return reply.type('text/html; charset=utf-8').send(doorPage);
  });
  app.get('/e/:token', async (_request, reply) => {
    if (invitePage === null) return missing(reply);
    return reply.type('text/html; charset=utf-8').send(invitePage);
  });

  // Same page for every token: the page itself never says whether a link exists.
  app.get('/:token', async (_request, reply) => {
    const root = uiRoot();
    if (root === null) return missing(reply);
    return reply.type('text/html; charset=utf-8').send(readFileSync(join(root, 'index.html')));
  });
};

export interface ShareGatewayOptions {
  shares: ShareService;
  friends: FriendService;
  now: Clock;
  printJobs?: PrintJobService;
  portal?: FriendPortalService;
  invites?: InviteService;
  friendCreate?: FriendCreateService;
  accounts?: AccountService;
  friendServers?: FriendServerService;
}

function bearer(request: FastifyRequest): string | undefined {
  const auth = header(request, 'authorization');
  const m = auth === undefined ? null : /^Bearer ([^\s]+)$/.exec(auth);
  return m?.[1];
}

/**
 * Gateway API (prefix `/api/share-gateway`): only with the gateway token, only
 * while the gateway is on, friend IP from `X-Share-Client-Ip`. Nothing else
 * is reachable with the gateway token.
 */
export const shareGatewayRoutes: FastifyPluginAsync<ShareGatewayOptions> = async (app, o) => {
  const failures = new FailureLimiter(loginLimits, o.now);
  app.setErrorHandler(shareErrorHandler);
  app.addHook('onRequest', async (request, reply) => {
    const token = bearer(request);
    if (token === undefined) return sendError(reply, 401, 'unauthorized');
    // Only wrong tokens count, so guessing is slowed down (5 per 15 min, then longer).
    const limited = failures.check(request.ip);
    if (limited.blocked) return sendError(reply, 429, 'rate_limited', limited.retryAfter);
    if (!o.shares.gatewayTokenOk(token)) {
      failures.fail(request.ip);
      return sendError(reply, 401, 'unauthorized');
    }
    if (!o.shares.gatewayEnabled())
      return sendShareError(reply, new ShareError(503, 'unavailable'));
    o.shares.touchGateway();
    const ip = header(request, 'x-share-client-ip')?.trim() ?? '';
    if (ip.length > 64 || isIP(ip) === 0) {
      return sendShareError(reply, new ShareError(400, 'invalid_input'));
    }
    request.shareClientIp = ip;
    return undefined;
  });
  await friendApi(app, {
    shares: o.shares,
    friends: o.friends,
    now: o.now,
    via: 'gateway',
    token: (request) => header(request, 'x-share-token'),
    ip: (request) => request.shareClientIp ?? request.ip,
    ...(o.printJobs ? { printJobs: o.printJobs } : {}),
    ...(o.portal ? { portal: o.portal } : {}),
    ...(o.invites ? { invites: o.invites } : {}),
    ...(o.friendCreate ? { friendCreate: o.friendCreate } : {}),
    ...(o.accounts ? { accounts: o.accounts } : {}),
  });
};

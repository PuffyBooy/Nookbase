import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import type {
  FastifyError,
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { z } from 'zod';
import {
  FILE_REQUEST_AUTH,
  FILE_REQUEST_NAME_HEADER,
  FILE_REQUEST_SIZE_HEADER,
  fileRequestGuestErrorSchema,
  fileRequestGuestInfoSchema,
  fileRequestUploadResponseSchema,
} from '@hz/shared';
import { originAllowed } from '../auth/guard.js';
import { FailureLimiter, loginLimits } from '../auth/rate-limit.js';
import type { Clock } from '../clock.js';
import { sendError } from '../http/errors.js';
import { SHARE_CSP } from '../share/friend-routes.js';
import type { ShareService } from '../share/service.js';
import { FileRequestError, type FileRequestService } from './service.js';

const emptyQuery = z.strictObject({});

function header(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return typeof v === 'string' ? v : undefined;
}

function uploadToken(request: FastifyRequest): string | undefined {
  const m = FILE_REQUEST_AUTH.exec(header(request, 'authorization') ?? '');
  return m?.[1];
}

function sendGuestError(reply: FastifyReply, err: FileRequestError): FastifyReply {
  const body = fileRequestGuestErrorSchema.parse({
    ok: false,
    error: err.code,
    ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}),
  });
  if (err.retryAfter !== undefined) void reply.header('retry-after', String(err.retryAfter));
  // The request body may still be coming: never keep such a connection.
  if (err.status === 413 || err.status === 411) void reply.header('connection', 'close');
  return reply.code(err.status).send(body);
}

/** Guest errors use only the fixed codes and never echo input. */
function guestErrorHandler(
  err: FastifyError | Error,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (err instanceof FileRequestError) return sendGuestError(reply, err);
  if (err instanceof z.ZodError)
    return sendGuestError(reply, new FileRequestError(400, 'invalid_input'));
  const status = 'statusCode' in err && typeof err.statusCode === 'number' ? err.statusCode : 500;
  if (status >= 400 && status < 500) {
    return sendGuestError(reply, new FileRequestError(400, 'invalid_input'));
  }
  request.log.error({ err: { name: err.name } }, 'file request failed');
  return sendGuestError(reply, new FileRequestError(503, 'unavailable'));
}

interface GuestApiOptions {
  files: FileRequestService;
  via: 'tailnet' | 'gateway';
  ip: (request: FastifyRequest) => string;
  token: (request: FastifyRequest) => string | undefined;
}

/**
 * GET  <prefix>         -> label, allowed extensions, max size, expiry, uploads left
 * POST <prefix>/upload  -> raw body (application/octet-stream), streamed, never parsed
 * The token comes in `Authorization: Upload <token>`, never in the URL of the API.
 */
async function guestApi(app: FastifyInstance, o: GuestApiOptions): Promise<void> {
  app.setErrorHandler(guestErrorHandler);
  // The body is the file: hand the raw stream to the handler (the service counts the
  // bytes and stops at the link's limit; Fastify's bodyLimit does not apply here).
  app.addContentTypeParser('application/octet-stream', (_request, _payload, done) => {
    done(null, undefined);
  });

  app.get('/', async (request) => {
    emptyQuery.parse(request.query ?? {});
    return fileRequestGuestInfoSchema.parse(o.files.info(o.token(request), o.ip(request)));
  });

  app.post('/upload', async (request, reply) => {
    emptyQuery.parse(request.query ?? {});
    const result = await o.files.upload({
      token: o.token(request),
      ip: o.ip(request),
      via: o.via,
      name: header(request, FILE_REQUEST_NAME_HEADER),
      size: header(request, FILE_REQUEST_SIZE_HEADER),
      contentLength: header(request, 'content-length'),
      contentType: header(request, 'content-type'),
      body: request.raw,
    });
    return reply.code(201).send(fileRequestUploadResponseSchema.parse({ ok: true, ...result }));
  });

  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/*',
    handler: async () => {
      throw new FileRequestError(404, 'not_found');
    },
  });
}

export interface FileRequestGatewayOptions {
  files: FileRequestService;
  shares: ShareService;
  now: Clock;
  /** Module `filerequest` on; checked after the gateway token so callers without it get 401. */
  enabled: () => boolean;
}

function bearer(request: FastifyRequest): string | undefined {
  const m = /^Bearer ([^\s]+)$/.exec(header(request, 'authorization') ?? '');
  return m?.[1];
}

/**
 * Gateway side (prefix `/api/share-gateway/file-request`), same rules as the M26 gateway
 * API: only with the gateway token, only while the gateway is on, guest IP from
 * `X-Share-Client-Ip`. The guest's token travels in `X-Upload-Token`.
 */
export const fileRequestGatewayRoutes: FastifyPluginAsync<FileRequestGatewayOptions> = async (
  app,
  o,
) => {
  const failures = new FailureLimiter(loginLimits, o.now);
  app.addHook('onRequest', async (request, reply) => {
    const token = bearer(request);
    if (token === undefined) return sendError(reply, 401, 'unauthorized');
    const limited = failures.check(request.ip);
    if (limited.blocked) return sendError(reply, 429, 'rate_limited', limited.retryAfter);
    if (!o.shares.gatewayTokenOk(token)) {
      failures.fail(request.ip);
      return sendError(reply, 401, 'unauthorized');
    }
    if (!o.enabled()) return sendGuestError(reply, new FileRequestError(404, 'not_found'));
    if (!o.shares.gatewayEnabled()) {
      return sendGuestError(reply, new FileRequestError(503, 'unavailable'));
    }
    o.shares.touchGateway();
    const ip = header(request, 'x-share-client-ip')?.trim() ?? '';
    if (ip.length > 64 || isIP(ip) === 0) {
      return sendGuestError(reply, new FileRequestError(400, 'invalid_input'));
    }
    request.shareClientIp = ip;
    return undefined;
  });
  await guestApi(app, {
    files: o.files,
    via: 'gateway',
    ip: (request) => request.shareClientIp ?? request.ip,
    // The gateway forwards the guest's token in its own header.
    token: (request) => header(request, 'x-upload-token'),
  });
};

export interface FileRequestTailnetOptions {
  files: FileRequestService;
  now: Clock;
  baseUrl: string | undefined;
  /** Built share UI (upload.html, assets/ are served by the share routes). */
  uiDir: string;
}

const UI_MISSING =
  'Die Upload-Seite ist gerade nicht verfügbar. Bitte später noch einmal versuchen.';

/**
 * Tailnet side (prefix `/s`): the upload page `/s/u/<token>` (same page for every
 * token, it never says whether a link exists) and the guest API under
 * `/s/api/file-request`. No admin session; the logger redacts `/s/<anything>`.
 */
export const fileRequestTailnetRoutes: FastifyPluginAsync<FileRequestTailnetOptions> = async (
  app,
  o,
) => {
  app.addHook('onSend', async (_request, reply) => {
    void reply.header('cache-control', 'no-store');
    void reply.header('referrer-policy', 'no-referrer');
    void reply.header('x-robots-tag', 'noindex, nofollow');
    void reply.header('content-security-policy', SHARE_CSP);
  });

  await app.register(
    async (api) => {
      // The token travels in a header (no cookie, so no CSRF); still, a browser POST from
      // another origin is refused.
      api.addHook('onRequest', async (request) => {
        if (request.method !== 'POST' || request.headers.origin === undefined) return;
        if (!originAllowed(request, o.baseUrl)) throw new FileRequestError(403, 'invalid_input');
      });
      await guestApi(api, {
        files: o.files,
        via: 'tailnet',
        ip: (request) => request.ip,
        token: uploadToken,
      });
    },
    { prefix: '/api/file-request' },
  );

  // Read once at start: the page is part of the image, and the handler stays free of
  // file system access.
  let page: Buffer | null = null;
  try {
    page = readFileSync(join(o.uiDir, 'upload.html'));
  } catch {
    page = null;
  }
  app.get('/u/:token', async (_request, reply) => {
    if (page === null) return reply.code(503).type('text/plain; charset=utf-8').send(UI_MISSING);
    return reply.type('text/html; charset=utf-8').send(page);
  });
};

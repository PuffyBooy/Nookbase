import { createHash } from 'node:crypto';
import type http from 'node:http';
import { Readable, Transform } from 'node:stream';
import {
  FILE_REQUEST_AUTH,
  FILE_REQUEST_ERROR_STATUS,
  FILE_REQUEST_INFO_PER_IP_MIN,
  FILE_REQUEST_PARALLEL,
  FILE_REQUEST_PARALLEL_PER_IP,
  FILE_REQUEST_UPLOADS_PER_IP_HOUR,
  FILE_REQUEST_UPLOADS_PER_LINK_HOUR,
  fileRequestGuestErrorSchema,
  fileRequestGuestInfoSchema,
  fileRequestNameHeaderSchema,
  fileRequestSizeHeaderSchema,
  fileRequestUploadDeadlineMs,
  fileRequestUploadResponseSchema,
  type FileRequestGuestError,
} from '@hz/shared';
import { rateLimitKey } from './client-ip.js';
import type { Config } from './config.js';
import type { Logger } from './log.js';
import { containsInternal } from './proxy.js';
import { RateLimiter } from './rate-limit.js';

/**
 * M40 Datei-Sammel-Link through the gateway: the upload page `/s/u/<token>`, the info
 * call and the upload. The upload body is piped to the core chunk by chunk (never
 * buffered); a guard counts the bytes and stops at the announced size.
 */

export const UPLOAD_PAGE_PATH = /^\/s\/u\/[A-Za-z0-9_-]{43}$/;
export const UPLOAD_INFO_PATH = '/s/api/file-request';
export const UPLOAD_PATH = '/s/api/file-request/upload';
/** No byte from the guest for this long (while we are ready to read): abort. */
export const UPLOAD_IDLE_MS = 60_000;
/** Links tracked by the per-link limiter (oldest dropped beyond that). */
const MAX_LINK_KEYS = 2_000;
/** The core's answer after the last byte (it only renames and records). */
const CORE_ANSWER_MS = 60_000;
const INFO_TIMEOUT_MS = 10_000;
const MAX_CORE_JSON = 16 * 1024;

export const UPLOAD_LIMITS = {
  info: FILE_REQUEST_INFO_PER_IP_MIN,
  uploadIp: FILE_REQUEST_UPLOADS_PER_IP_HOUR,
  uploadLink: FILE_REQUEST_UPLOADS_PER_LINK_HOUR,
  parallel: FILE_REQUEST_PARALLEL,
  parallelPerIp: FILE_REQUEST_PARALLEL_PER_IP,
} as const;

export function isUploadRoute(pathname: string): boolean {
  return pathname === UPLOAD_INFO_PATH || pathname === UPLOAD_PATH;
}

export interface UploadDeps {
  config: Config;
  logger: Logger;
  fetch: typeof fetch;
  now: () => number;
  headers: Readonly<Record<string, string>>;
}

interface Ctx {
  route: string;
  ip: string;
}

function headerValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? undefined : v;
}

async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type Outcome =
  | { kind: 'ok'; status: number; body: unknown }
  | { kind: 'error'; status: number; body: FileRequestGuestError }
  | { kind: 'bad' };

/** Only strict answers pass: the guest never sees anything the schemas do not name. */
export function checkUploadAnswer(
  route: 'info' | 'upload',
  status: number,
  json: unknown,
): Outcome {
  if (status === (route === 'info' ? 200 : 201)) {
    const schema = route === 'info' ? fileRequestGuestInfoSchema : fileRequestUploadResponseSchema;
    const parsed = schema.safeParse(json);
    if (!parsed.success || containsInternal(JSON.stringify(parsed.data))) return { kind: 'bad' };
    return { kind: 'ok', status, body: parsed.data };
  }
  if (!FILE_REQUEST_ERROR_STATUS.includes(status)) return { kind: 'bad' };
  const parsed = fileRequestGuestErrorSchema.safeParse(json);
  return parsed.success ? { kind: 'error', status, body: parsed.data } : { kind: 'bad' };
}

class TooLarge extends Error {}
class Idle extends Error {}

export function createUploadProxy(deps: UploadDeps) {
  const { config, logger, now } = deps;
  const limiters = {
    info: new RateLimiter(UPLOAD_LIMITS.info, 60_000),
    uploadIp: new RateLimiter(UPLOAD_LIMITS.uploadIp, 60 * 60_000),
    // Only well-formed tokens get here (checked in handle()), and the map is bounded.
    uploadLink: new RateLimiter(UPLOAD_LIMITS.uploadLink, 60 * 60_000, MAX_LINK_KEYS),
  };
  let running = 0;
  const perIp = new Map<string, number>();

  const sendJson = (
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extra: Record<string, string> = {},
  ): void => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      ...deps.headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(text)),
      'Cache-Control': 'no-store',
      ...extra,
    });
    res.end(text);
  };
  const fail = (
    res: http.ServerResponse,
    status: number,
    body: FileRequestGuestError,
    close = false,
  ): void => {
    const extra: Record<string, string> = {};
    if (body.retryAfter !== undefined) extra['Retry-After'] = String(body.retryAfter);
    // An unread upload body must not keep the connection.
    if (close) extra.Connection = 'close';
    sendJson(res, status, body, extra);
  };

  const coreHeaders = (token: string, ip: string): Record<string, string> => ({
    Accept: 'application/json',
    Authorization: `Bearer ${config.gatewayToken}`,
    'X-Upload-Token': token,
    'X-Share-Client-Ip': ip,
  });

  async function answer(
    res: http.ServerResponse,
    route: 'info' | 'upload',
    coreRes: Response,
    ctx: Ctx,
    close: boolean,
  ): Promise<void> {
    const type = coreRes.headers.get('content-type') ?? '';
    const text = /^application\/json\b/i.test(type)
      ? await readCapped(coreRes, MAX_CORE_JSON)
      : null;
    if (text === null) await coreRes.body?.cancel().catch(() => undefined);
    let json: unknown;
    try {
      json = text === null ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    const out = checkUploadAnswer(route, coreRes.status, json);
    if (out.kind === 'bad') {
      logger.warn('core answer refused', { route: ctx.route, coreStatus: coreRes.status });
      return fail(res, 502, { ok: false, error: 'unavailable' }, close);
    }
    if (out.kind === 'error') return fail(res, out.status, out.body, close);
    return sendJson(res, out.status, out.body);
  }

  async function info(res: http.ServerResponse, token: string, ctx: Ctx): Promise<void> {
    let coreRes: Response;
    try {
      coreRes = await deps.fetch(`${config.coreUrl}/api/share-gateway/file-request`, {
        method: 'GET',
        headers: coreHeaders(token, ctx.ip),
        redirect: 'error',
        signal: AbortSignal.timeout(INFO_TIMEOUT_MS),
      });
    } catch {
      logger.warn('core unreachable', { route: ctx.route });
      return fail(res, 502, { ok: false, error: 'unavailable' });
    }
    return answer(res, 'info', coreRes, ctx, false);
  }

  async function upload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    token: string,
    ctx: Ctx,
  ): Promise<void> {
    const t = now();
    const ipKey = rateLimitKey(ctx.ip);
    const ipWait = limiters.uploadIp.hit(ipKey, t);
    if (!ipWait.ok) {
      return fail(
        res,
        429,
        { ok: false, error: 'rate_limited', retryAfter: ipWait.retryAfter },
        true,
      );
    }
    // Per link: keyed by a hash of the token (the token itself is not kept).
    const linkKey = createHash('sha256').update(`upload:${token}`).digest('hex');
    const linkWait = limiters.uploadLink.hit(linkKey, t);
    if (!linkWait.ok) {
      return fail(
        res,
        429,
        { ok: false, error: 'rate_limited', retryAfter: linkWait.retryAfter },
        true,
      );
    }
    const type = headerValue(req.headers['content-type']) ?? '';
    if (!/^application\/octet-stream$/i.test(type.trim())) {
      return fail(res, 400, { ok: false, error: 'invalid_input' }, true);
    }
    const sizeHeader = headerValue(req.headers['x-upload-size']);
    const length = headerValue(req.headers['content-length']);
    if (sizeHeader === undefined || length === undefined) {
      return fail(res, 411, { ok: false, error: 'invalid_input' }, true);
    }
    const size = fileRequestSizeHeaderSchema.safeParse(sizeHeader);
    if (!size.success) {
      const big = /^[1-9]\d{0,15}$/.test(sizeHeader);
      return fail(
        res,
        big ? 413 : 400,
        { ok: false, error: big ? 'too_large' : 'invalid_input' },
        true,
      );
    }
    if (length !== sizeHeader || req.headers['transfer-encoding'] !== undefined) {
      return fail(res, 400, { ok: false, error: 'invalid_input' }, true);
    }
    const name = fileRequestNameHeaderSchema.safeParse(headerValue(req.headers['x-upload-name']));
    if (!name.success) return fail(res, 400, { ok: false, error: 'invalid_input' }, true);
    const inIp = perIp.get(ipKey) ?? 0;
    if (running >= UPLOAD_LIMITS.parallel || inIp >= UPLOAD_LIMITS.parallelPerIp) {
      return fail(res, 503, { ok: false, error: 'busy', retryAfter: 30 }, true);
    }

    running += 1;
    perIp.set(ipKey, inIp + 1);
    const ctrl = new AbortController();
    let seen = 0;
    let reason: 'size' | 'idle' | 'gone' | null = null;
    const guard: Transform = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > size.data) {
          cb(new TooLarge());
          return;
        }
        cb(null, chunk);
      },
    });
    // Idle counts only the guest: while the core is not reading (backpressure) the clock
    // is re-armed. The whole upload has a size-based deadline (at least 1 Mbit/s).
    let idle: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (req.isPaused()) armIdle();
        else guard.destroy(new Idle());
      }, UPLOAD_IDLE_MS);
    };
    const deadline = setTimeout(
      () => guard.destroy(new Idle()),
      fileRequestUploadDeadlineMs(size.data),
    );
    guard.on('error', (err) => {
      reason ??= err instanceof TooLarge ? 'size' : err instanceof Idle ? 'idle' : 'gone';
      ctrl.abort();
    });
    req.on('error', () => guard.destroy(new Error('gone')));
    req.on('aborted', () => guard.destroy(new Error('gone')));
    req.pipe(guard);
    req.on('data', armIdle);
    armIdle();
    let answerTimer: NodeJS.Timeout | undefined;
    guard.on('end', () => {
      clearTimeout(idle);
      req.off('data', armIdle);
      answerTimer = setTimeout(() => ctrl.abort(), CORE_ANSWER_MS);
    });
    try {
      let coreRes: Response;
      try {
        coreRes = await deps.fetch(`${config.coreUrl}/api/share-gateway/file-request/upload`, {
          method: 'POST',
          headers: {
            ...coreHeaders(token, ctx.ip),
            'Content-Type': 'application/octet-stream',
            'X-Upload-Size': String(size.data),
            'X-Upload-Name': name.data,
          },
          body: Readable.toWeb(guard) as unknown as ReadableStream<Uint8Array>,
          duplex: 'half',
          redirect: 'error',
          signal: ctrl.signal,
        } as RequestInit);
      } catch {
        if (reason === 'size') return fail(res, 413, { ok: false, error: 'too_large' }, true);
        if (reason === 'idle' || reason === 'gone') {
          logger.warn('upload aborted', { route: ctx.route, bytes: seen });
          return fail(res, 400, { ok: false, error: 'invalid_input' }, true);
        }
        logger.warn('core unreachable', { route: ctx.route });
        return fail(res, 502, { ok: false, error: 'unavailable' }, true);
      }
      return await answer(res, 'upload', coreRes, ctx, !req.complete);
    } finally {
      clearTimeout(idle);
      clearTimeout(deadline);
      clearTimeout(answerTimer);
      req.off('data', armIdle);
      running -= 1;
      const left = (perIp.get(ipKey) ?? 1) - 1;
      if (left <= 0) perIp.delete(ipKey);
      else perIp.set(ipKey, left);
      if (!req.complete) {
        req.unpipe(guard);
        guard.destroy();
      }
    }
  }

  /** Handles `/s/api/file-request` and `/s/api/file-request/upload`. */
  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    search: string,
    ctx: Ctx,
  ): Promise<void> {
    const method = req.method ?? '';
    const isUpload = pathname === UPLOAD_PATH;
    ctx.route = `${method} ${pathname}`;
    if ((isUpload && method !== 'POST') || (!isUpload && method !== 'GET')) {
      return fail(res, 404, { ok: false, error: 'not_found' }, isUpload);
    }
    if (search !== '') return fail(res, 400, { ok: false, error: 'invalid_input' }, isUpload);
    // Same answer as an unknown token: the core never sees malformed ones.
    const m = FILE_REQUEST_AUTH.exec(headerValue(req.headers.authorization) ?? '');
    const token = m?.[1];
    if (token === undefined) return fail(res, 404, { ok: false, error: 'not_found' }, isUpload);
    if (!isUpload) {
      const w = limiters.info.hit(rateLimitKey(ctx.ip), now());
      if (!w.ok)
        return fail(res, 429, { ok: false, error: 'rate_limited', retryAfter: w.retryAfter });
      return info(res, token, ctx);
    }
    return upload(req, res, token, ctx);
  }

  return { handle };
}

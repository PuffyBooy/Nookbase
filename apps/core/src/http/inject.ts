import type { FastifyInstance, FastifyRequest } from 'fastify';
import { errorResponseSchema } from '@hz/shared';

export interface InjectResult {
  status: number;
  /** Parsed JSON answer (null when there is none). */
  json: unknown;
  /** German error text of an error answer, if the route sent one. */
  message: string | null;
  /** Error answer in the shared shape (sent on to the browser as is). */
  error: unknown | null;
}

/**
 * Runs an existing route of the core as the admin of `request` (same session
 * cookie, origin and host): the route checks its own input, step-up and name
 * confirmation exactly as when the admin calls it by hand. Used by "Anwenden"
 * style flows (recipe import, modpack install).
 */
export async function injectAs(
  app: FastifyInstance,
  request: FastifyRequest,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  body?: unknown,
): Promise<InjectResult> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  for (const h of ['cookie', 'origin', 'host', 'user-agent'] as const) {
    const v = request.headers[h];
    if (typeof v === 'string') headers[h] = v;
  }
  const res = await app.inject({
    method,
    url,
    headers,
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let json: unknown;
  try {
    json = res.body === '' ? null : (JSON.parse(res.body) as unknown);
  } catch {
    json = null;
  }
  if (res.statusCode >= 200 && res.statusCode < 300) {
    return { status: res.statusCode, json, message: null, error: null };
  }
  const e = errorResponseSchema.safeParse(json);
  return {
    status: res.statusCode,
    json,
    message: e.success ? (e.data.message ?? null) : null,
    error: e.success ? e.data : { ok: false, error: 'internal' },
  };
}

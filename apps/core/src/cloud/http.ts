import type { CloudErrorText } from '@hz/shared';
import type { AzureFetch } from './azure.js';
import { CloudError } from './errors.js';

/**
 * M33: HTTP for the extra cloud providers. Only https, only the exact hosts the
 * provider module names (CLOUD_PROVIDER_HOSTS), no credentials or port in the URL, no
 * redirects, hard timeout, response cap. A URL outside the list never leaves the core.
 * Failures become fixed CLOUD_ERRORS; remote bodies, tokens and user data never reach
 * an error or a log line.
 */

export const PROVIDER_TIMEOUT_MS = 20_000;
export const PROVIDER_MAX_BYTES = 2 * 1024 * 1024;

export const UNEXPECTED: CloudErrorText = 'Unerwartete Antwort des Anbieters';
export const UNREACHABLE: CloudErrorText = 'Anbieter nicht erreichbar';

export interface RawResponse {
  status: number;
  body: string;
}

/** Turns an HTTP failure into a fixed text (status and the provider's error code only). */
export type ErrorMapper = (status: number, body: string) => CloudError;

/** Common mapping: 401 credentials, 403 permission, 429/5xx/409/423 retry later. */
export function genericError(status: number): CloudError {
  if (status === 401) return new CloudError('Zugangsdaten ungültig');
  if (status === 403) return new CloudError('Keine Berechtigung beim Anbieter');
  if (status === 429 || status >= 500 || status === 409 || status === 423) {
    return new CloudError(UNREACHABLE, true);
  }
  return new CloudError(UNEXPECTED);
}

/** The allow check used before every request (exported for the security tests). */
export function allowedUrl(url: string, hosts: readonly string[]): URL | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '') {
    return null;
  }
  if (!hosts.includes(u.hostname)) return null;
  if (u.hash !== '') return null;
  return u;
}

async function readCapped(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new CloudError(UNEXPECTED);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new CloudError(UNEXPECTED);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface ProviderHttpOptions {
  fetch: AzureFetch;
  hosts: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
}

export class ProviderHttp {
  constructor(private readonly opts: ProviderHttpOptions) {}

  get hosts(): readonly string[] {
    return this.opts.hosts;
  }

  async send(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
    url: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<RawResponse> {
    if (!allowedUrl(url, this.opts.hosts)) throw new CloudError(UNEXPECTED);
    let res: Response;
    try {
      res = await this.opts.fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? PROVIDER_TIMEOUT_MS),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new CloudError('Zeitüberschreitung', true);
      }
      throw new CloudError(UNREACHABLE, true);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new CloudError(UNEXPECTED);
    }
    try {
      return {
        status: res.status,
        body: await readCapped(res, this.opts.maxBytes ?? PROVIDER_MAX_BYTES),
      };
    } catch (err) {
      if (err instanceof CloudError) throw err;
      throw new CloudError(UNREACHABLE, true);
    }
  }
}

export function parseJson(res: RawResponse): unknown {
  try {
    return JSON.parse(res.body) as unknown;
  } catch {
    throw new CloudError(UNEXPECTED);
  }
}

/** One path segment from a provider id (digits, letters, . _ -): anything else throws. */
export function idSeg(v: string | number): string {
  const s = String(v);
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(s) || s === '.' || s === '..') {
    throw new CloudError(UNEXPECTED);
  }
  return encodeURIComponent(s);
}

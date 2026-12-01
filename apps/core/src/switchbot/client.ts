import { createHmac, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SWITCHBOT_API_ORIGIN, type SwitchbotError } from '@hz/shared';
import type { Clock } from '../clock.js';
import {
  IntegrationError,
  IntegrationHttp,
  type IntegrationHttpOptions,
} from '../integrations/http.js';

/** One HTTP exchange with the SwitchBot cloud (fixed origin; tests pass a fake). */
export interface SwitchbotTransportRequest {
  method: 'GET' | 'POST';
  /** Path below SWITCHBOT_API_ORIGIN, starting with /v1.1/. */
  path: string;
  headers: Record<string, string>;
  body?: string;
}
export type SwitchbotTransport = (
  req: SwitchbotTransportRequest,
) => Promise<{ status: number; body: string }>;

/**
 * Default transport: the integrations HTTP client (no redirects, timeout, size cap,
 * link-local refused after DNS), always against the fixed SwitchBot origin.
 */
export function defaultSwitchbotTransport(opts: IntegrationHttpOptions = {}): SwitchbotTransport {
  const http = new IntegrationHttp(opts);
  return async (req) => {
    const res = await http.request({
      base: SWITCHBOT_API_ORIGIN,
      path: req.path,
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      ca: null,
    });
    return { status: res.status, body: res.body };
  };
}

/** Failure with one of the fixed SWITCHBOT_ERRORS; never a remote body, token or URL. */
export class SwitchbotApiError extends Error {
  constructor(readonly code: SwitchbotError) {
    super(code);
    this.name = 'SwitchbotApiError';
  }
}

export function switchbotErrorOf(err: unknown): SwitchbotError {
  if (err instanceof SwitchbotApiError) return err.code;
  if (err instanceof IntegrationError) {
    if (err.text === 'Zeitüberschreitung') return 'timeout';
    if (err.text === 'Unerwartete Antwort' || err.text === 'Antwort zu groß') return 'bad_response';
    return 'unreachable';
  }
  return 'bad_response';
}

/**
 * Request signature of API v1.1: base64(HMAC-SHA256(secret, token + t + nonce)).
 * Exported for the tests (known answer).
 */
export function switchbotSign(token: string, secret: string, t: string, nonce: string): string {
  return createHmac('sha256', secret).update(`${token}${t}${nonce}`, 'utf8').digest('base64');
}

const envelopeSchema = z.object({
  statusCode: z.number().int(),
  body: z.unknown().optional(),
});

/** statusCode of the envelope to a fixed error (100 = success). */
function envelopeError(code: number): SwitchbotError | null {
  if (code === 100) return null;
  if (code === 161) return 'device_offline';
  if (code === 171) return 'hub_offline';
  if (code === 151 || code === 152 || code === 160) return 'not_supported';
  return 'bad_response';
}

export const SWITCHBOT_COMMAND_IDS_RAW = [
  'lock',
  'unlock',
  'press',
  'turnOn',
  'turnOff',
  'pause',
  'fullyOpen',
  'closeDown',
] as const;
/** The command strings that may be sent (the service maps the shared allowlist onto them). */
export type SwitchbotRawCommand = (typeof SWITCHBOT_COMMAND_IDS_RAW)[number];

export interface SwitchbotCredentials {
  token: string;
  secret: string;
}

export interface SwitchbotClientDeps {
  transport: SwitchbotTransport;
  now: Clock;
  /** Tests: fixed nonce. */
  nonce?: () => string;
}

/**
 * SwitchBot Cloud API v1.1 client. Only three calls exist: device list, status of
 * one device, one command from SWITCHBOT_COMMAND_IDS_RAW (parameter always "default").
 */
export class SwitchbotClient {
  constructor(private readonly deps: SwitchbotClientDeps) {}

  private headers(c: SwitchbotCredentials): Record<string, string> {
    const t = String(this.deps.now());
    const nonce = this.deps.nonce ? this.deps.nonce() : randomUUID();
    return {
      authorization: c.token,
      sign: switchbotSign(c.token, c.secret, t, nonce),
      nonce,
      t,
      'content-type': 'application/json; charset=utf8',
    };
  }

  private async call(
    c: SwitchbotCredentials,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    let res: { status: number; body: string };
    try {
      res = await this.deps.transport({
        method,
        path,
        headers: this.headers(c),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw new SwitchbotApiError(switchbotErrorOf(err));
    }
    if (res.status === 401 || res.status === 403) throw new SwitchbotApiError('unauthorized');
    if (res.status === 429) throw new SwitchbotApiError('rate_limited');
    if (res.status >= 500) throw new SwitchbotApiError('unreachable');
    if (res.status < 200 || res.status >= 300) throw new SwitchbotApiError('bad_response');
    let json: unknown;
    try {
      json = JSON.parse(res.body) as unknown;
    } catch {
      throw new SwitchbotApiError('bad_response');
    }
    const env = envelopeSchema.safeParse(json);
    if (!env.success) throw new SwitchbotApiError('bad_response');
    const err = envelopeError(env.data.statusCode);
    if (err !== null) throw new SwitchbotApiError(err);
    return env.data.body ?? {};
  }

  devices(c: SwitchbotCredentials): Promise<unknown> {
    return this.call(c, 'GET', '/v1.1/devices');
  }

  status(c: SwitchbotCredentials, deviceId: string): Promise<unknown> {
    return this.call(c, 'GET', `/v1.1/devices/${encodeURIComponent(deviceId)}/status`);
  }

  async command(
    c: SwitchbotCredentials,
    deviceId: string,
    command: SwitchbotRawCommand,
  ): Promise<void> {
    if (!(SWITCHBOT_COMMAND_IDS_RAW as readonly string[]).includes(command)) {
      throw new SwitchbotApiError('not_supported');
    }
    await this.call(c, 'POST', `/v1.1/devices/${encodeURIComponent(deviceId)}/commands`, {
      command,
      parameter: 'default',
      commandType: 'command',
    });
  }
}

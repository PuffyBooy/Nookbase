import { isIPv4 } from 'node:net';
import WebSocket from 'ws';
import { z } from 'zod';
import { integrationUrlSchema, tailnetIpSchema, type OneClickError } from '@hz/shared';
import {
  IntegrationError,
  isLinkLocalAddress,
  type IntegrationHttp,
  type IntegrationResponse,
} from '../integrations/http.js';

/**
 * M34 connect steps against the freshly installed app. Every request goes to
 * the app's own address only (built by the service from the app row and its
 * server, never from a request body) through the M14 client: checked URL, no
 * redirects, nothing link-local, hard timeout and size cap. The one WebSocket
 * (Home Assistant's long-lived token) connects to the same checked address.
 * Failures become fixed texts (OneClickFailure); remote bodies, passwords and
 * tokens never reach an error or a log line.
 */

export class OneClickFailure extends Error {
  constructor(readonly text: OneClickError) {
    super(text);
    this.name = 'OneClickFailure';
  }
}

/** The app is not up yet (connection refused, 5xx): try again on the next tick. */
export class NotReady extends Error {
  constructor() {
    super('not_ready');
    this.name = 'NotReady';
  }
}

/** The app was set up before (by hand): nothing is overwritten. */
export class AlreadySetUp extends Error {
  constructor() {
    super('already_set_up');
    this.name = 'AlreadySetUp';
  }
}

export const HA_CLIENT_NAME = 'Homelab-Zentrale';
/** Days the long-lived token is valid (HA allows up to 10 years). */
export const HA_TOKEN_DAYS = 3650;
const WS_TIMEOUT_MS = 15_000;
const WS_MAX_PAYLOAD = 64 * 1024;

/** Loopback is a target only in demo mode (tests, e2e against fake apps). */
export const DEMO_LOOPBACK = '127.0.0.1';

/**
 * The connect target must be a Tailscale IPv4 of the app's server (100.64.0.0/10):
 * the Zentrale reaches servers only over the tailnet. 127.0.0.1 only with HZ_DEMO=1.
 * Never a LAN, public or link-local address.
 */
export function targetIpAllowed(ip: string, demo: boolean): boolean {
  if (!isIPv4(ip) || isLinkLocalAddress(ip)) return false;
  if (demo && ip === DEMO_LOOPBACK) return true;
  return tailnetIpSchema.safeParse(ip).success;
}

/**
 * `http://<ip>:<port>` of an installed app, or null when the address is not a
 * Tailscale IPv4 (or loopback in demo mode), the port is not 1024-65535, or the
 * URL fails the M14 rules.
 */
export function appBaseUrl(ip: string | null, port: number | null, demo = false): string | null {
  if (ip === null || port === null) return null;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  if (!targetIpAllowed(ip, demo)) return null;
  const url = `http://${ip}:${port}`;
  return integrationUrlSchema.safeParse(url).success ? url : null;
}

/** Any response at all means the app's web server is up; 5xx means still starting. */
async function send(
  http: IntegrationHttp,
  base: string,
  req: {
    path: string;
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<IntegrationResponse> {
  let res: IntegrationResponse;
  try {
    res = await http.request({ base, ...req });
  } catch (err) {
    if (err instanceof IntegrationError) {
      if (err.text === 'Nicht erreichbar') throw new NotReady();
      if (err.text === 'Zeitüberschreitung') throw new NotReady();
      throw new OneClickFailure('Unerwartete Antwort');
    }
    throw new OneClickFailure('Nicht erreichbar');
  }
  if (res.status >= 500) throw new NotReady();
  return res;
}

function json<T>(schema: z.ZodType<T>, res: IntegrationResponse): T {
  let raw: unknown;
  try {
    raw = JSON.parse(res.body) as unknown;
  } catch {
    throw new OneClickFailure('Unerwartete Antwort');
  }
  const p = schema.safeParse(raw);
  if (!p.success) throw new OneClickFailure('Unerwartete Antwort');
  return p.data;
}

// ---- Home Assistant -----------------------------------------------------------------------

const haStepsSchema = z.array(z.object({ step: z.string().max(40), done: z.boolean() })).max(20);
const haAuthCodeSchema = z.object({ auth_code: z.string().min(1).max(500) });
const haTokenSchema = z.object({ access_token: z.string().min(1).max(4000) });
/** Same rule as haSettingsRequestSchema.token. */
const llatSchema = z
  .string()
  .min(20)
  .max(1000)
  .regex(/^[A-Za-z0-9._-]+$/);

export interface HaOwnerInput {
  name: string;
  username: string;
  password: string;
}

/**
 * Onboarding state: ready for the owner (true), already set up (AlreadySetUp),
 * still starting (NotReady). HA answers 404 once onboarding is over.
 */
export async function haReady(http: IntegrationHttp, base: string): Promise<void> {
  const res = await send(http, base, { path: '/api/onboarding' });
  if (res.status === 404) throw new AlreadySetUp();
  if (res.status !== 200) throw new NotReady();
  const steps = json(haStepsSchema, res);
  const user = steps.find((s) => s.step === 'user');
  if (!user) throw new OneClickFailure('Unerwartete Antwort');
  if (user.done) throw new AlreadySetUp();
}

/**
 * Step 1: creates the owner (POST /api/onboarding/users) and returns the auth
 * code. The caller persists "owner created" right after this returns.
 */
export async function haCreateOwner(
  http: IntegrationHttp,
  base: string,
  owner: HaOwnerInput,
): Promise<string> {
  const created = await send(http, base, {
    path: '/api/onboarding/users',
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_id: `${base}/`,
      name: owner.name,
      username: owner.username,
      password: owner.password,
      language: 'de',
    }),
  });
  if (created.status === 403 || created.status === 404) throw new AlreadySetUp();
  if (created.status !== 200) throw new OneClickFailure('Konto konnte nicht angelegt werden');
  return json(haAuthCodeSchema, created).auth_code;
}

const flowStartSchema = z.object({
  flow_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  type: z.literal('form'),
});
const flowDoneSchema = z.object({ type: z.string().max(40), result: z.unknown().optional() });

/**
 * Retry after the owner was created (an auth code does not survive a failed
 * step or a restart of the core): a fresh code through HA's login flow with the
 * stored credentials.
 */
export async function haLoginCode(
  http: IntegrationHttp,
  base: string,
  owner: Pick<HaOwnerInput, 'username' | 'password'>,
): Promise<string> {
  const clientId = `${base}/`;
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  const start = await send(http, base, {
    path: '/auth/login_flow',
    method: 'POST',
    headers,
    body: JSON.stringify({
      client_id: clientId,
      handler: ['homeassistant', null],
      redirect_uri: `${base}/?auth_callback=1`,
    }),
  });
  if (start.status !== 200) throw new OneClickFailure('Anmeldung abgelehnt');
  const { flow_id: flowId } = json(flowStartSchema, start);
  const step = await send(http, base, {
    path: `/auth/login_flow/${flowId}`,
    method: 'POST',
    headers,
    body: JSON.stringify({
      username: owner.username,
      password: owner.password,
      client_id: clientId,
    }),
  });
  if (step.status !== 200) throw new OneClickFailure('Anmeldung abgelehnt');
  const done = json(flowDoneSchema, step);
  if (done.type !== 'create_entry' || typeof done.result !== 'string' || done.result === '') {
    throw new OneClickFailure('Anmeldung abgelehnt');
  }
  if (done.result.length > 500) throw new OneClickFailure('Unerwartete Antwort');
  return done.result;
}

/**
 * Step 2: trades the auth code for an access token (POST /auth/token), finishes
 * the remaining onboarding steps best effort, asks for a long-lived token over
 * the WebSocket API and revokes the short-lived refresh token again.
 */
export async function haFinish(
  http: IntegrationHttp,
  base: string,
  code: string,
  demo: boolean,
): Promise<string> {
  const clientId = `${base}/`;
  const tokenRes = await send(http, base, {
    path: '/auth/token',
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
    }).toString(),
  });
  if (tokenRes.status !== 200) throw new OneClickFailure('Token konnte nicht erzeugt werden');
  const access = json(haTokenSchema, tokenRes).access_token;
  const refresh = (() => {
    try {
      const v = (JSON.parse(tokenRes.body) as { refresh_token?: unknown }).refresh_token;
      return typeof v === 'string' && v.length <= 4000 ? v : null;
    } catch {
      return null;
    }
  })();

  const bearer = { authorization: `Bearer ${access}`, 'content-type': 'application/json' };
  // Remaining steps, so HA does not ask for the wizard again. Failures do not matter.
  const bestEffort = async (path: string, body: unknown): Promise<void> => {
    await send(http, base, { path, method: 'POST', headers: bearer, body: JSON.stringify(body) })
      .then(() => undefined)
      .catch(() => undefined);
  };
  await bestEffort('/api/onboarding/core_config', {});
  await bestEffort('/api/onboarding/analytics', {});
  await bestEffort('/api/onboarding/integration', {
    client_id: clientId,
    redirect_uri: `${base}/?auth_callback=1`,
  });

  const token = await haLongLivedToken(base, access, demo);
  if (refresh !== null) {
    await send(http, base, {
      path: '/auth/revoke',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refresh }).toString(),
    }).catch(() => undefined);
  }
  return token;
}

const wsMessageSchema = z.object({
  type: z.string().max(40),
  id: z.number().int().optional(),
  success: z.boolean().optional(),
  result: z.unknown().optional(),
});

/** `auth/long_lived_access_token` over ws://<checked address>/api/websocket. */
export function haLongLivedToken(
  base: string,
  accessToken: string,
  demo: boolean,
): Promise<string> {
  const url = new URL(base);
  if (url.protocol !== 'http:' || !targetIpAllowed(url.hostname, demo)) {
    return Promise.reject(new OneClickFailure('Nicht erreichbar'));
  }
  const wsUrl = `ws://${url.host}/api/websocket`;
  return new Promise<string>((resolve, reject) => {
    let done = false;
    const ws = new WebSocket(wsUrl, {
      maxPayload: WS_MAX_PAYLOAD,
      handshakeTimeout: WS_TIMEOUT_MS,
      followRedirects: false,
    });
    const finish = (err: OneClickFailure | null, token?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeAllListeners('message');
      ws.terminate();
      if (err) reject(err);
      else resolve(token ?? '');
    };
    const timer = setTimeout(
      () => finish(new OneClickFailure('Zeitüberschreitung')),
      WS_TIMEOUT_MS,
    );
    ws.on('error', () => finish(new OneClickFailure('Token konnte nicht erzeugt werden')));
    ws.on('unexpected-response', () =>
      finish(new OneClickFailure('Token konnte nicht erzeugt werden')),
    );
    ws.on('close', () => finish(new OneClickFailure('Token konnte nicht erzeugt werden')));
    ws.on('message', (raw) => {
      let msg: z.infer<typeof wsMessageSchema>;
      try {
        const p = wsMessageSchema.safeParse(JSON.parse(String(raw)));
        if (!p.success) throw new Error('bad');
        msg = p.data;
      } catch {
        finish(new OneClickFailure('Unerwartete Antwort'));
        return;
      }
      if (msg.type === 'auth_required') {
        ws.send(JSON.stringify({ type: 'auth', access_token: accessToken }));
      } else if (msg.type === 'auth_ok') {
        ws.send(
          JSON.stringify({
            id: 1,
            type: 'auth/long_lived_access_token',
            client_name: HA_CLIENT_NAME,
            lifespan: HA_TOKEN_DAYS,
          }),
        );
      } else if (msg.type === 'auth_invalid') {
        finish(new OneClickFailure('Anmeldung abgelehnt'));
      } else if (msg.type === 'result' && msg.id === 1) {
        const token = llatSchema.safeParse(msg.result);
        if (msg.success === true && token.success) finish(null, token.data);
        else finish(new OneClickFailure('Token konnte nicht erzeugt werden'));
      }
    });
  });
}

// ---- Pi-hole --------------------------------------------------------------------------------

/** Pi-hole v6 answers /api/auth (401 without a session) once FTL runs. */
export async function piholeReady(http: IntegrationHttp, base: string): Promise<void> {
  const res = await send(http, base, {
    path: '/api/auth',
    headers: { accept: 'application/json' },
  });
  if (res.status !== 200 && res.status !== 401) throw new NotReady();
}

// ---- AdGuard Home ---------------------------------------------------------------------------

/** First-run setup is open (200), or the instance is already set up. */
export async function adguardReady(http: IntegrationHttp, base: string): Promise<void> {
  const res = await send(http, base, {
    path: '/control/install/get_addresses',
    headers: { accept: 'application/json' },
  });
  if (res.status === 200) return;
  if (res.status === 403 || res.status === 404 || res.status === 401) throw new AlreadySetUp();
  throw new NotReady();
}

/**
 * POST /control/install/configure: admin account, web UI on the container's
 * port 3000 (the only one the template publishes), DNS on 53.
 */
export async function adguardConfigure(
  http: IntegrationHttp,
  base: string,
  username: string,
  password: string,
): Promise<void> {
  const res = await send(http, base, {
    path: '/control/install/configure',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      web: { ip: '0.0.0.0', port: 3000 },
      dns: { ip: '0.0.0.0', port: 53 },
      username,
      password,
    }),
  });
  if (res.status === 403 || res.status === 404) throw new AlreadySetUp();
  if (res.status !== 200) throw new OneClickFailure('Konto konnte nicht angelegt werden');
}

// ---- Uptime Kuma / ntfy ---------------------------------------------------------------------

/** Any answer of the web UI below 500. */
export async function webReady(http: IntegrationHttp, base: string): Promise<void> {
  await send(http, base, { path: '/' }).catch((err: unknown) => {
    // A 3xx (login page) is an answer too.
    if (err instanceof OneClickFailure) return undefined;
    throw err;
  });
}

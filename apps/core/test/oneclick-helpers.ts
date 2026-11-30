import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Modules, OneClickInstall } from '@hz/shared';
import { REPO_APP_TEMPLATES_DIR } from '../src/appstore/templates.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { appRequest, withApps, type AppsSetup } from './apps-helpers.js';
import { FakeServer, json } from './integrations-helpers.js';

/**
 * M34 test helpers: the App-Store with the repo templates, a simulated agent
 * that reports 127.0.0.1 as its Tailscale IP (the fakes listen there), and fake
 * apps that answer like Home Assistant (onboarding + WebSocket), Pi-hole v6,
 * AdGuard Home (first-run API) and Uptime Kuma (/metrics).
 */

// Look like HA tokens (JWT); split so secret scanners stay quiet.
export const HA_ACCESS = `eyJhbGciOiJIUzI1NiJ9.${'eyJpc3MiOiJhY2Nlc3MifQ'}.${'YWNjZXNzLXNpZ25hdHVyZS0wMTIzNDU2Nzg5'}`;
export const HA_LLAT = `eyJhbGciOiJIUzI1NiJ9.${'eyJpc3MiOiJsbGF0In0'}.${'bGxhdC1zaWduYXR1cmUtb25lY2xpY2stMDEy'}`;
export const HA_REFRESH = `refresh-${'r'.repeat(40)}`;
/** Sentinel password: must never show up in a response, the audit log or a log line. */
export const OWNER_PASSWORD = ['Owner', 'Sentinel', 'pw', '0123456789'].join('-');
export const DNS_PASSWORD = ['Dns', 'Sentinel', 'pw', '9876543210'].join('-');
export const KUMA_KEY = `uk1_${'k'.repeat(32)}`;

export interface OneClickSetup extends AppsSetup {
  req: (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: Record<string, unknown>,
  ) => ReturnType<typeof appRequest>;
  stepUp: () => Promise<void>;
  /** Ticks the one-click service until nothing is waiting (or `rounds` ran). */
  settle: (rounds?: number) => Promise<void>;
  install: (kind: string, body: Record<string, unknown>) => Promise<OneClickInstall>;
  list: () => Promise<OneClickInstall[]>;
}

export async function withOneClick(
  clients: WsClient[],
  opts: {
    captureLogs?: boolean;
    tailscaleIp?: string;
    readyTimeoutMs?: number;
    modules?: Partial<Modules>;
    templatesDir?: string;
    /** HZ_DEMO=1 (default true): only then is 127.0.0.1 a connect target. */
    demo?: boolean;
    connectGraceMs?: number;
    installTimeoutMs?: number;
  } = {},
): Promise<OneClickSetup> {
  const s = await withApps(clients, {
    templatesDir: opts.templatesDir ?? REPO_APP_TEMPLATES_DIR,
    tailscaleIp: opts.tailscaleIp ?? '127.0.0.1',
    ...(opts.captureLogs ? { captureLogs: true } : {}),
    ...(opts.modules ? { modules: opts.modules } : {}),
    ...(opts.demo === false ? {} : { env: { HZ_DEMO: '1' }, serverName: 'labor' }),
    features: {
      oneclick: {
        probeMs: 0,
        tickMs: 3_600_000,
        ...(opts.readyTimeoutMs !== undefined ? { readyTimeoutMs: opts.readyTimeoutMs } : {}),
        ...(opts.connectGraceMs !== undefined ? { connectGraceMs: opts.connectGraceMs } : {}),
        ...(opts.installTimeoutMs !== undefined ? { installTimeoutMs: opts.installTimeoutMs } : {}),
      },
    },
  });
  const svc = s.t.app.hzCore.features.oneclick.service;
  const req: OneClickSetup['req'] = (method, url, payload) => appRequest(s, method, url, payload);
  const list = async (): Promise<OneClickInstall[]> => {
    const res = await req('GET', '/api/apps/oneclick');
    if (res.statusCode !== 200) throw new Error(`list ${res.statusCode}`);
    return (res.json() as { installs: OneClickInstall[] }).installs;
  };
  return {
    ...s,
    req,
    stepUp: () => stepUp(s.t, s.secret, s.cookie),
    settle: async (rounds = 12) => {
      for (let i = 0; i < rounds; i += 1) {
        await s.idle();
        svc.tick();
        await svc.idle();
        await s.t.app.hzCore.integrations.idle();
        const all = await list();
        if (all.every((x) => !['installing', 'starting', 'connecting'].includes(x.phase))) return;
      }
    },
    install: async (kind, body) => {
      await stepUp(s.t, s.secret, s.cookie);
      const res = await req('POST', `/api/apps/oneclick/${kind}`, {
        serverId: s.serverId,
        ...body,
      });
      if (res.statusCode !== 202) throw new Error(`install ${res.statusCode} ${res.body}`);
      return res.json() as OneClickInstall;
    },
    list,
  };
}

// ---- Home Assistant ---------------------------------------------------------------------

export class FakeHaSetup {
  onboarded = false;
  readonly users: { name: string; username: string; password: string; client_id: string }[] = [];
  readonly paths: string[] = [];
  readonly llatRequests: unknown[] = [];
  /** Answers /api/onboarding with a redirect (SSRF test). */
  redirectTo: string | null = null;
  /** Answers the next /auth/token calls with 400 (owner created, token step failed). */
  failToken = 0;
  /** The WebSocket API refuses the long-lived token (HA status "Token ungültig"). */
  rejectLlat = false;
  loginFlows = 0;
  private http: Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly sockets = new Set<WebSocket>();
  port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<this> {
    const http = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const path = req.url ?? '';
        this.paths.push(`${req.method ?? ''} ${path}`);
        if (this.redirectTo !== null) {
          res.statusCode = 302;
          res.setHeader('location', this.redirectTo);
          res.end();
          return;
        }
        if (req.method === 'GET' && path === '/api/onboarding') {
          if (this.onboarded) return json(res, 404, {});
          return json(res, 200, [
            { step: 'user', done: false },
            { step: 'core_config', done: false },
            { step: 'analytics', done: false },
            { step: 'integration', done: false },
          ]);
        }
        if (req.method === 'POST' && path === '/api/onboarding/users') {
          if (this.onboarded) return json(res, 403, { message: 'User step already done' });
          this.users.push(JSON.parse(body) as FakeHaSetup['users'][number]);
          this.onboarded = true;
          return json(res, 200, { auth_code: 'auth-code-1' });
        }
        if (req.method === 'POST' && path === '/auth/login_flow') {
          return json(res, 200, { flow_id: 'flow-1', type: 'form', step_id: 'init' });
        }
        if (req.method === 'POST' && path === '/auth/login_flow/flow-1') {
          const b = JSON.parse(body) as { username?: string; password?: string };
          const u = this.users.find((x) => x.username === b.username);
          if (u === undefined || u.password !== b.password) {
            return json(res, 200, { type: 'form', errors: { base: 'invalid_auth' } });
          }
          this.loginFlows += 1;
          return json(res, 200, { type: 'create_entry', result: 'auth-code-2' });
        }
        if (req.method === 'POST' && path === '/auth/token') {
          const form = new URLSearchParams(body);
          if (this.failToken > 0) {
            this.failToken -= 1;
            return json(res, 400, { error: 'invalid_request' });
          }
          if (!['auth-code-1', 'auth-code-2'].includes(form.get('code') ?? '')) {
            return json(res, 400, { error: 'invalid' });
          }
          return json(res, 200, {
            access_token: HA_ACCESS,
            refresh_token: HA_REFRESH,
            token_type: 'Bearer',
            expires_in: 1800,
          });
        }
        if (req.method === 'POST' && path.startsWith('/api/onboarding/')) {
          const ok = req.headers.authorization === `Bearer ${HA_ACCESS}`;
          return json(res, ok ? 200 : 401, path.endsWith('integration') ? { auth_code: 'x' } : {});
        }
        if (req.method === 'POST' && path === '/auth/revoke') return json(res, 200, {});
        return json(res, 404, {});
      });
    });
    const wss = new WebSocketServer({ noServer: true });
    http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/api/websocket') {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
    this.port = (http.address() as AddressInfo).port;
    this.http = http;
    this.wss = wss;
    return this;
  }

  private accept(ws: WebSocket): void {
    this.sockets.add(ws);
    ws.on('close', () => this.sockets.delete(ws));
    let token: string | null = null;
    ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.11.3' }));
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw)) as Record<string, unknown>;
      if (token === null) {
        if (
          msg.type === 'auth' &&
          (msg.access_token === HA_ACCESS || (msg.access_token === HA_LLAT && !this.rejectLlat))
        ) {
          token = String(msg.access_token);
          ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.11.3' }));
        } else {
          ws.send(JSON.stringify({ type: 'auth_invalid', message: 'Invalid access token' }));
          ws.close();
        }
        return;
      }
      const id = msg.id as number;
      const ok = (result: unknown) =>
        ws.send(JSON.stringify({ id, type: 'result', success: true, result }));
      switch (msg.type) {
        case 'auth/long_lived_access_token':
          this.llatRequests.push(msg);
          if (token !== HA_ACCESS) {
            ws.send(JSON.stringify({ id, type: 'result', success: false, error: { code: 'x' } }));
            return;
          }
          return ok(HA_LLAT);
        case 'ping':
          ws.send(JSON.stringify({ id, type: 'pong' }));
          return;
        case 'subscribe_events':
          return ok(null);
        case 'get_states':
          return ok([]);
        case 'config/area_registry/list':
        case 'config/device_registry/list':
          return ok([]);
        case 'config/entity_registry/list_for_display':
          return ok({ entity_categories: {}, entities: [] });
        default:
          ws.send(
            JSON.stringify({ id, type: 'result', success: false, error: { code: 'unknown' } }),
          );
      }
    });
  }

  async stop(): Promise<void> {
    for (const ws of this.sockets) ws.terminate();
    this.wss?.close();
    const http = this.http;
    this.http = null;
    if (http) {
      http.closeAllConnections();
      await new Promise<void>((r) => http.close(() => r()));
    }
  }
}

// ---- Pi-hole / AdGuard Home / Uptime Kuma ------------------------------------------------

/** Pi-hole v6: the first password it sees is the one set by the template (`expected`). */
export async function fakePihole(
  expected: () => string | null,
  /** The stats API answers 500 (connected, but the test never succeeds). */
  broken: () => boolean = () => false,
): Promise<FakeServer> {
  return new FakeServer().start((q, res) => {
    if (q.url === '/api/auth' && q.method === 'GET') {
      return json(res, 401, { session: { valid: false } });
    }
    if (q.url === '/api/auth' && q.method === 'POST') {
      const pw = (JSON.parse(q.body) as { password?: string }).password;
      const valid = pw !== undefined && pw === expected();
      return json(res, valid ? 200 : 401, { session: { valid, sid: valid ? 'sid-1' : null } });
    }
    if (q.url === '/api/auth' && q.method === 'DELETE') return json(res, 204, {});
    if (q.headers['x-ftl-sid'] !== 'sid-1') return json(res, 401, {});
    if (q.url === '/api/stats/summary') {
      if (broken()) return json(res, 500, {});
      return json(res, 200, {
        queries: { total: 100, blocked: 12, percent_blocked: 12 },
        gravity: { domains_being_blocked: 1000 },
      });
    }
    if (q.url === '/api/dns/blocking') return json(res, 200, { blocking: 'enabled', timer: null });
    return json(res, 404, {});
  });
}

export class FakeAdguardState {
  configured = false;
  /** configure takes effect, but the answer is a 502 (restart in the middle). */
  dropConfigureAnswer = false;
  account: { username: string; password: string } | null = null;
}

export async function fakeAdguard(state: FakeAdguardState): Promise<FakeServer> {
  return new FakeServer().start((q, res) => {
    if (q.url === '/control/install/get_addresses') {
      return state.configured ? json(res, 404, {}) : json(res, 200, { interfaces: {} });
    }
    if (q.url === '/control/install/configure' && q.method === 'POST') {
      if (state.configured) return json(res, 404, {});
      const b = JSON.parse(q.body) as { username: string; password: string };
      state.account = { username: b.username, password: b.password };
      state.configured = true;
      if (state.dropConfigureAnswer) return json(res, 502, {});
      res.statusCode = 200;
      res.end();
      return;
    }
    const a = state.account;
    const basic = a ? `Basic ${Buffer.from(`${a.username}:${a.password}`).toString('base64')}` : '';
    if (!a || q.headers.authorization !== basic) return json(res, 401, {});
    if (q.url === '/control/stats') {
      return json(res, 200, { num_dns_queries: 50, num_blocked_filtering: 5 });
    }
    if (q.url === '/control/status') {
      return json(res, 200, { protection_enabled: true, protection_disabled_duration: 0 });
    }
    if (q.url === '/control/filtering/status') {
      return json(res, 200, { filters: [{ rules_count: 100, enabled: true }] });
    }
    return json(res, 404, {});
  });
}

export async function fakeKuma(key: string): Promise<FakeServer> {
  return new FakeServer().start((q, res) => {
    if (q.url === '/') {
      res.statusCode = 302;
      res.setHeader('location', '/dashboard');
      res.end();
      return;
    }
    if (q.url === '/metrics') {
      const ok = q.headers.authorization === `Basic ${Buffer.from(`:${key}`).toString('base64')}`;
      if (!ok) return json(res, 401, {});
      res.statusCode = 200;
      res.setHeader('content-type', 'text/plain');
      res.end(
        'monitor_status{monitor_name="Web",monitor_type="http",monitor_url="https://example.org",monitor_hostname="null",monitor_port="null"} 1\n',
      );
      return;
    }
    return json(res, 404, {});
  });
}

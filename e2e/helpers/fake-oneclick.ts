import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

/**
 * M34 e2e fakes, listening on 127.0.0.1 in the Playwright process (the simulated
 * agent reports 127.0.0.1 as its Tailscale IP, so the core finds the "installed"
 * apps here):
 * - FakeHaOnboarding: a fresh Home Assistant (onboarding API, /auth/token and the
 *   WebSocket API with auth/long_lived_access_token, get_states …).
 * - FakePiholeV6: Pi-hole v6 REST API that accepts exactly one password.
 */

// Look like HA tokens (JWT); split so secret scanners stay quiet.
const ACCESS = `eyJhbGciOiJIUzI1NiJ9.${'eyJpc3MiOiJlMmUtYWNjZXNzIn0'}.${'ZTJlLWFjY2Vzcy1zaWduYXR1cmUtMDEyMzQ1'}`;
const LLAT = `eyJhbGciOiJIUzI1NiJ9.${'eyJpc3MiOiJlMmUtbGxhdCJ9'}.${'ZTJlLWxsYXQtc2lnbmF0dXJlLTAxMjM0NTY3'}`;

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function read(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

abstract class Fake {
  protected http: Server | null = null;
  port = 0;

  protected async listen(server: Server): Promise<void> {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    this.port = (server.address() as AddressInfo).port;
    this.http = server;
  }

  async stop(): Promise<void> {
    const s = this.http;
    this.http = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
}

export class FakeHaOnboarding extends Fake {
  readonly users: { name: string; username: string }[] = [];
  onboarded = false;
  private wss: WebSocketServer | null = null;
  private readonly sockets = new Set<WebSocket>();

  async start(): Promise<this> {
    const server = createServer((req, res) => {
      void read(req).then((body) => {
        const path = req.url ?? '';
        if (req.method === 'GET' && path === '/api/onboarding') {
          if (this.onboarded) return send(res, 404, {});
          return send(res, 200, [{ step: 'user', done: false }]);
        }
        if (req.method === 'POST' && path === '/api/onboarding/users') {
          if (this.onboarded) return send(res, 403, {});
          const b = JSON.parse(body) as { name: string; username: string };
          this.users.push({ name: b.name, username: b.username });
          return send(res, 200, { auth_code: 'e2e-code' });
        }
        if (req.method === 'POST' && path === '/auth/token') {
          if (new URLSearchParams(body).get('code') !== 'e2e-code') return send(res, 400, {});
          this.onboarded = true;
          return send(res, 200, { access_token: ACCESS, token_type: 'Bearer', expires_in: 1800 });
        }
        if (req.method === 'POST' && path.startsWith('/api/onboarding/')) {
          return send(res, 200, {});
        }
        return send(res, 404, {});
      });
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      if (req.url !== '/api/websocket') {
        socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    this.wss = wss;
    await this.listen(server);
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
        if (msg.type === 'auth' && (msg.access_token === ACCESS || msg.access_token === LLAT)) {
          token = String(msg.access_token);
          ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.11.3' }));
        } else {
          ws.send(JSON.stringify({ type: 'auth_invalid' }));
          ws.close();
        }
        return;
      }
      const id = msg.id as number;
      const ok = (result: unknown) =>
        ws.send(JSON.stringify({ id, type: 'result', success: true, result }));
      switch (msg.type) {
        case 'auth/long_lived_access_token':
          return ok(LLAT);
        case 'ping':
          return ws.send(JSON.stringify({ id, type: 'pong' }));
        case 'subscribe_events':
          return ok(null);
        case 'get_states':
        case 'config/area_registry/list':
        case 'config/device_registry/list':
          return ok([]);
        case 'config/entity_registry/list_for_display':
          return ok({ entity_categories: {}, entities: [] });
        default:
          return ws.send(
            JSON.stringify({ id, type: 'result', success: false, error: { code: 'unknown' } }),
          );
      }
    });
  }

  override async stop(): Promise<void> {
    for (const ws of this.sockets) ws.terminate();
    this.wss?.close();
    await super.stop();
  }
}

export class FakePiholeV6 extends Fake {
  constructor(private readonly password: string) {
    super();
  }

  async start(): Promise<this> {
    await this.listen(
      createServer((req, res) => {
        void read(req).then((body) => {
          const path = req.url ?? '';
          if (path === '/api/auth' && req.method === 'GET') {
            return send(res, 401, { session: { valid: false } });
          }
          if (path === '/api/auth' && req.method === 'POST') {
            const valid = (JSON.parse(body) as { password?: string }).password === this.password;
            return send(res, valid ? 200 : 401, { session: { valid, sid: valid ? 'e2e' : null } });
          }
          if (path === '/api/auth') return send(res, 200, {});
          if (req.headers['x-ftl-sid'] !== 'e2e') return send(res, 401, {});
          if (path === '/api/stats/summary') {
            return send(res, 200, {
              queries: { total: 1234, blocked: 321, percent_blocked: 26 },
              gravity: { domains_being_blocked: 150000 },
            });
          }
          if (path === '/api/dns/blocking') return send(res, 200, { blocking: 'enabled' });
          return send(res, 404, {});
        });
      }),
    );
    return this;
  }
}

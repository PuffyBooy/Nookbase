import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { eq } from 'drizzle-orm';
import { portForwardViewSchema, type PortForwardView } from '@hz/shared';
import { servers } from '../src/db/schema.js';
import { stepUp, type WsClient } from './agent-helpers.js';
import { gameRequest, readyGame, withGames, type GameSetup } from './games-helpers.js';
import { FakeServer, SENTINEL, type Recorded } from './integrations-helpers.js';

export const REALM = 'F!Box SOAP-Auth';
export const USER = 'hz';
export const LAN_IP = '192.168.178.20';

const md5 = (x: string) => createHash('md5').update(x).digest('hex');

function parseAuth(h: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of h.replace(/^Digest\s+/, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)) {
    out[m[1] ?? ''] = m[2] ?? m[3] ?? '';
  }
  return out;
}

const soap = (action: string, inner: string) =>
  `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>` +
  `<u:${action}Response xmlns:u="urn:x">${inner}</u:${action}Response></s:Body></s:Envelope>`;

const fault = (code: number) =>
  `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>` +
  `<s:Fault><faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail>` +
  `<UPnPError xmlns="urn:schemas-upnp-org:control-1-0"><errorCode>${code}</errorCode>` +
  `<errorDescription>x</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`;

export interface BoxMapping {
  proto: 'TCP' | 'UDP';
  port: number;
  internalPort: number;
  client: string;
  enabled: boolean;
  description: string;
  lease: number;
}

/** Every argument of a SOAP body (`<NewX>v</NewX>`). */
export function soapArgs(body: string): Record<string, string> {
  const pairs: [string, string][] = [];
  for (const m of body.matchAll(/<(New[A-Za-z]+)>([^<]*)<\/\1>/g))
    pairs.push([m[1] ?? '', m[2] ?? '']);
  return Object.fromEntries(pairs);
}

/**
 * TR-064 fake of the WAN port mapping table (no network beyond 127.0.0.1):
 * digest auth like the real box, WANIPConnection or WANPPPConnection,
 * Add/Delete/GetGeneric/Count, configurable refusal (606) and permanent-only (725).
 */
export class FakePortBox {
  readonly server = new FakeServer();
  readonly table: BoxMapping[] = [];
  readonly calls: { action: string; url: string; args: Record<string, string> }[] = [];
  nonce = 'abc123nonce';
  wan: 'ip' | 'ppp' = 'ip';
  /** UPnP error for every AddPortMapping (606: "Selbstständige Portfreigaben" off). */
  refuseAdd: number | null = null;
  permanentOnly = false;
  /** GetGenericPortMappingEntry at this index answers with a fault (partial read). */
  failIndex: number | null = null;

  constructor() {
    this.server.handler = (q, r) => this.handle(q, r);
  }

  start(): Promise<FakeServer> {
    return this.server.start();
  }

  stop(): Promise<void> {
    return this.server.stop();
  }

  added(): { action: string; url: string; args: Record<string, string> }[] {
    return this.calls.filter((c) => c.action === 'AddPortMapping');
  }

  private challenge(r: ServerResponse): void {
    r.statusCode = 401;
    r.setHeader(
      'www-authenticate',
      `Digest realm="${REALM}", nonce="${this.nonce}", algorithm=MD5, qop="auth", opaque="op4que"`,
    );
    r.end();
  }

  private handle(q: Recorded, r: ServerResponse): void {
    if (q.method === 'GET' && q.url.startsWith('/devicehostlist.lua?sid=')) {
      r.setHeader('content-type', 'text/xml');
      r.end(
        `<List><Item><IPAddress>${LAN_IP}</IPAddress><MACAddress>AA:BB:CC:DD:EE:01</MACAddress>` +
          '<Active>1</Active><HostName>heimserver</HostName><InterfaceType>Ethernet</InterfaceType></Item></List>',
      );
      return;
    }
    const h = q.headers.authorization;
    if (typeof h !== 'string') return this.challenge(r);
    const a = parseAuth(h);
    const ha1 = md5(`${USER}:${REALM}:${SENTINEL}`);
    const ha2 = md5(`POST:${a.uri ?? ''}`);
    const expected = md5(`${ha1}:${a.nonce}:${a.nc}:${a.cnonce}:auth:${ha2}`);
    if (a.username !== USER || a.nonce !== this.nonce || a.response !== expected) {
      return this.challenge(r);
    }
    const action = /#([\w-]+)"$/.exec(String(q.headers.soapaction))?.[1] ?? '';
    const args = soapArgs(q.body);
    this.calls.push({ action, url: q.url, args });
    r.setHeader('content-type', 'text/xml');
    const wanPath =
      this.wan === 'ip' ? '/upnp/control/wanipconnection1' : '/upnp/control/wanpppconn1';
    switch (`${q.url}#${action}`) {
      case '/upnp/control/deviceinfo#GetInfo':
        r.end(soap('GetInfo', '<NewModelName>FRITZ!Box 7590</NewModelName>'));
        return;
      case '/upnp/control/hosts#X_AVM-DE_GetHostListPath':
        r.end(
          soap(
            'X_AVM-DE_GetHostListPath',
            '<NewX_AVM-DE_HostListPath>/devicehostlist.lua?sid=f00dcafe</NewX_AVM-DE_HostListPath>',
          ),
        );
        return;
      case '/upnp/control/wanipconnection1#GetStatusInfo':
      case '/upnp/control/wanpppconn1#GetStatusInfo':
        r.end(
          soap(
            'GetStatusInfo',
            `<NewConnectionStatus>${q.url === wanPath ? 'Connected' : 'Unconfigured'}</NewConnectionStatus>`,
          ),
        );
        return;
    }
    if (q.url !== wanPath) {
      r.statusCode = 500;
      r.end(fault(401));
      return;
    }
    switch (action) {
      case 'GetPortMappingNumberOfEntries':
        r.end(
          soap(
            action,
            `<NewPortMappingNumberOfEntries>${this.table.length}</NewPortMappingNumberOfEntries>`,
          ),
        );
        return;
      case 'GetGenericPortMappingEntry': {
        const idx = Number(args.NewPortMappingIndex);
        if (this.failIndex === idx) {
          r.statusCode = 500;
          r.end(fault(501));
          return;
        }
        const m = this.table[idx];
        if (!m) {
          r.statusCode = 500;
          r.end(fault(713));
          return;
        }
        r.end(
          soap(
            action,
            `<NewRemoteHost></NewRemoteHost><NewExternalPort>${m.port}</NewExternalPort>` +
              `<NewProtocol>${m.proto}</NewProtocol><NewInternalPort>${m.internalPort}</NewInternalPort>` +
              `<NewInternalClient>${m.client}</NewInternalClient><NewEnabled>${m.enabled ? 1 : 0}</NewEnabled>` +
              `<NewPortMappingDescription>${m.description}</NewPortMappingDescription>` +
              `<NewLeaseDuration>${m.lease}</NewLeaseDuration>`,
          ),
        );
        return;
      }
      case 'AddPortMapping': {
        const lease = Number(args.NewLeaseDuration);
        if (this.refuseAdd !== null) {
          r.statusCode = 500;
          r.end(fault(this.refuseAdd));
          return;
        }
        if (this.permanentOnly && lease !== 0) {
          r.statusCode = 500;
          r.end(fault(725));
          return;
        }
        const proto = args.NewProtocol === 'UDP' ? 'UDP' : 'TCP';
        const port = Number(args.NewExternalPort);
        const i = this.table.findIndex((m) => m.proto === proto && m.port === port);
        const existing = i >= 0 ? this.table[i] : undefined;
        if (existing && existing.client !== args.NewInternalClient) {
          r.statusCode = 500;
          r.end(fault(718));
          return;
        }
        const entry: BoxMapping = {
          proto,
          port,
          internalPort: Number(args.NewInternalPort),
          client: args.NewInternalClient ?? '',
          enabled: args.NewEnabled === '1',
          description: args.NewPortMappingDescription ?? '',
          lease,
        };
        if (i >= 0) this.table[i] = entry;
        else this.table.push(entry);
        r.end(soap(action, ''));
        return;
      }
      case 'DeletePortMapping': {
        const proto = args.NewProtocol === 'UDP' ? 'UDP' : 'TCP';
        const i = this.table.findIndex(
          (m) => m.proto === proto && m.port === Number(args.NewExternalPort),
        );
        if (i < 0) {
          r.statusCode = 500;
          r.end(fault(714));
          return;
        }
        this.table.splice(i, 1);
        r.end(soap(action, ''));
        return;
      }
      default:
        r.statusCode = 500;
        r.end(fault(401));
    }
  }
}

export interface PortSetup {
  s: GameSetup;
  box: FakePortBox;
  view: () => Promise<PortForwardView>;
  stepUp: () => Promise<void>;
  settle: () => Promise<void>;
}

/** Games app with an enrolled home server, a configured FRITZ!Box fake and the feature on. */
export async function withPortForward(
  clients: WsClient[],
  opts: { lanIp?: boolean; enabled?: boolean; captureLogs?: boolean } = {},
): Promise<PortSetup> {
  const box = new FakePortBox();
  await box.start();
  const s = await withGames(clients, {
    modules: { fritzbox: true },
    ...(opts.captureLogs ? { captureLogs: true } : {}),
  });
  const up = () => stepUp(s.t, s.secret, s.cookie);
  const settle = async () => {
    await s.t.app.hzCore.games.idle();
    await s.t.app.hzCore.features.portforward.service.idle();
  };
  await up();
  const put = await gameRequest(s, 'PUT', '/api/fritzbox/settings', {
    url: box.server.url,
    username: USER,
    secret: SENTINEL,
  });
  if (put.statusCode !== 200) throw new Error(`fritz ${put.statusCode} ${put.body}`);
  s.t.app.hzCore.db.db
    .update(servers)
    .set({ network: 'home' })
    .where(eq(servers.id, s.serverId))
    .run();
  if (opts.enabled !== false) {
    const r = await gameRequest(s, 'PUT', '/api/portforward/settings', { enabled: true });
    if (r.statusCode !== 200) throw new Error(`enable ${r.statusCode} ${r.body}`);
  }
  if (opts.lanIp !== false) {
    const r = await gameRequest(s, 'PUT', `/api/portforward/servers/${s.serverId}`, {
      lanIp: LAN_IP,
    });
    if (r.statusCode !== 200) throw new Error(`lan ${r.statusCode} ${r.body}`);
  }
  await settle();
  return {
    s,
    box,
    stepUp: up,
    settle,
    view: async () => {
      const r = await gameRequest(s, 'GET', '/api/portforward');
      if (r.statusCode !== 200) throw new Error(`view ${r.statusCode} ${r.body}`);
      return portForwardViewSchema.parse(r.json());
    },
  };
}

/** A ready game whose forwarding is approved (step-up) and switched on. */
export async function approvedGame(p: PortSetup, name = 'survival'): Promise<string> {
  const g = await readyGame(p.s, { name });
  await p.stepUp();
  const r = await gameRequest(p.s, 'PUT', `/api/portforward/games/${g.id}`, { enabled: true });
  if (r.statusCode !== 200) throw new Error(`approve ${r.statusCode} ${r.body}`);
  await p.settle();
  return g.id;
}

import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { MqttParser, packet, parsePublish, publishPacket } from '../src/printer/mqtt.js';

/**
 * Fake Bambu printer for tests (no real device): an MQTT broker, an FTPS server
 * (implicit TLS, PASV) and the P1/A1 JPEG camera, all over TLS with a leaf
 * certificate signed by a private "BBL" CA that the printer does not send (like
 * the real one). Records every published request.
 */

export const FAKE_SERIAL = '01P00A000000001';
/** Access code of the fake (8 digits like a real printer). */
export const FAKE_CODE = ['1234', '5678'].join('');

export interface CertPair {
  key: string;
  cert: string;
  fingerprint: string;
}

let hasOpensslCache: boolean | null = null;
export function hasOpenssl(): boolean {
  if (hasOpensslCache === null) {
    try {
      execFileSync('openssl', ['version'], { stdio: 'ignore' });
      hasOpensslCache = true;
    } catch {
      hasOpensslCache = false;
    }
  }
  return hasOpensslCache;
}

function ossl(args: string[]): void {
  execFileSync('openssl', args, { stdio: 'ignore' });
}

/** CA plus a leaf signed by it (CN = serial). */
export function makeCerts(cn = FAKE_SERIAL): { ca: CertPair; leaf: CertPair } {
  const dir = mkdtempSync(join(tmpdir(), 'hz-printer-'));
  const p = (n: string) => join(dir, n);
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  ossl([
    'req',
    '-x509',
    ...ec,
    '-keyout',
    p('ca.key'),
    '-out',
    p('ca.crt'),
    '-days',
    '30',
    '-subj',
    '/CN=BBL Fake CA',
  ]);
  ossl(['req', ...ec, '-keyout', p('leaf.key'), '-out', p('leaf.csr'), '-subj', `/CN=${cn}`]);
  ossl([
    'x509',
    '-req',
    '-in',
    p('leaf.csr'),
    '-CA',
    p('ca.crt'),
    '-CAkey',
    p('ca.key'),
    '-CAcreateserial',
    '-out',
    p('leaf.crt'),
    '-days',
    '30',
  ]);
  const read = (n: string) => readFileSync(p(n), 'utf8');
  const fp = (pem: string) => new X509Certificate(pem).fingerprint256;
  return {
    ca: { key: read('ca.key'), cert: read('ca.crt'), fingerprint: fp(read('ca.crt')) },
    leaf: { key: read('leaf.key'), cert: read('leaf.crt'), fingerprint: fp(read('leaf.crt')) },
  };
}

/** Smallest valid-looking JPEG (SOI ... EOI). */
export const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

const listenTls = (server: tls.Server): Promise<number> =>
  new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );

export class FakePrinter {
  mqttPort = 0;
  ftpsPort = 0;
  cameraPort = 0;
  rtspsPort = 0;
  /** RTSP request lines with valid credentials (X1/P2S/H2 camera). */
  readonly rtspRequests: string[] = [];
  /** RTSP requests seen at all (also without or with wrong credentials). */
  rtspConnections = 0;
  readonly requests: Record<string, unknown>[] = [];
  readonly files = new Map<string, Buffer>();
  readonly logins: { user: string; password: string }[] = [];
  cameraLogins = 0;
  state: Record<string, unknown> = {
    gcode_state: 'IDLE',
    mc_percent: 0,
    mc_remaining_time: 0,
    nozzle_temper: 24.5,
    nozzle_target_temper: 0,
    bed_temper: 23,
    bed_target_temper: 0,
    chamber_temper: 25,
    spd_lvl: 2,
    lights_report: [{ node: 'chamber_light', mode: 'off' }],
    ams: {
      ams: [
        {
          id: '0',
          humidity: '4',
          temp: '24.1',
          tray: [
            { id: '0', tray_type: 'PLA', tray_color: 'FF6A00FF', remain: 80 },
            { id: '1', tray_type: 'PETG', tray_color: '000000FF', remain: -1 },
          ],
        },
      ],
      tray_now: '0',
    },
  };
  private readonly subscribers = new Set<tls.TLSSocket>();
  private readonly servers: tls.Server[] = [];
  private readonly sockets = new Set<tls.TLSSocket>();

  constructor(
    readonly certs: CertPair,
    readonly code = FAKE_CODE,
    readonly serial = FAKE_SERIAL,
  ) {}

  private server(onConn: (s: tls.TLSSocket) => void): tls.Server {
    const srv = tls.createServer({ key: this.certs.key, cert: this.certs.cert }, (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
      s.on('error', () => undefined);
      onConn(s);
    });
    this.servers.push(srv);
    return srv;
  }

  async start(): Promise<this> {
    this.mqttPort = await listenTls(this.server((s) => this.mqtt(s)));
    this.ftpsPort = await listenTls(this.server((s) => this.ftps(s)));
    this.cameraPort = await listenTls(this.server((s) => this.camera(s)));
    this.rtspsPort = await listenTls(this.server((s) => this.rtsps(s)));
    return this;
  }

  ports(): { mqtt: number; ftps: number; camera: number; rtsps: number } {
    return {
      mqtt: this.mqttPort,
      ftps: this.ftpsPort,
      camera: this.cameraPort,
      rtsps: this.rtspsPort,
    };
  }

  /** Changes fields and sends them as an incremental report (like P1/A1). */
  report(fields: Record<string, unknown>): void {
    Object.assign(this.state, fields);
    this.send({ print: fields });
  }

  /** Sends a raw report payload (tests of the normalizer). */
  send(msg: unknown): void {
    const buf = publishPacket(`device/${this.serial}/report`, Buffer.from(JSON.stringify(msg)));
    for (const s of this.subscribers) s.write(buf);
  }

  /** Drops every open connection (printer switched off). */
  dropAll(): void {
    for (const s of this.sockets) s.destroy();
  }

  async stop(): Promise<void> {
    this.dropAll();
    await Promise.all(this.servers.map((s) => new Promise((r) => s.close(() => r(null)))));
  }

  private mqtt(s: tls.TLSSocket): void {
    const parser = new MqttParser();
    s.on('data', (chunk: Buffer) => {
      for (const p of parser.push(chunk)) {
        if (p.type === 1) {
          // CONNECT: skip fixed header fields, read client id, user, password.
          let o = 2 + p.body.readUInt16BE(0) + 4;
          const read = () => {
            const n = p.body.readUInt16BE(o);
            const v = p.body.subarray(o + 2, o + 2 + n).toString('utf8');
            o += 2 + n;
            return v;
          };
          read();
          const user = read();
          const password = read();
          this.logins.push({ user, password });
          const okLogin = user === 'bblp' && password === this.code;
          s.write(packet(2, 0, Buffer.from([0, okLogin ? 0 : 5])));
          if (!okLogin) s.end();
        } else if (p.type === 8) {
          const id = p.body.readUInt16BE(0);
          this.subscribers.add(s);
          s.on('close', () => this.subscribers.delete(s));
          s.write(packet(9, 0, Buffer.from([id >> 8, id & 0xff, 0])));
        } else if (p.type === 3) {
          const m = parsePublish(p);
          if (m.topic !== `device/${this.serial}/request`) continue;
          const msg = JSON.parse(m.payload.toString('utf8')) as Record<string, unknown>;
          this.requests.push(msg);
          this.onRequest(msg);
        } else if (p.type === 12) {
          s.write(packet(13, 0, Buffer.alloc(0)));
        }
      }
    });
  }

  private onRequest(msg: Record<string, unknown>): void {
    const pr = msg.print as Record<string, unknown> | undefined;
    if ((msg.pushing as Record<string, unknown> | undefined)?.command === 'pushall') {
      this.send({ print: this.state });
      return;
    }
    switch (pr?.command) {
      case 'pause':
        this.report({ gcode_state: 'PAUSE' });
        break;
      case 'resume':
        this.report({ gcode_state: 'RUNNING' });
        break;
      case 'stop':
        this.report({ gcode_state: 'FAILED', print_error: 50348044 });
        break;
      case 'print_speed':
        this.report({ spd_lvl: Number(pr.param) });
        break;
      case 'project_file':
      case 'gcode_file':
        this.report({
          gcode_state: 'RUNNING',
          subtask_name: String(pr.subtask_name ?? pr.param),
          mc_percent: 0,
          mc_remaining_time: 90,
          layer_num: 0,
          total_layer_num: 120,
          print_error: 0,
        });
        break;
      default: {
        const sys = msg.system as Record<string, unknown> | undefined;
        if (sys?.command === 'ledctrl') {
          this.report({ lights_report: [{ node: 'chamber_light', mode: sys.led_mode }] });
        }
      }
    }
  }

  private ftps(s: tls.TLSSocket): void {
    let user = '';
    let authed = false;
    let pending: Promise<tls.TLSSocket> | null = null;
    let buf = '';
    const reply = (line: string): void => {
      s.write(`${line}\r\n`);
    };
    reply('220 Bambu FTP ready');
    const handle = async (line: string): Promise<void> => {
      const sp = line.indexOf(' ');
      const cmd = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
      const arg = sp < 0 ? '' : line.slice(sp + 1);
      if (cmd === 'USER') {
        user = arg;
        reply('331 Password required');
        return;
      }
      if (cmd === 'PASS') {
        this.logins.push({ user, password: arg });
        authed = user === 'bblp' && arg === this.code;
        reply(authed ? '230 Logged in' : '530 Login incorrect');
        return;
      }
      if (!authed) {
        reply('530 Not logged in');
        return;
      }
      switch (cmd) {
        case 'PBSZ':
        case 'PROT':
        case 'TYPE':
          reply('200 OK');
          return;
        case 'CWD':
          reply('250 OK');
          return;
        case 'PASV': {
          const data = tls.createServer({ key: this.certs.key, cert: this.certs.cert });
          this.servers.push(data);
          const port = await listenTls(data);
          pending = new Promise((resolve) =>
            data.once('secureConnection', (d) => {
              this.sockets.add(d);
              d.on('close', () => {
                this.sockets.delete(d);
                data.close();
              });
              resolve(d);
            }),
          );
          // A hostile address in the answer: the client must ignore it.
          reply(`227 Entering Passive Mode (203,0,113,9,${port >> 8},${port & 0xff})`);
          return;
        }
        case 'LIST': {
          const d = await pending;
          pending = null;
          if (!d) {
            reply('425 No data connection');
            return;
          }
          reply('150 Here comes the listing');
          const lines = [...this.files].map(
            ([n, b]) => `-rw-rw-rw- 1 root root ${b.length} Nov 28 12:00 ${n}`,
          );
          lines.push('drwxrwxrwx 1 root root 0 Nov 28 12:00 timelapse');
          lines.push('-rw-rw-rw- 1 root root 12 Nov 28 12:00 notes.txt');
          d.end(`${lines.join('\r\n')}\r\n`, () => reply('226 Transfer complete'));
          return;
        }
        case 'STOR': {
          const d = await pending;
          pending = null;
          if (!d) {
            reply('425 No data connection');
            return;
          }
          reply('150 Ok to send data');
          const chunks: Buffer[] = [];
          d.on('data', (c: Buffer) => chunks.push(c));
          d.on('end', () => {
            this.files.set(arg, Buffer.concat(chunks));
            reply('226 Transfer complete');
          });
          return;
        }
        case 'DELE':
          if (this.files.delete(arg)) reply('250 Deleted');
          else reply('550 No such file');
          return;
        case 'QUIT':
          reply('221 Bye');
          s.end();
          return;
        default:
          reply('502 Not implemented');
      }
    };
    let chain = Promise.resolve();
    s.setEncoding('utf8');
    s.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        chain = chain.then(() => handle(line));
      }
    });
  }

  private camera(s: tls.TLSSocket): void {
    let buf = Buffer.alloc(0);
    s.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length < 80) return;
      const code = buf.subarray(48, 80).toString('ascii').replace(/\0+$/, '');
      const user = buf.subarray(16, 48).toString('ascii').replace(/\0+$/, '');
      this.cameraLogins++;
      if (user !== 'bblp' || code !== this.code) {
        s.end();
        return;
      }
      const head = Buffer.alloc(16);
      head.writeUInt32LE(FAKE_JPEG.length, 0);
      s.write(Buffer.concat([head, FAKE_JPEG]));
      buf = Buffer.alloc(0);
    });
  }

  /** RTSP over TLS: one request with Basic auth, answered with the JPEG as body. */
  private rtsps(s: tls.TLSSocket): void {
    let buf = '';
    s.setEncoding('latin1');
    s.on('data', (c: string) => {
      buf += c;
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      this.rtspConnections++;
      const head = buf.slice(0, end).split('\r\n');
      buf = '';
      const auth = head.find((h) => /^authorization:/i.test(h)) ?? '';
      const want = `Basic ${Buffer.from(`bblp:${this.code}`).toString('base64')}`;
      if (auth.replace(/^authorization:\s*/i, '') !== want) {
        s.end('RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\n\r\n');
        return;
      }
      this.rtspRequests.push(head[0] ?? '');
      s.write(`RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: ${FAKE_JPEG.length}\r\n\r\n`);
      s.end(FAKE_JPEG);
    });
  }
}

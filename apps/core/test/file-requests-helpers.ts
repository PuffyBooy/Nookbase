import net from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import type { FileRequestCreate, FileRequestCreated, Modules } from '@hz/shared';
import { stepUp } from './agent-helpers.js';
import { authHeaders, completeSetup, emptyDir, makeApp, type TestApp } from './helpers.js';

export interface FrSetup {
  t: TestApp;
  cookie: string;
  secret: string;
  root: string;
  /** Quarantine below HZ_DATA_DIR (not inside the target root). */
  quarantine: string;
  req(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    url: string,
    payload?: unknown,
  ): Promise<LightMyRequestResponse>;
}

/** App with module filerequest on and its own target root. */
export async function withFileRequests(
  opts: { modules?: Partial<Modules>; env?: Record<string, string>; captureLogs?: boolean } = {},
): Promise<FrSetup> {
  const root = emptyDir();
  const t = await makeApp({
    env: { HZ_FILE_REQUEST_DIR: root, ...opts.env },
    modules: { filerequest: true, ...opts.modules },
    ...(opts.captureLogs ? { captureLogs: true } : {}),
  });
  const { cookie, secret } = await completeSetup(t);
  await t.app.hzCore.fileRequests.start();
  const req: FrSetup['req'] = (method, url, payload) =>
    t.app.inject({
      method,
      url,
      headers: authHeaders(cookie),
      ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
    });
  const quarantine = t.app.hzCore.fileRequests.store.quarantineRoot;
  return { t, cookie, secret, root, quarantine, req };
}

export const BASE_LINK: FileRequestCreate = {
  label: 'Druckdateien',
  folder: 'Drucker',
  types: ['3mf', 'stl'],
  maxMb: 1,
  maxUploads: 5,
  expires: '7d',
  printQueue: false,
};

export async function createLink(
  s: FrSetup,
  body: Partial<FileRequestCreate> = {},
): Promise<{ created: FileRequestCreated; token: string }> {
  await stepUp(s.t, s.secret, s.cookie);
  const res = await s.req('POST', '/api/file-requests', { ...BASE_LINK, ...body });
  if (res.statusCode !== 201) throw new Error(`create ${res.statusCode} ${res.body}`);
  const created = res.json<FileRequestCreated>();
  const m = /\/s\/u\/([A-Za-z0-9_-]{43})$/.exec(created.urls.tailnet);
  if (!m?.[1]) throw new Error('no token in url');
  return { created, token: m[1] };
}

/** ASCII STL (text, starts with "solid"). */
export const STL = Buffer.from('solid teil\nfacet normal 0 0 1\nendfacet\nendsolid teil\n');
/** Binary STL with one triangle: 80-byte header, count 1, 50 bytes. */
export function binaryStl(): Buffer {
  const b = Buffer.alloc(84 + 50);
  b.writeUInt32LE(1, 80);
  return b;
}
/** Smallest "3MF": a ZIP local file header. */
export const THREE_MF = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(60, 1)]);

export interface UploadOpts {
  token?: string | null;
  name?: string;
  body?: Buffer;
  size?: string | null;
  ip?: string;
  contentType?: string;
  extra?: Record<string, string>;
}

/** Guest upload in the tailnet (`/s/api/file-request/upload`). */
export function upload(s: FrSetup, o: UploadOpts = {}): Promise<LightMyRequestResponse> {
  const body = o.body ?? STL;
  const headers: Record<string, string> = {
    'content-type': o.contentType ?? 'application/octet-stream',
    'x-upload-name': encodeURIComponent(o.name ?? 'teil.stl'),
    'x-forwarded-for': o.ip ?? '203.0.113.7',
    ...o.extra,
  };
  if (o.token !== null) headers.authorization = `Upload ${o.token ?? ''}`;
  if (o.size !== null) headers['x-upload-size'] = o.size ?? String(body.length);
  return s.t.app.inject({
    method: 'POST',
    url: '/s/api/file-request/upload',
    headers,
    payload: body,
  });
}

export function info(
  s: FrSetup,
  token: string,
  ip = '203.0.113.7',
): Promise<LightMyRequestResponse> {
  return s.t.app.inject({
    method: 'GET',
    url: '/s/api/file-request',
    headers: { authorization: `Upload ${token}`, 'x-forwarded-for': ip },
  });
}

export async function enableGateway(s: FrSetup): Promise<string> {
  await stepUp(s.t, s.secret, s.cookie);
  const put = await s.req('PUT', '/api/settings/share-gateway', {
    enabled: true,
    publicUrl: 'https://hz-share.example.org',
  });
  if (put.statusCode !== 200) throw new Error(`gateway ${put.statusCode}`);
  const tok = await s.req('POST', '/api/settings/share-gateway/token');
  if (tok.statusCode !== 200) throw new Error(`gateway token ${tok.statusCode}`);
  return tok.json<{ token: string }>().token;
}

/**
 * Fake clamd: answers INSTREAM with OK, or FOUND when the stream contains `marker`.
 * Records the bytes it received.
 */
export async function fakeClamd(
  marker = 'EICAR',
  mode: 'normal' | 'error' = 'normal',
): Promise<{ addr: string; received: Buffer[]; close(): Promise<void> }> {
  const received: Buffer[] = [];
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let data = Buffer.alloc(0);
    let started = false;
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!started) {
        const nul = buf.indexOf(0);
        if (nul === -1) return;
        if (buf.subarray(0, nul).toString() !== 'zINSTREAM') {
          sock.end('UNKNOWN COMMAND\0');
          return;
        }
        started = true;
        buf = buf.subarray(nul + 1);
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          received.push(data);
          if (mode === 'error') sock.end('INSTREAM size limit exceeded. ERROR\0');
          else if (data.includes(marker)) sock.end('stream: Eicar-Test-Signature FOUND\0');
          else sock.end('stream: OK\0');
          return;
        }
        if (buf.length < 4 + len) return;
        data = Buffer.concat([data, buf.subarray(4, 4 + len)]);
        buf = buf.subarray(4 + len);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return {
    addr: `127.0.0.1:${port}`,
    received,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

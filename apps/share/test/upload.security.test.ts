import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FILE_REQUEST_MAX_BYTES } from '@hz/shared';
import { freshIp, GATEWAY_TOKEN, raw, startHarness, UPLOAD_HTML, type Harness } from './helpers.js';
import { loadUi } from '../src/static.js';
import { UPLOAD_LIMITS } from '../src/upload.js';

const TOKEN = 'Up_-' + 'u'.repeat(39);
const INFO = {
  label: 'Druckdateien',
  exts: ['.3mf', '.stl'],
  maxBytes: 1024 * 1024,
  expiresAt: '2026-12-07T12:00:00.000Z',
  remaining: 5,
};

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.close());
beforeEach(() => {
  h.coreRequests.length = 0;
  h.setCore((r) =>
    r.method === 'POST' ? { status: 201, body: { ok: true, remaining: 4 } } : { body: INFO },
  );
});

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Raw upload: body bytes and headers exactly as given. */
function post(
  body: Buffer,
  headers: Record<string, string | undefined> = {},
  path = '/s/api/file-request/upload',
): Promise<Res> {
  const u = new URL(h.url);
  const base: Record<string, string> = {
    'x-forwarded-for': freshIp(),
    authorization: `Upload ${TOKEN}`,
    'content-type': 'application/octet-stream',
    'content-length': String(body.length),
    'x-upload-size': String(body.length),
    'x-upload-name': encodeURIComponent('teil.stl'),
  };
  const all = Object.fromEntries(
    Object.entries({ ...base, ...headers }).filter(
      (e): e is [string, string] => e[1] !== undefined,
    ),
  );
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: u.hostname, port: u.port, path, method: 'POST', headers: all },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const STL = Buffer.from('solid x\nendsolid x\n');

describe('M40 gateway: upload page', () => {
  it('serves the upload page for a well-formed token path only', async () => {
    const ok = await raw(h.url, `/s/u/${TOKEN}`);
    expect(ok.status).toBe(200);
    expect(ok.body).toBe(UPLOAD_HTML);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['content-security-policy']).toContain("default-src 'self'");
    for (const p of [`/s/u/${TOKEN.slice(1)}`, `/s/u/${TOKEN}/x`, '/s/u/', `/s/u/${TOKEN}a`]) {
      expect((await raw(h.url, p)).status, p).toBe(404);
    }
    expect(h.coreRequests).toHaveLength(0);
  });
});

describe('M40 gateway: UI files', () => {
  it('a symlinked upload.html is not loaded (O_NOFOLLOW, fstat on the handle)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hz-ui-'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'nope');
    fs.symlinkSync(path.join(dir, 'secret.txt'), path.join(dir, 'upload.html'));
    const ui = loadUi(dir);
    expect(ui.index?.toString()).toBe('<!doctype html>');
    expect(ui.upload).toBeNull();
  });
});

describe('M40 gateway: info', () => {
  it('forwards only with an Upload token, with the gateway token and the client IP', async () => {
    const ip = freshIp();
    const res = await raw(h.url, '/s/api/file-request', {
      headers: { authorization: `Upload ${TOKEN}`, 'x-forwarded-for': ip, cookie: 'a=b' },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(INFO);
    const c = h.coreRequests[0];
    expect(c?.url).toBe('/api/share-gateway/file-request');
    expect(c?.headers.authorization).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(c?.headers['x-upload-token']).toBe(TOKEN);
    expect(c?.headers['x-share-client-ip']).toBe(ip);
    expect(c?.headers.cookie).toBeUndefined();
  });

  it('malformed or foreign tokens never reach the core', async () => {
    for (const authorization of [
      `Share ${TOKEN}`,
      `Upload ${TOKEN.slice(1)}`,
      'Upload ',
      `Bearer ${TOKEN}`,
    ]) {
      const res = await raw(h.url, '/s/api/file-request', { headers: { authorization } });
      expect(res.status, authorization).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'not_found' });
    }
    const q = await raw(h.url, '/s/api/file-request?x=1', {
      headers: { authorization: `Upload ${TOKEN}` },
    });
    expect(q.status).toBe(400);
    expect(h.coreRequests).toHaveLength(0);
  });

  it('refuses core answers with extra fields, tailnet names or unknown statuses', async () => {
    const call = () =>
      raw(h.url, '/s/api/file-request', { headers: { authorization: `Upload ${TOKEN}` } });
    h.setCore(() => ({ body: { ...INFO, folder: 'Drucker' } }));
    expect((await call()).status).toBe(502);
    h.setCore(() => ({ body: { ...INFO, label: 'core.tail1234.ts.net' } }));
    expect((await call()).status).toBe(502);
    h.setCore(() => ({ status: 403, body: { ok: false, error: 'not_found' } }));
    expect((await call()).status).toBe(502);
    h.setCore(() => ({ status: 410, body: { ok: false, error: 'revoked' } }));
    const gone = await call();
    expect(gone.status).toBe(410);
    expect(JSON.parse(gone.body)).toEqual({ ok: false, error: 'revoked' });
    h.setCore(() => ({ status: 410, body: { ok: false, error: 'revoked', path: '/data' } }));
    expect((await call()).status).toBe(502);
  });

  it('rate limits info calls per IP', async () => {
    const ip = freshIp();
    for (let i = 0; i < UPLOAD_LIMITS.info; i += 1) {
      await raw(h.url, '/s/api/file-request', {
        headers: { authorization: `Upload ${TOKEN}`, 'x-forwarded-for': ip },
      });
    }
    const res = await raw(h.url, '/s/api/file-request', {
      headers: { authorization: `Upload ${TOKEN}`, 'x-forwarded-for': ip },
    });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });
});

describe('M40 gateway: upload', () => {
  it('streams the body to the core with the checked headers only', async () => {
    const res = await post(STL, {
      'x-upload-name': encodeURIComponent('Größe (2).stl'),
      cookie: 'x=y',
    });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body)).toEqual({ ok: true, remaining: 4 });
    const c = h.coreRequests[0];
    expect(c?.method).toBe('POST');
    expect(c?.url).toBe('/api/share-gateway/file-request/upload');
    expect(c?.body).toBe(STL.toString('utf8'));
    expect(c?.headers['x-upload-size']).toBe(String(STL.length));
    expect(c?.headers['x-upload-name']).toBe(encodeURIComponent('Größe (2).stl'));
    expect(c?.headers['content-type']).toBe('application/octet-stream');
    expect(c?.headers.authorization).toBe(`Bearer ${GATEWAY_TOKEN}`);
    expect(c?.headers['x-upload-token']).toBe(TOKEN);
    expect(c?.headers.cookie).toBeUndefined();
  });

  it('refuses bad headers before anything reaches the core', async () => {
    const cases: [Record<string, string | undefined>, number][] = [
      [{ 'content-type': 'application/json' }, 400],
      [{ 'content-type': 'multipart/form-data; boundary=x' }, 400],
      [{ 'x-upload-size': undefined }, 411],
      [{ 'x-upload-size': '0' }, 400],
      [{ 'x-upload-size': 'abc' }, 400],
      [{ 'x-upload-size': String(FILE_REQUEST_MAX_BYTES + 1) }, 413],
      [{ 'x-upload-size': String(STL.length + 1) }, 400],
      [{ 'x-upload-name': undefined }, 400],
      [{ 'x-upload-name': '../x.stl' }, 400],
      [{ 'x-upload-name': 'a b.stl' }, 400],
      [{ authorization: `Share ${TOKEN}` }, 404],
      [{ authorization: undefined }, 404],
    ];
    for (const [headers, status] of cases) {
      const res = await post(STL, headers);
      expect(res.status, JSON.stringify(headers)).toBe(status);
      expect(JSON.parse(res.body).ok).toBe(false);
    }
    const viaGet = await raw(h.url, '/s/api/file-request/upload', {
      headers: { authorization: `Upload ${TOKEN}` },
    });
    expect(viaGet.status).toBe(404);
    const postInfo = await post(STL, {}, '/s/api/file-request');
    expect(postInfo.status).toBe(404);
    const query = await post(STL, {}, '/s/api/file-request/upload?folder=..');
    expect(query.status).toBe(400);
    expect(h.coreRequests).toHaveLength(0);
  });

  it('passes core errors through only with the fixed codes', async () => {
    h.setCore(() => ({ status: 415, body: { ok: false, error: 'type_not_allowed' } }));
    const typed = await post(STL);
    expect(typed.status).toBe(415);
    expect(JSON.parse(typed.body)).toEqual({ ok: false, error: 'type_not_allowed' });
    h.setCore(() => ({ status: 500, body: { ok: false, error: 'unavailable' } }));
    expect((await post(STL)).status).toBe(502);
    h.setCore(() => ({ status: 201, body: { ok: true, remaining: 4, path: 'Drucker/teil.stl' } }));
    expect((await post(STL)).status).toBe(502);
    h.setCore(() => ({ status: 200, body: { ok: true, remaining: 4 } }));
    expect((await post(STL)).status).toBe(502);
  });

  it('rate limits uploads per IP and per link', async () => {
    const ip = freshIp();
    const own = { 'x-forwarded-for': ip, authorization: `Upload ${'Ip_-' + 'i'.repeat(39)}` };
    for (let i = 0; i < UPLOAD_LIMITS.uploadIp; i += 1) {
      expect((await post(STL, own)).status).toBe(201);
    }
    const limited = await post(STL, own);
    expect(limited.status).toBe(429);
    expect(limited.headers.connection).toBe('close');
    // The same link from more IPs: the per-link budget runs out too.
    const other = 'Ot_-' + 'o'.repeat(39);
    for (let i = 0; i < UPLOAD_LIMITS.uploadLink; i += 1) {
      await post(STL, { authorization: `Upload ${other}` });
    }
    const linkLimited = await post(STL, { authorization: `Upload ${other}` });
    expect(linkLimited.status).toBe(429);
  });

  it('at most two uploads at a time from one IP', async () => {
    const ip = freshIp();
    const u = new URL(h.url);
    // Two uploads that send their headers and then hold the body back.
    const held = [0, 1].map((i) => {
      const req = http.request({
        host: u.hostname,
        port: u.port,
        path: '/s/api/file-request/upload',
        method: 'POST',
        headers: {
          'x-forwarded-for': ip,
          authorization: `Upload ${'Pa_-' + String(i).repeat(39)}`,
          'content-type': 'application/octet-stream',
          'content-length': String(STL.length),
          'x-upload-size': String(STL.length),
          'x-upload-name': 'teil.stl',
        },
      });
      const done = new Promise<number>((resolve, reject) => {
        req.on('response', (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
      });
      req.flushHeaders();
      req.write(STL.subarray(0, 4));
      return { req, done };
    });
    await new Promise((r) => setTimeout(r, 100));
    const third = await post(STL, { 'x-forwarded-for': ip });
    expect(third.status).toBe(503);
    expect(JSON.parse(third.body)).toMatchObject({ ok: false, error: 'busy' });
    expect((await post(STL, { 'x-forwarded-for': freshIp() })).status).toBe(201);
    for (const { req } of held) req.end(STL.subarray(4));
    for (const { done } of held) expect(await done).toBe(201);
  });

  it('never logs the token', async () => {
    await post(STL);
    await raw(h.url, `/s/u/${TOKEN}`);
    const logs = h.logs.join('\n');
    expect(logs).not.toContain(TOKEN);
    expect(logs).toContain('GET /s/u/:token');
  });
});

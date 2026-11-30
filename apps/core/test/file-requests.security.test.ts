import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FileRequestsResponse, FileUpload } from '@hz/shared';
import { auditLog } from '../src/db/schema.js';
import { readSetting } from '../src/db/settings.js';
import { stepUp } from './agent-helpers.js';
import {
  binaryStl,
  createLink,
  enableGateway,
  fakeClamd,
  info,
  STL,
  THREE_MF,
  upload,
  withFileRequests,
  type FrSetup,
} from './file-requests-helpers.js';
import { emptyDir } from './helpers.js';

const open: FrSetup[] = [];
const servers: { close(): Promise<void> }[] = [];
async function setup(opts: Parameters<typeof withFileRequests>[0] = {}): Promise<FrSetup> {
  const s = await withFileRequests(opts);
  open.push(s);
  return s;
}
afterEach(async () => {
  for (const s of open.splice(0)) await s.t.app.close();
  for (const c of servers.splice(0)) await c.close();
});

async function list(s: FrSetup): Promise<FileRequestsResponse> {
  const res = await s.req('GET', '/api/file-requests');
  expect(res.statusCode).toBe(200);
  return res.json<FileRequestsResponse>();
}

/** All files below a directory (relative paths), dot folders included. */
function files(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? files(p, base) : [p.slice(base.length + 1)];
  });
}

describe('M40 file requests: admin', () => {
  it('admin routes need a session, the module, and creating needs step-up', async () => {
    const s = await setup();
    const anon = await s.t.app.inject({ method: 'GET', url: '/api/file-requests' });
    expect(anon.statusCode).toBe(401);
    const noStepUp = await s.req('POST', '/api/file-requests', {
      label: 'x',
      folder: 'x',
      types: ['stl'],
      maxMb: 1,
      maxUploads: 1,
      expires: '1d',
    });
    expect(noStepUp.statusCode).toBe(403);
    expect(noStepUp.json<{ error: string }>().error).toBe('step_up_required');
    expect((await list(s)).links).toHaveLength(0);
  });

  it('the module is off by default, switching it on needs step-up, off hides every route', async () => {
    const s = await setup({ modules: { filerequest: false } });
    const on = await s.req('PUT', '/api/settings/modules', { filerequest: true });
    expect(on.statusCode).toBe(403);
    for (const url of ['/api/file-requests', '/s/api/file-request', '/s/u/' + 'a'.repeat(43)]) {
      const res = await s.t.app.inject({
        method: 'GET',
        url,
        headers: { cookie: `hz_session=${s.cookie}` },
      });
      expect(res.statusCode, url).toBe(404);
    }
    const up = await upload(s, { token: 'a'.repeat(43) });
    expect(up.statusCode).toBe(404);
    expect(up.json<{ error: string }>().error).toBe('module_disabled');
    // Gateway route: the bearer token first (401 like every share-gateway route), then the module.
    const gw = await enableGateway(s);
    const viaGateway = (authorization?: string) =>
      s.t.app.inject({
        method: 'GET',
        url: '/api/share-gateway/file-request',
        headers: {
          ...(authorization ? { authorization } : {}),
          'x-upload-token': 'a'.repeat(43),
          'x-share-client-ip': '203.0.113.9',
        },
      });
    expect((await viaGateway()).statusCode).toBe(401);
    const off = await viaGateway(`Bearer ${gw}`);
    expect(off.statusCode).toBe(404);
    expect(off.json()).toEqual({ ok: false, error: 'not_found' });
  });

  it('the token is shown once and only its hash is stored', async () => {
    const s = await setup();
    const { created, token } = await createLink(s);
    expect(created.urls.public).toBeNull();
    const stored = JSON.stringify(readSetting(s.t.db.db, 'filerequest.links'));
    expect(stored).not.toContain(token);
    const listed = await s.req('GET', '/api/file-requests');
    expect(listed.body).not.toContain(token);
  });

  it('refuses folder names that could leave the root', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    for (const folder of [
      '../x',
      'a/b',
      '.quarantine',
      '.',
      '..',
      'a\\b',
      '',
      'x'.repeat(49),
      'a ',
    ]) {
      const res = await s.req('POST', '/api/file-requests', {
        label: 'x',
        folder,
        types: ['stl'],
        maxMb: 1,
        maxUploads: 1,
        expires: '1d',
      });
      expect(res.statusCode, folder).toBe(400);
    }
  });

  it('refuses unknown types and limits beyond the caps', async () => {
    const s = await setup();
    await stepUp(s.t, s.secret, s.cookie);
    const base = { label: 'x', folder: 'x', maxMb: 1, maxUploads: 1, expires: '1d' };
    for (const extra of [
      { types: ['exe'] },
      { types: [] },
      { types: ['stl', 'stl'] },
      { types: ['stl'], maxMb: 1025 },
      { types: ['stl'], maxUploads: 101 },
      { types: ['stl'], expires: 'never' },
    ]) {
      const res = await s.req('POST', '/api/file-requests', { ...base, ...extra });
      expect(res.statusCode, JSON.stringify(extra)).toBe(400);
    }
  });
});

describe('M40 file requests: guest', () => {
  it('unknown, malformed, revoked, expired and full links answer like the spec says', async () => {
    const s = await setup();
    expect((await info(s, 'b'.repeat(43))).statusCode).toBe(404);
    const bad = await s.t.app.inject({
      method: 'GET',
      url: '/s/api/file-request',
      headers: { authorization: 'Share ' + 'b'.repeat(43) },
    });
    expect(bad.statusCode).toBe(404);

    const one = await createLink(s, { maxUploads: 1 });
    const ok = await info(s, one.token);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      label: 'Druckdateien',
      exts: ['.3mf', '.stl'],
      maxBytes: 1024 * 1024,
      expiresAt: one.created.link.expiresAt,
      remaining: 1,
    });
    expect((await upload(s, { token: one.token })).statusCode).toBe(201);
    const full = await upload(s, { token: one.token });
    expect(full.statusCode).toBe(410);
    expect(full.json()).toEqual({ ok: false, error: 'full' });

    const two = await createLink(s);
    const rev = await s.req('POST', `/api/file-requests/${two.created.link.id}/revoke`);
    expect(rev.statusCode).toBe(200);
    const revoked = await upload(s, { token: two.token });
    expect(revoked.statusCode).toBe(410);
    expect(revoked.json()).toEqual({ ok: false, error: 'revoked' });

    const three = await createLink(s, { expires: '1h' });
    s.t.clock.advance(60 * 60_000 + 1);
    const expired = await info(s, three.token);
    expect(expired.statusCode).toBe(410);
    expect(expired.json()).toEqual({ ok: false, error: 'expired' });
  });

  it('without a scanner every upload stays in quarantine until a step-up release', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    const res = await upload(s, { token, name: 'teil.stl' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ ok: true, remaining: 4 });
    // The guest sees nothing of the stored file.
    expect(res.body).not.toContain('teil');

    const { uploads, scanner } = await list(s);
    expect(scanner).toBe('none');
    const u = uploads[0] as FileUpload;
    expect(u).toMatchObject({
      name: 'teil.stl',
      state: 'quarantine',
      scan: 'unscanned',
      size: STL.length,
    });
    expect(files(join(s.root, 'Drucker'))).toEqual([]);
    const q = join(s.quarantine, u.linkId, u.id);
    expect(readFileSync(q).equals(STL)).toBe(true);
    expect(statSync(q).mode & 0o777).toBe(0o600);

    // The step-up of "create" has run out by now.
    s.t.clock.advance(16 * 60_000);
    const noStep = await s.req('POST', `/api/file-requests/uploads/${u.id}/release`);
    expect(noStep.statusCode).toBe(403);
    await stepUp(s.t, s.secret, s.cookie);
    const rel = await s.req('POST', `/api/file-requests/uploads/${u.id}/release`);
    expect(rel.statusCode).toBe(200);
    expect(rel.json<{ upload: FileUpload }>().upload).toMatchObject({
      state: 'released',
      path: 'Drucker/teil.stl',
    });
    expect(existsSync(q)).toBe(false);
    const dest = join(s.root, 'Drucker', 'teil.stl');
    // One handle for every look at the released file.
    const fd = openSync(dest, 'r');
    try {
      expect(readFileSync(fd).equals(STL)).toBe(true);
      expect(fstatSync(fd).mode & 0o777).toBe(0o640);
      const ino = fstatSync(fd).ino;

      // The same name again never overwrites.
      await upload(s, { token, name: 'teil.stl', body: binaryStl() });
      const second = (await list(s)).uploads[0] as FileUpload;
      await stepUp(s.t, s.secret, s.cookie);
      const rel2 = await s.req('POST', `/api/file-requests/uploads/${second.id}/release`);
      expect(rel2.json<{ upload: FileUpload }>().upload.path).toBe('Drucker/teil (2).stl');
      const again = Buffer.alloc(STL.length);
      expect(readSync(fd, again, 0, again.length, 0)).toBe(STL.length);
      expect(again.equals(STL)).toBe(true);
      expect(fstatSync(fd)).toMatchObject({ ino, nlink: 1, size: STL.length });
    } finally {
      closeSync(fd);
    }
  });

  it('sanitizes file names: never a client path, no control or bidi characters', async () => {
    const s = await setup();
    const { token } = await createLink(s, { maxUploads: 10 });
    const rlo = String.fromCharCode(0x202e);
    const cases: [string, string][] = [
      ['../../etc/passwd.stl', 'passwd.stl'],
      ['C:\\Users\\x\\con.stl', '_con.stl'],
      [`rechnung${rlo}lts.stl`, 'rechnunglts.stl'],
      ['.hidden.stl', 'hidden.stl'],
      ['a<b>|c"*?.STL', 'a_b_c_.stl'],
    ];
    for (const [raw] of cases) {
      const res = await upload(s, { token, name: raw });
      expect(res.statusCode, raw).toBe(201);
    }
    const names = (await list(s)).uploads.map((u) => u.name).reverse();
    expect(names).toEqual(cases.map(([, want]) => want));
    // Nothing was written outside the quarantine (which is not below the target root).
    expect(files(s.root)).toEqual([]);
    expect(files(s.quarantine)).toHaveLength(cases.length);
    expect(s.quarantine.startsWith(s.root)).toBe(false);
  });

  it('checks the extension and the content (magic bytes); nothing stays behind', async () => {
    const s = await setup();
    const { token } = await createLink(s, { maxUploads: 10 });
    const exe = await upload(s, { token, name: 'tool.exe', body: Buffer.from('MZ') });
    expect(exe.statusCode).toBe(415);
    expect(exe.json()).toEqual({ ok: false, error: 'type_not_allowed' });
    const noExt = await upload(s, { token, name: 'README' });
    expect(noExt.statusCode).toBe(415);
    const fake3mf = await upload(s, { token, name: 'teil.3mf', body: STL });
    expect(fake3mf.statusCode).toBe(415);
    const binInStl = await upload(s, {
      token,
      name: 'teil.stl',
      body: Buffer.from([0, 1, 2, 3, 4]),
    });
    expect(binInStl.statusCode).toBe(415);
    expect((await upload(s, { token, name: 'teil.3mf', body: THREE_MF })).statusCode).toBe(201);
    expect((await upload(s, { token, name: 'bin.stl', body: binaryStl() })).statusCode).toBe(201);
    const left = files(s.quarantine);
    expect(left).toHaveLength(2);
    expect(left.some((f) => f.endsWith('.part'))).toBe(false);
  });

  it('enforces the size: announced too big, more bytes than announced, fewer bytes', async () => {
    const s = await setup();
    const { token } = await createLink(s, { maxMb: 1 });
    const big = await upload(s, { token, size: String(1024 * 1024 + 1), body: STL });
    expect(big.statusCode).toBe(413);
    expect(big.json()).toEqual({ ok: false, error: 'too_large' });
    const huge = await upload(s, { token, size: '99999999999999', body: STL });
    expect(huge.statusCode).toBe(413);
    const missing = await upload(s, { token, size: null });
    expect(missing.statusCode).toBe(411);
    const more = await upload(s, { token, size: String(STL.length - 5) });
    expect([400, 413]).toContain(more.statusCode);
    const fewer = await upload(s, {
      token,
      size: String(STL.length + 5),
      extra: { 'content-length': String(STL.length + 5) },
    });
    expect(fewer.statusCode).toBeGreaterThanOrEqual(400);
    const mismatch = await upload(s, { token, extra: { 'content-length': '3' } });
    expect(mismatch.statusCode).toBeGreaterThanOrEqual(400);
    expect(files(s.root)).toEqual([]);
    expect(files(s.quarantine)).toEqual([]);
    expect((await list(s)).links[0]?.uploads).toBe(0);
  });

  it('wrong content type, query strings and other methods are refused', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    expect((await upload(s, { token, contentType: 'application/json' })).statusCode).toBe(400);
    expect(
      (await upload(s, { token, contentType: 'multipart/form-data; boundary=x' })).statusCode,
    ).toBe(400);
    const q = await s.t.app.inject({
      method: 'GET',
      url: '/s/api/file-request?x=1',
      headers: { authorization: `Upload ${token}` },
    });
    expect(q.statusCode).toBe(400);
    const list = await s.t.app.inject({
      method: 'GET',
      url: '/s/api/file-request/files',
      headers: { authorization: `Upload ${token}` },
    });
    expect(list.statusCode).toBe(404);
    const del = await s.t.app.inject({
      method: 'DELETE',
      url: '/s/api/file-request',
      headers: { authorization: `Upload ${token}` },
    });
    expect(del.statusCode).toBe(404);
    // A browser POST from another origin.
    const cross = await upload(s, { token, extra: { origin: 'https://evil.example' } });
    expect(cross.statusCode).toBe(403);
  });

  it('rate limits per IP, per link and unknown tokens', async () => {
    const s = await setup();
    const { token } = await createLink(s, { maxUploads: 100 });
    for (let i = 0; i < 20; i += 1) {
      expect((await upload(s, { token, ip: '198.51.100.1' })).statusCode).toBe(201);
    }
    const ipLimited = await upload(s, { token, ip: '198.51.100.1' });
    expect(ipLimited.statusCode).toBe(429);
    expect(ipLimited.headers['retry-after']).toBeDefined();
    // IPv6: one /64 counts as one client.
    for (let i = 0; i < 10; i += 1) {
      const res = await upload(s, { token, ip: `2001:db8:1:2::${i + 1}` });
      expect(res.statusCode).toBe(201);
    }
    // Per link: 30 per hour over all IPs.
    const linkLimited = await upload(s, { token, ip: '198.51.100.99' });
    expect(linkLimited.statusCode).toBe(429);

    for (let i = 0; i < 30; i += 1) await info(s, 'c'.repeat(43), '192.0.2.50');
    const guess = await info(s, 'd'.repeat(43), '192.0.2.50');
    expect(guess.statusCode).toBe(429);
  });

  it('writes with O_EXCL/O_NOFOLLOW: a symlinked folder or quarantine is never followed', async () => {
    const s = await setup();
    const outside = emptyDir();
    const { token, created } = await createLink(s);
    // The link's quarantine is a symlink to somewhere else: the upload fails.
    mkdirSync(s.quarantine, { recursive: true });
    symlinkSync(outside, join(s.quarantine, created.link.id));
    const res = await upload(s, { token });
    expect(res.statusCode).toBe(503);
    expect(readdirSync(outside)).toEqual([]);

    // Release into a folder that is a symlink: refused, the file stays in quarantine.
    const two = await createLink(s, { folder: 'Ziel' });
    symlinkSync(outside, join(s.root, 'Ziel'));
    expect((await upload(s, { token: two.token })).statusCode).toBe(201);
    const u = (await list(s)).uploads[0] as FileUpload;
    await stepUp(s.t, s.secret, s.cookie);
    const rel = await s.req('POST', `/api/file-requests/uploads/${u.id}/release`);
    expect(rel.statusCode).toBe(500);
    expect(readdirSync(outside)).toEqual([]);
    expect(lstatSync(join(s.quarantine, u.linkId, u.id)).isFile()).toBe(true);
  });

  it('records every upload in the audit log and pushes the admin', async () => {
    const s = await setup({ captureLogs: true });
    const { token } = await createLink(s);
    await upload(s, { token, name: 'teil.stl' });
    const alerts = s.t.app.hzCore.alerts.list({ state: 'all', limit: 10 });
    expect(
      alerts.some((a) => a.title.includes('teil.stl') && a.title.includes('Druckdateien')),
    ).toBe(true);
    const rows = s.t.db.db.select().from(auditLog).all();
    const up = rows.find((r) => r.action === 'file_request.uploaded');
    expect(up?.actor).toMatch(/^filerequest:/);
    expect(JSON.parse(up?.detailsJson ?? '{}')).toMatchObject({
      name: 'teil.stl',
      size: STL.length,
      ip: '203.0.113.7',
      via: 'tailnet',
    });
    expect(rows.some((r) => r.action === 'file_request.created' && r.actor === 'admin')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(token);
    // Neither the token nor the guest page path is ever logged.
    const logs = s.t.logs.join('\n');
    expect(logs).not.toContain(token);
  });
});

describe('M40 file requests: virus scan', () => {
  it('a clean file is released automatically, a finding stays in quarantine', async () => {
    const clamd = await fakeClamd();
    servers.push(clamd);
    const s = await setup({ env: { HZ_CLAMAV_ADDR: clamd.addr } });
    const { token } = await createLink(s);
    expect((await upload(s, { token, name: 'gut.stl' })).statusCode).toBe(201);
    await s.t.app.hzCore.fileRequests.idle();
    const first = await list(s);
    let { uploads } = first;
    const { scanner } = first;
    expect(scanner).toBe('clamav');
    expect(uploads[0]).toMatchObject({ name: 'gut.stl', scan: 'clean', state: 'released' });
    expect(clamd.received[0]?.equals(STL)).toBe(true);
    expect(existsSync(join(s.root, 'Drucker', 'gut.stl'))).toBe(true);

    const bad = Buffer.from('solid x\nEICAR\nendsolid x\n');
    expect((await upload(s, { token, name: 'boese.stl', body: bad })).statusCode).toBe(201);
    await s.t.app.hzCore.fileRequests.idle();
    ({ uploads } = await list(s));
    const u = uploads[0] as FileUpload;
    expect(u).toMatchObject({
      scan: 'infected',
      state: 'quarantine',
      scanDetail: 'Eicar-Test-Signature',
    });
    await stepUp(s.t, s.secret, s.cookie);
    const rel = await s.req('POST', `/api/file-requests/uploads/${u.id}/release`);
    expect(rel.statusCode).toBe(409);
    expect(existsSync(join(s.root, 'Drucker', 'boese.stl'))).toBe(false);
    const alerts = s.t.app.hzCore.alerts.list({ state: 'all', limit: 20 });
    expect(alerts.some((a) => a.level === 'warn' && a.title.includes('boese.stl'))).toBe(true);
    const del = await s.req('DELETE', `/api/file-requests/uploads/${u.id}`);
    expect(del.statusCode).toBe(200);
    expect(existsSync(join(s.quarantine, u.linkId, u.id))).toBe(false);
  });

  it('a scanner error keeps the file in quarantine (fail closed)', async () => {
    const clamd = await fakeClamd('EICAR', 'error');
    servers.push(clamd);
    const s = await setup({ env: { HZ_CLAMAV_ADDR: clamd.addr } });
    const { token } = await createLink(s);
    await upload(s, { token });
    await s.t.app.hzCore.fileRequests.idle();
    const u = (await list(s)).uploads[0] as FileUpload;
    expect(u).toMatchObject({ scan: 'failed', state: 'quarantine' });
    expect(files(join(s.root, 'Drucker'))).toEqual([]);
  });

  it('an unreachable scanner fails closed too', async () => {
    const s = await setup({ env: { HZ_CLAMAV_ADDR: '127.0.0.1:1' } });
    const { token } = await createLink(s);
    await upload(s, { token });
    await s.t.app.hzCore.fileRequests.idle();
    expect((await list(s)).uploads[0]).toMatchObject({ scan: 'failed', state: 'quarantine' });
  });

  it('HZ_CLAMAV_ADDR only accepts loopback, private IPv4 or *.ts.net', async () => {
    const { loadConfig } = await import('../src/config.js');
    const env = { HZ_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'), HZ_DATA_DIR: emptyDir() };
    for (const bad of ['8.8.8.8:3310', 'clamav.example.com:3310', '127.0.0.1', '127.0.0.1:99999']) {
      expect(() => loadConfig({ ...env, HZ_CLAMAV_ADDR: bad }), bad).toThrow();
    }
    for (const good of ['127.0.0.1:3310', '192.168.1.5:3310', 'scan.tail1234.ts.net:3310']) {
      expect(loadConfig({ ...env, HZ_CLAMAV_ADDR: good }).clamav?.port).toBe(3310);
    }
  });
});

describe('M40 file requests: through the share gateway', () => {
  it('needs the gateway token and the gateway on; the guest token comes in X-Upload-Token', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    const call = (headers: Record<string, string>, payload?: Buffer) =>
      s.t.app.inject({
        method: payload ? 'POST' : 'GET',
        url: payload ? '/api/share-gateway/file-request/upload' : '/api/share-gateway/file-request',
        headers,
        ...(payload ? { payload } : {}),
      });
    const noAuth = await call({ 'x-upload-token': token, 'x-share-client-ip': '203.0.113.9' });
    expect(noAuth.statusCode).toBe(401);
    const gw = await enableGateway(s);
    const base = {
      authorization: `Bearer ${gw}`,
      'x-upload-token': token,
      'x-share-client-ip': '203.0.113.9',
    };
    const ok = await call(base);
    expect(ok.statusCode).toBe(200);
    // The guest's own Authorization never reaches the core through the gateway.
    const viaAuth = await call({ ...base, 'x-upload-token': '' });
    expect(viaAuth.statusCode).toBe(404);
    const badIp = await call({ ...base, 'x-share-client-ip': 'nope' });
    expect(badIp.statusCode).toBe(400);
    const up = await call(
      {
        ...base,
        'content-type': 'application/octet-stream',
        'x-upload-name': 'teil.stl',
        'x-upload-size': String(STL.length),
      },
      STL,
    );
    expect(up.statusCode).toBe(201);
    const listed = await list(s);
    expect(listed.gateway).toBe(true);
    expect(listed.uploads).toHaveLength(1);

    // Gateway off: 503, nothing reaches the service.
    await stepUp(s.t, s.secret, s.cookie);
    await s.req('PUT', '/api/settings/share-gateway', { enabled: false, publicUrl: null });
    expect((await call(base)).statusCode).toBe(503);
  });

  it('a new link has a public URL once the gateway is on', async () => {
    const s = await setup();
    await enableGateway(s);
    const { created, token } = await createLink(s);
    expect(created.urls.public).toBe(`https://hz-share.example.org/s/u/${token}`);
  });
});

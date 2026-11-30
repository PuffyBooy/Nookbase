import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FILE_REQUEST_QUARANTINE_MAX_BYTES,
  FILE_REQUEST_QUARANTINE_MAX_FILES,
  type FileRequestsResponse,
  type FileUpload,
} from '@hz/shared';
import { auditLog } from '../src/db/schema.js';
import { readSetting, writeSetting } from '../src/db/settings.js';
import type { DiskProbe } from '../src/filerequest/files.js';
import { stepUp } from './agent-helpers.js';
import {
  binaryStl,
  createLink,
  enableGateway,
  info,
  STL,
  upload,
  withFileRequests,
  type FrSetup,
} from './file-requests-helpers.js';

const open: FrSetup[] = [];
async function setup(opts: Parameters<typeof withFileRequests>[0] = {}): Promise<FrSetup> {
  const s = await withFileRequests(opts);
  open.push(s);
  return s;
}
afterEach(async () => {
  for (const s of open.splice(0)) await s.t.app.close();
});

const GB = 1024 ** 3;
const plenty: DiskProbe = () => Promise.resolve({ free: 500 * GB, total: 1000 * GB });
const full: DiskProbe = () => Promise.resolve({ free: 3 * GB, total: 1000 * GB });

async function list(s: FrSetup): Promise<FileRequestsResponse> {
  const res = await s.req('GET', '/api/file-requests');
  expect(res.statusCode).toBe(200);
  return res.json<FileRequestsResponse>();
}

function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesIn(join(dir, e.name)) : [e.name],
  );
}

function audits(s: FrSetup, action: string): unknown[] {
  return s.t.db.db
    .select()
    .from(auditLog)
    .all()
    .filter((r) => r.action === action);
}

const tick = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('M40 races: the link is read again after every await', () => {
  it('a revoke while the part file is renamed wins (no lost update)', async () => {
    const s = await setup();
    const { token, created } = await createLink(s);
    const store = s.t.app.hzCore.fileRequests.store;
    const finish = store.finishPart.bind(store);
    store.finishPart = async (linkId, uploadId) => {
      // The admin revokes exactly between the content check and the record.
      const r = await s.req('POST', `/api/file-requests/${created.link.id}/revoke`);
      expect(r.statusCode).toBe(200);
      await finish(linkId, uploadId);
    };
    const res = await upload(s, { token });
    expect(res.statusCode).toBe(410);
    expect(res.json()).toEqual({ ok: false, error: 'revoked' });
    const after = await list(s);
    expect(after.links[0]).toMatchObject({ state: 'revoked', uploads: 0 });
    expect(after.uploads).toEqual([]);
    await tick();
    expect(filesIn(s.quarantine)).toEqual([]);
    expect(readSetting(s.t.db.db, 'filerequest.links')).toEqual([
      expect.objectContaining({ revokedAt: expect.any(Number) as number }),
    ]);
  });

  it('two uploads at the same time never exceed maxUploads', async () => {
    const s = await setup();
    const { token } = await createLink(s, { maxUploads: 1 });
    const [a, b] = await Promise.all([
      upload(s, { token, ip: '203.0.113.21' }),
      upload(s, { token, ip: '203.0.113.22', body: binaryStl() }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 410]);
    const after = await list(s);
    expect(after.links[0]).toMatchObject({ uploads: 1, state: 'full' });
    expect(after.uploads).toHaveLength(1);
    expect(filesIn(s.quarantine)).toHaveLength(1);
  });

  it('a release and a delete of the same file do not run at once', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    await upload(s, { token });
    const u = (await list(s)).uploads[0] as FileUpload;
    await stepUp(s.t, s.secret, s.cookie);
    const [rel, del] = await Promise.all([
      s.req('POST', `/api/file-requests/uploads/${u.id}/release`),
      s.req('DELETE', `/api/file-requests/uploads/${u.id}`),
    ]);
    expect([rel.statusCode, del.statusCode]).toContain(409);
    const state = ((await list(s)).uploads[0] as FileUpload).state;
    expect(['released', 'deleted']).toContain(state);
  });
});

describe('M40 disk safety', () => {
  it('too little free space before the upload: 503, nothing written', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    s.t.app.hzCore.fileRequests.store.probe = full;
    const res = await upload(s, { token });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ ok: false, error: 'unavailable' });
    expect(filesIn(s.quarantine)).toEqual([]);
    expect((await list(s)).links[0]?.uploads).toBe(0);
    expect(audits(s, 'file_request.rejected').length).toBeGreaterThan(0);
  });

  it('the disk fills up during a large upload: aborted, the part file removed', async () => {
    const s = await setup();
    const { token } = await createLink(s, { maxMb: 100 });
    let calls = 0;
    // Room for the checks before the upload (quarantine and target), then full.
    s.t.app.hzCore.fileRequests.store.probe = (p) => {
      calls += 1;
      return calls <= 2 ? plenty(p) : full(p);
    };
    const body = Buffer.alloc(70 * 1024 * 1024, 0x20);
    body.write('solid x\n');
    const res = await upload(s, { token, body });
    expect(res.statusCode).toBe(503);
    expect(calls).toBeGreaterThan(2);
    expect(filesIn(s.quarantine)).toEqual([]);
  });

  it('a release without room on the target is refused; the file stays', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    await upload(s, { token });
    const u = (await list(s)).uploads[0] as FileUpload;
    s.t.app.hzCore.fileRequests.store.probe = full;
    await stepUp(s.t, s.secret, s.cookie);
    const rel = await s.req('POST', `/api/file-requests/uploads/${u.id}/release`);
    expect(rel.statusCode).toBe(409);
    expect(filesIn(s.quarantine)).toHaveLength(1);
    expect(filesIn(s.root)).toEqual([]);
  });

  it('the quarantine is bounded in files and bytes over all links', async () => {
    const s = await setup();
    const { token, created } = await createLink(s);
    const fake = (i: number, size: number) => ({
      id: `q${String(i).padStart(21, '0')}`,
      linkId: created.link.id,
      linkLabel: 'x',
      folder: 'Drucker',
      printQueue: false,
      name: 'teil.stl',
      size,
      sha256: '0'.repeat(64),
      type: 'stl',
      uploadedAt: s.t.clock.t,
      scan: 'unscanned',
      scanDetail: null,
      state: 'quarantine',
      releasedAt: null,
      path: null,
      queued: false,
    });
    const many = Array.from({ length: FILE_REQUEST_QUARANTINE_MAX_FILES }, (_, i) => fake(i, 1));
    writeSetting(s.t.db.db, 'filerequest.uploads', many, s.t.clock.t);
    const byCount = await upload(s, { token, ip: '203.0.113.31' });
    expect(byCount.statusCode).toBe(503);
    writeSetting(
      s.t.db.db,
      'filerequest.uploads',
      [fake(1, FILE_REQUEST_QUARANTINE_MAX_BYTES - 10)],
      s.t.clock.t,
    );
    const byBytes = await upload(s, { token, ip: '203.0.113.32' });
    expect(byBytes.statusCode).toBe(503);
    writeSetting(s.t.db.db, 'filerequest.uploads', [], s.t.clock.t);
    expect((await upload(s, { token, ip: '203.0.113.33' })).statusCode).toBe(201);
  });

  it('files left in quarantine for 14 days are removed, with an audit entry', async () => {
    const s = await setup();
    const { token } = await createLink(s);
    await upload(s, { token });
    const svc = s.t.app.hzCore.fileRequests;
    s.t.clock.advance(13 * 24 * 3_600_000);
    expect(await svc.sweep()).toBe(0);
    s.t.clock.advance(2 * 24 * 3_600_000);
    expect(await svc.sweep()).toBe(1);
    expect(((await list(s)).uploads[0] as FileUpload).state).toBe('deleted');
    expect(filesIn(s.quarantine)).toEqual([]);
    expect(audits(s, 'file_request.quarantine_expired')).toHaveLength(1);
  });
});

describe('M40 limits per IP and duration', () => {
  it('at most two uploads at a time from one IP', async () => {
    const s = await setup();
    const links = [await createLink(s), await createLink(s), await createLink(s)];
    const ip = '203.0.113.41';
    const streams = [new PassThrough(), new PassThrough()];
    const pending = streams.map((body, i) =>
      s.t.app.inject({
        method: 'POST',
        url: '/s/api/file-request/upload',
        headers: {
          authorization: `Upload ${links[i]?.token ?? ''}`,
          'content-type': 'application/octet-stream',
          'x-upload-name': 'teil.stl',
          'x-upload-size': String(STL.length),
          'content-length': String(STL.length),
          'x-forwarded-for': ip,
        },
        payload: body,
      }),
    );
    await tick(100);
    const third = await upload(s, { token: links[2]?.token ?? '', ip });
    expect(third.statusCode).toBe(503);
    expect(third.json()).toMatchObject({ error: 'busy' });
    // Another IP still gets through.
    expect((await upload(s, { token: links[2]?.token ?? '', ip: '203.0.113.42' })).statusCode).toBe(
      201,
    );
    for (const body of streams) body.end(STL);
    for (const r of await Promise.all(pending)) expect(r.statusCode).toBe(201);
  });
});

describe('M40 module coupling', () => {
  it('in the tailnet only `filerequest` is needed; no public URL without games', async () => {
    const s = await setup();
    await enableGateway(s);
    await stepUp(s.t, s.secret, s.cookie);
    const off = await s.req('PUT', '/api/settings/modules', { games: false });
    expect(off.statusCode).toBe(200);
    const { token, created } = await createLink(s);
    expect(created.urls.public).toBeNull();
    expect((await list(s)).gateway).toBe(false);
    expect((await info(s, token)).statusCode).toBe(200);
    expect((await upload(s, { token })).statusCode).toBe(201);
    const page = await s.t.app.inject({ method: 'GET', url: `/s/u/${token}` });
    expect(page.statusCode).not.toBe(404);
    // The public way (share gateway) stays closed with games off.
    const gw = await s.t.app.inject({ method: 'GET', url: '/api/share-gateway/file-request' });
    expect(gw.statusCode).toBe(404);
    // Other share routes below /s still belong to games.
    const other = await s.t.app.inject({ method: 'GET', url: '/s/api/state' });
    expect(other.statusCode).toBe(404);
  });
});

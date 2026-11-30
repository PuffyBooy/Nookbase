import { existsSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { printJobListResponseSchema, sharePrintStatusSchema, type SharePerm } from '@hz/shared';
import { randomToken } from '../src/crypto.js';
import { alerts, gameServers, shareLinks } from '../src/db/schema.js';
import { shareTokenHash } from '../src/share/service.js';
import type { WsClient } from './agent-helpers.js';
import { emptyDir, HOST, type TestApp } from './helpers.js';
import { addTrusted, idleStatus, poll, withPrinter, type PrinterSetup } from './printer-helpers.js';
import { nextIp } from './share-helpers.js';
import { api, grantStepUp, rpcsOf } from './tasks-helpers.js';

/**
 * M30 friends' print jobs: share right `print`, admin approval always (step-up), quota per
 * link, same file checks as the admin upload, friends see only their own jobs.
 */

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(2000, 7)]);

/** A game row and a share link with these rights; returns the friend's token. */
function addLink(s: PrinterSetup, perms: SharePerm[], person = 'Lena'): string {
  const now = s.t.clock.t;
  const gameId = randomToken(12).slice(0, 16);
  const exists = s.t.db.db.select().from(gameServers).all().length > 0;
  if (!exists) {
    s.t.db.db
      .insert(gameServers)
      .values({
        id: 'gameAAAAAAAAAAAA',
        serverId: s.serverId,
        templateId: 'minecraft-java',
        name: 'welt',
        phase: 'stopped',
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }
  const token = randomToken(32);
  s.t.db.db
    .insert(shareLinks)
    .values({
      id: `link${gameId}`.slice(0, 20),
      gameId: 'gameAAAAAAAAAAAA',
      person,
      tokenHash: shareTokenHash(token),
      pinHash: null,
      permsJson: JSON.stringify(perms),
      createdAt: now,
    })
    .run();
  return token;
}

function friend(
  s: PrinterSetup,
  token: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: { bytes: Buffer; type?: string },
) {
  return s.t.app.inject({
    method,
    url: `/s/api/${path}`,
    headers: {
      host: HOST,
      'x-forwarded-for': nextIp(),
      authorization: `Share ${token}`,
      ...(method !== 'GET' ? { origin: `https://${HOST}` } : {}),
      ...(body ? { 'content-type': body.type ?? 'application/octet-stream' } : {}),
    },
    ...(body ? { payload: body.bytes } : {}),
  });
}

async function setup(quota = 2): Promise<PrinterSetup & { printerId: string }> {
  const s = await withPrinter(clients, { env: { HZ_DATA_DIR: emptyDir() } });
  t = s.t;
  const printerId = await addTrusted(s, { friendJobsPerWeek: quota });
  return { ...s, printerId };
}

const jobsDir = (s: PrinterSetup) => s.t.app.hzCore.features.printer.jobs.dir;

describe('friends print jobs (M30)', () => {
  it('a friend with print uploads, nothing starts until the admin approves with step-up', async () => {
    const s = await setup();
    const token = addLink(s, ['print']);
    const up = await friend(s, token, 'POST', 'print?name=Benchy.3mf', { bytes: ZIP });
    expect(up.statusCode, up.body).toBe(201);
    const st = sharePrintStatusSchema.parse(up.json());
    expect(st).toMatchObject({ available: true, perWeek: 2, usedThisWeek: 1 });
    expect(st.jobs).toHaveLength(1);
    expect(st.jobs[0]).toMatchObject({ fileName: 'Benchy.3mf', state: 'pending' });
    // The friend's answer never names the printer or its address.
    expect(up.body).not.toContain('192.168.');
    expect(up.body).not.toContain('Bambu');
    // Nothing on the printer yet; the admin got an alert.
    expect(rpcsOf(s, 'printer.upload.begin')).toEqual([]);
    expect(s.sim.files.size).toBe(0);
    expect(
      s.t.db.db
        .select()
        .from(alerts)
        .all()
        .some((a) => a.title.includes('Lena')),
    ).toBe(true);

    const list = printJobListResponseSchema.parse(
      (await api(s, 'GET', '/api/printer/jobs')).json(),
    );
    const id = list.jobs[0]?.id ?? '';
    expect(list.jobs[0]).toMatchObject({ person: 'Lena', state: 'pending' });
    // Approve without step-up: refused.
    const no = await api(s, 'POST', `/api/printer/jobs/${id}/approve`, {});
    expect(no.statusCode).toBe(403);
    expect(rpcsOf(s, 'printer.upload.begin')).toEqual([]);

    grantStepUp(s.t);
    const yes = await api(s, 'POST', `/api/printer/jobs/${id}/approve`, {});
    expect(yes.statusCode, yes.body).toBe(200);
    expect(yes.json()).toMatchObject({ state: 'printing' });
    const [file] = [...s.sim.files.keys()];
    expect(file).toMatch(/^F[A-Za-z0-9_-]{6}_Benchy\.3mf$/);
    expect(s.sim.files.get(file ?? '')?.equals(ZIP)).toBe(true);
    expect(rpcsOf(s, 'printer.command').at(-1)?.params).toMatchObject({
      command: { kind: 'print', job: { file } },
    });
    // The stored copy is gone once it is on the printer.
    expect(readdirSync(jobsDir(s))).toEqual([]);

    // The friend sees progress of their own job, then "finished".
    s.sim.status = idleStatus({ state: 'printing', fileName: file ?? null, progress: 30 });
    await poll(s);
    let mine = sharePrintStatusSchema.parse((await friend(s, token, 'GET', 'print')).json());
    expect(mine.jobs[0]).toMatchObject({ state: 'printing', progress: 30 });
    s.sim.status = idleStatus({ state: 'finished', fileName: file ?? null, progress: 100 });
    await poll(s);
    mine = sharePrintStatusSchema.parse((await friend(s, token, 'GET', 'print')).json());
    expect(mine.jobs[0]).toMatchObject({ state: 'finished', progress: null });
  });

  it('without the right print: 403; other friends never see the job', async () => {
    const s = await setup();
    const lena = addLink(s, ['print'], 'Lena');
    const max = addLink(s, ['power'], 'Max');
    const tom = addLink(s, ['print'], 'Tom');
    expect((await friend(s, max, 'GET', 'print')).statusCode).toBe(403);
    expect((await friend(s, max, 'POST', 'print?name=a.3mf', { bytes: ZIP })).statusCode).toBe(403);
    await friend(s, lena, 'POST', 'print?name=lena.3mf', { bytes: ZIP });
    const other = sharePrintStatusSchema.parse((await friend(s, tom, 'GET', 'print')).json());
    expect(other.jobs).toEqual([]);
    const id = printJobListResponseSchema.parse((await api(s, 'GET', '/api/printer/jobs')).json())
      .jobs[0]?.id;
    // Tom cannot withdraw Lena's job.
    expect((await friend(s, tom, 'DELETE', `print/${id}`)).statusCode).toBe(404);
    expect((await friend(s, lena, 'DELETE', `print/${id}`)).statusCode).toBe(200);
  });

  it('quota per week and waiting jobs per link; reject frees the file', async () => {
    const s = await setup(3);
    const token = addLink(s, ['print']);
    const up = (n: string) => friend(s, token, 'POST', `print?name=${n}`, { bytes: ZIP });
    expect((await up('a.3mf')).statusCode).toBe(201);
    expect((await up('b.3mf')).statusCode).toBe(201);
    // Two waiting already.
    expect((await up('c.3mf')).statusCode).toBe(409);
    const jobs = printJobListResponseSchema.parse(
      (await api(s, 'GET', '/api/printer/jobs')).json(),
    ).jobs;
    const rej = await api(s, 'POST', `/api/printer/jobs/${jobs[0]?.id}/reject`, {});
    expect(rej.json()).toMatchObject({ state: 'rejected' });
    expect(readdirSync(jobsDir(s))).toHaveLength(1);
    // The third of the week is fine (one waiting slot free again) ...
    expect((await up('c.3mf')).statusCode).toBe(201);
    for (const j of printJobListResponseSchema
      .parse((await api(s, 'GET', '/api/printer/jobs')).json())
      .jobs.filter((x) => x.state === 'pending')) {
      await api(s, 'POST', `/api/printer/jobs/${j.id}/reject`, {});
    }
    // ... the fourth is not: rejected jobs count, so nobody floods the admin.
    expect((await up('d.3mf')).statusCode).toBe(429);
    // A week later the quota is free again.
    s.t.clock.advance(8 * 86_400_000);
    expect((await up('d.3mf')).statusCode).toBe(201);
  });

  it('file checks like the admin upload: type, signature, size, name; nothing left behind', async () => {
    const s = await setup(20);
    const token = addLink(s, ['print']);
    const cases: [string, Buffer, string | undefined][] = [
      ['evil.sh', ZIP, undefined],
      ['../x.3mf', ZIP, undefined],
      ['fake.3mf', Buffer.from('not a zip at all'), undefined],
      ['nul.gcode', Buffer.from([0x47, 0, 0x31]), undefined],
      ['json.3mf', ZIP, 'application/json'],
      [`${'a'.repeat(101)}.3mf`, ZIP, undefined],
    ];
    for (const [name, bytes, type] of cases) {
      const r = await friend(s, token, 'POST', `print?name=${encodeURIComponent(name)}`, {
        bytes,
        ...(type ? { type } : {}),
      });
      expect(r.statusCode, name).toBeGreaterThanOrEqual(400);
      expect(r.statusCode, name).toBeLessThan(500);
      expect(r.body).not.toContain(name.slice(0, 20));
    }
    const ok = await friend(s, token, 'POST', 'print?name=part.gcode', {
      bytes: Buffer.from('G28\nG1 X10\n'),
    });
    expect(ok.statusCode).toBe(201);
    const dir = jobsDir(s);
    expect(readdirSync(dir).filter((f) => f.endsWith('.part'))).toEqual([]);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('off without quota or module: unavailable, nothing stored', async () => {
    const s = await setup(0);
    const token = addLink(s, ['print']);
    const st = sharePrintStatusSchema.parse((await friend(s, token, 'GET', 'print')).json());
    expect(st.available).toBe(false);
    const r = await friend(s, token, 'POST', 'print?name=a.3mf', { bytes: ZIP });
    expect(r.statusCode).toBe(503);
    expect(existsSync(jobsDir(s)) ? readdirSync(jobsDir(s)) : []).toEqual([]);
    // Admin job routes need the session and the module.
    const anon = await s.t.app.inject({
      method: 'GET',
      url: '/api/printer/jobs',
      headers: { host: HOST },
    });
    expect(anon.statusCode).toBe(401);
  });

  it('a failed send keeps the job waiting; the friend cannot approve anything', async () => {
    const s = await setup();
    const token = addLink(s, ['print']);
    await friend(s, token, 'POST', 'print?name=a.3mf', { bytes: ZIP });
    const id = printJobListResponseSchema.parse((await api(s, 'GET', '/api/printer/jobs')).json())
      .jobs[0]?.id;
    // The friend API has no approve route.
    expect((await friend(s, token, 'POST', `print/${id}/approve`)).statusCode).toBe(404);
    // Printer busy: approve fails, the job is still pending and its file still there.
    s.sim.status = idleStatus({ state: 'printing' });
    await poll(s);
    grantStepUp(s.t);
    expect((await api(s, 'POST', `/api/printer/jobs/${id}/approve`, {})).statusCode).toBe(409);
    const after = printJobListResponseSchema.parse(
      (await api(s, 'GET', '/api/printer/jobs')).json(),
    ).jobs[0];
    expect(after?.state).toBe('pending');
    expect(readdirSync(jobsDir(s))).toHaveLength(1);
  });
  it('parallel uploads of one link cannot pass the quota together', async () => {
    const s = await setup(5);
    const jobs = s.t.app.hzCore.features.printer.jobs;
    const link = { id: 'linkPAR', person: 'Lena' };
    // Uploads that hang until released: all checks must count them already.
    const gates: (() => void)[] = [];
    async function* slow(): AsyncGenerator<Buffer> {
      yield ZIP.subarray(0, 10);
      await new Promise<void>((r) => gates.push(r));
      yield ZIP.subarray(10);
    }
    const tries = Array.from({ length: 6 }, (_, i) =>
      jobs.submit(link, `p${i}.3mf`, ZIP.length, slow()).then(
        () => 'ok',
        (e: unknown) => (e as { status?: number }).status ?? 'err',
      ),
    );
    await new Promise((r) => setTimeout(r, 20));
    for (const g of gates.splice(0)) g();
    const results = await Promise.all(tries);
    // Two waiting per link at most, the rest refused before anything is stored.
    expect(results.filter((r) => r === 'ok')).toHaveLength(2);
    expect(results.filter((r) => r === 409)).toHaveLength(4);
    expect(readdirSync(jobsDir(s))).toHaveLength(2);
    // A failed upload gives its slot back.
    const rej = jobs.adminList().jobs[0]?.id ?? '';
    await jobs.reject(rej);
    await expect(
      jobs.submit(
        link,
        'bad.3mf',
        ZIP.length,
        (async function* () {
          yield Buffer.from('nope');
        })(),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      jobs.submit(
        link,
        'good.3mf',
        ZIP.length,
        (async function* () {
          yield ZIP;
        })(),
      ),
    ).resolves.toMatchObject({ state: 'pending' });
  });

  it('two approvals at the same time start one print; a deleted printer does not break the friend view', async () => {
    const s = await setup(5);
    const token = addLink(s, ['print']);
    await friend(s, token, 'POST', 'print?name=a.3mf', { bytes: ZIP });
    await friend(s, token, 'POST', 'print?name=b.3mf', { bytes: ZIP });
    const ids = printJobListResponseSchema
      .parse((await api(s, 'GET', '/api/printer/jobs')).json())
      .jobs.map((j) => j.id);
    grantStepUp(s.t);
    const res = await Promise.all(
      ids.map((id) => api(s, 'POST', `/api/printer/jobs/${id}/approve`, {})),
    );
    expect(res.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(
      rpcsOf(s, 'printer.command').filter(
        (c) => (c.params as { command?: { kind?: string } }).command?.kind === 'print',
      ),
    ).toHaveLength(1);
    // The printer is removed while the friend's job is printing.
    expect((await api(s, 'DELETE', `/api/printer/${s.printerId}`)).statusCode).toBe(204);
    const st = await friend(s, token, 'GET', 'print');
    expect(st.statusCode, st.body).toBe(200);
    const mine = sharePrintStatusSchema.parse(st.json());
    expect(mine.jobs.find((j) => j.state === 'printing')).toMatchObject({ progress: null });
  });
});

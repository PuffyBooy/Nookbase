import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stepUp } from './agent-helpers.js';
import {
  THREE_MF,
  createLink,
  upload,
  withFileRequests,
  type FrSetup,
} from './file-requests-helpers.js';
import { FILE_REQUEST_OWNER } from '../src/printer/jobs.js';

/*
 * M40 -> M30: a released .3mf/.gcode of a file request link with print queue on waits in
 * the admin print queue (approved like any job, never started by itself). The hook is
 * set only while module printer is on.
 */

let s: FrSetup | undefined;
afterEach(async () => {
  await s?.t.app.close();
  s = undefined;
});

function jobsOf(x: FrSetup) {
  const jobs = x.t.app.hzCore.features.printer.jobs;
  if (!jobs) throw new Error('no print jobs');
  return jobs;
}

async function releaseFirst(x: FrSetup): Promise<void> {
  const list = (await x.req('GET', '/api/file-requests')).json<{
    uploads: { id: string; state: string }[];
  }>();
  const u = list.uploads.find((y) => y.state === 'quarantine');
  if (!u) throw new Error('nothing in quarantine');
  await stepUp(x.t, x.secret, x.cookie);
  const r = await x.req('POST', `/api/file-requests/uploads/${u.id}/release`, {});
  expect(r.statusCode, r.body).toBe(200);
}

describe('file request print queue hook', () => {
  it('is set only while module printer is on', async () => {
    s = await withFileRequests();
    const fr = s.t.app.hzCore.fileRequests;
    expect(fr.hasPrintHook()).toBe(false);
    s.t.app.hzCore.modules.set({ printer: true });
    expect(fr.hasPrintHook()).toBe(true);
    s.t.app.hzCore.modules.set({ printer: false });
    expect(fr.hasPrintHook()).toBe(false);
  });

  it('a released 3MF of a print-queue link goes to the print queue; STL never', async () => {
    s = await withFileRequests({ modules: { printer: true } });
    const spy = vi.spyOn(jobsOf(s), 'queueFile').mockResolvedValue(undefined as never);
    const { token } = await createLink(s, { printQueue: true, types: ['3mf', 'stl'] });
    expect((await upload(s, { token, name: 'halter.3mf', body: THREE_MF })).statusCode).toBe(201);
    await releaseFirst(s);
    expect(spy).toHaveBeenCalledTimes(1);
    const arg = spy.mock.calls[0]?.[0];
    expect(arg?.name).toBe('halter.3mf');
    expect(arg?.label).toBe('Druckdateien');
    expect(path.resolve(arg?.path ?? '').startsWith(path.resolve(s.root))).toBe(true);
    const ups = (await s.req('GET', '/api/file-requests')).json<{
      uploads: { name: string; queued: boolean }[];
    }>().uploads;
    expect(ups.find((u) => u.name === 'halter.3mf')?.queued).toBe(true);

    // An STL needs slicing first: the queue refuses it, the upload is not marked queued.
    spy.mockRestore();
    expect((await upload(s, { token, name: 'teil.stl' })).statusCode).toBe(201);
    await releaseFirst(s);
    const after = (await s.req('GET', '/api/file-requests')).json<{
      uploads: { name: string; queued: boolean }[];
    }>().uploads;
    expect(after.find((u) => u.name === 'teil.stl')?.queued).toBe(false);
    expect(jobsOf(s).adminList().jobs).toHaveLength(0);
  });

  it('module printer off: released files are not queued', async () => {
    s = await withFileRequests({ modules: { printer: true } });
    const spy = vi.spyOn(jobsOf(s), 'queueFile');
    const { token } = await createLink(s, { printQueue: true, types: ['3mf'] });
    expect((await upload(s, { token, name: 'a.3mf', body: THREE_MF })).statusCode).toBe(201);
    s.t.app.hzCore.modules.set({ printer: false });
    await releaseFirst(s);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('queueFile (M30 queue)', () => {
  const printer = { id: 'prnabcdefgh', serverId: null, friendJobsPerWeek: 0 };

  it('makes a waiting job for the admin; nothing is sent; no symlinks, no other types', async () => {
    s = await withFileRequests({ modules: { printer: true } });
    const jobs = jobsOf(s);
    vi.spyOn(jobs as unknown as { target: () => unknown }, 'target').mockReturnValue(printer);
    const file = path.join(s.root, 'halter.3mf');
    fs.writeFileSync(file, THREE_MF);
    const job = await jobs.queueFile({ path: file, name: 'halter.3mf', label: 'Druckdateien' });
    expect(job).toMatchObject({
      state: 'pending',
      shareId: FILE_REQUEST_OWNER,
      person: 'Sammel-Link Druckdateien',
      bytes: THREE_MF.length,
    });
    const listed = jobs.adminList().jobs;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.state).toBe('pending');

    const link = path.join(s.root, 'link.3mf');
    fs.symlinkSync(file, link);
    await expect(jobs.queueFile({ path: link, name: 'link.3mf', label: 'x' })).rejects.toThrow();
    await expect(jobs.queueFile({ path: file, name: 'teil.stl', label: 'x' })).rejects.toThrow();
    // Not a ZIP although named .3mf: refused by the same type check as friend uploads.
    const bad = path.join(s.root, 'bad.3mf');
    fs.writeFileSync(bad, 'not a zip at all');
    await expect(jobs.queueFile({ path: bad, name: 'bad.3mf', label: 'x' })).rejects.toThrow();
    expect(jobs.adminList().jobs).toHaveLength(1);
  });
});

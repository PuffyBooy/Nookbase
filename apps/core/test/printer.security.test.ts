import { afterEach, describe, expect, it } from 'vitest';
import {
  errorResponseSchema,
  MODULES_ENABLE_STEP_UP,
  PRINTER_UPLOAD_MAX_BYTES,
  printerListResponseSchema,
} from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { authHeaders, SAME_ORIGIN, type TestApp } from './helpers.js';
import {
  addTrusted,
  CODE,
  FP_A,
  FP_B,
  idleStatus,
  poll,
  VALID,
  withPrinter,
  type PrinterSetup,
} from './printer-helpers.js';
import { TypeCheck } from '../src/printer/service.js';
import { api, grantStepUp, rpcsOf } from './tasks-helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withPrinter>[1] = {}): Promise<PrinterSetup> {
  const s = await withPrinter(clients, opts);
  t = s.t;
  return s;
}

const ID = '0123456789abcdef';
const ROUTES: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string }[] = [
  { method: 'GET', url: '/api/printer' },
  { method: 'POST', url: '/api/printer' },
  { method: 'GET', url: '/api/printer/wall' },
  { method: 'GET', url: '/api/printer/wall/camera?i=0' },
  { method: 'PUT', url: `/api/printer/${ID}` },
  { method: 'DELETE', url: `/api/printer/${ID}` },
  { method: 'POST', url: `/api/printer/${ID}/probe` },
  { method: 'POST', url: `/api/printer/${ID}/trust` },
  { method: 'POST', url: `/api/printer/${ID}/control` },
  { method: 'POST', url: `/api/printer/${ID}/stop` },
  { method: 'POST', url: `/api/printer/${ID}/print` },
  { method: 'GET', url: `/api/printer/${ID}/files` },
  { method: 'POST', url: `/api/printer/${ID}/files?name=a.3mf` },
  { method: 'DELETE', url: `/api/printer/${ID}/files/a.3mf` },
  { method: 'GET', url: `/api/printer/${ID}/camera` },
  { method: 'GET', url: `/api/printer/${ID}/history` },
];

function upload(
  s: PrinterSetup,
  id: string,
  name: string,
  body: Buffer,
  type = 'application/octet-stream',
) {
  return s.t.app.inject({
    method: 'POST',
    url: `/api/printer/${id}/files?name=${encodeURIComponent(name)}`,
    headers: { ...authHeaders(s.cookie), 'content-type': type },
    payload: body,
  });
}

const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(100, 1)]);

describe('printer security', () => {
  it('every route answers 401 without a session (camera and history included)', async () => {
    const s = await setup();
    for (const r of ROUTES) {
      const res = await s.t.app.inject({
        method: r.method,
        url: r.url,
        headers: SAME_ORIGIN,
        payload: {},
      });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(401);
    }
  });

  it('every route answers 404 module_disabled while the module is off', async () => {
    const s = await setup({ modules: { printer: false } });
    for (const r of ROUTES) {
      const res = await api(s, r.method, r.url, r.method === 'GET' ? undefined : {});
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(404);
      expect(errorResponseSchema.parse(res.json()).error).toBe('module_disabled');
    }
  });

  it('switching the module on needs step-up', () => {
    expect(MODULES_ENABLE_STEP_UP).toContain('printer');
  });

  it('a state-changing request from another origin is refused', async () => {
    const s = await setup();
    const res = await s.t.app.inject({
      method: 'POST',
      url: '/api/printer',
      headers: {
        host: 'hz.test',
        origin: 'https://evil.example',
        cookie: `hz_session=${s.cookie}`,
      },
      payload: { ...VALID, serverId: s.serverId },
    });
    expect(res.statusCode).toBe(403);
  });

  it('only private IPv4 addresses, valid serials and codes are accepted', async () => {
    const s = await setup();
    grantStepUp(s.t);
    for (const bad of [
      { host: '8.8.8.8' },
      { host: '127.0.0.1' },
      { host: '169.254.169.254' },
      { host: 'printer.local' },
      { host: '192.168.1.50:22' },
      { serial: 'abc' },
      { accessCode: '12' },
      { accessCode: 'x'.repeat(40) },
      { model: 'ender3' },
      { name: '<script>' },
      { port: 22 },
    ]) {
      const res = await api(s, 'POST', '/api/printer', { ...VALID, serverId: s.serverId, ...bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(
      s.t.db.sqlite.prepare("SELECT * FROM settings WHERE key LIKE 'printer.%'").all(),
    ).toEqual([]);
  });

  it('the access code is stored encrypted and never returned or logged', async () => {
    const s = await setup({ captureLogs: true });
    const id = await addTrusted(s);
    await poll(s);
    const bodies = [
      (await api(s, 'GET', '/api/printer')).body,
      (await api(s, 'PUT', `/api/printer/${id}`, { accessCode: CODE })).body,
      (await api(s, 'POST', `/api/printer/${id}/probe`, {})).body,
      (await api(s, 'GET', '/api/printer/wall')).body,
    ];
    for (const b of bodies) expect(b).not.toContain(CODE);
    const rows = s.t.db.sqlite.prepare('SELECT value_json AS v FROM settings').all() as {
      v: string;
    }[];
    for (const r of rows) expect(r.v).not.toContain(CODE);
    const audit = s.t.db.sqlite.prepare('SELECT details_json AS d FROM audit_log').all() as {
      d: string | null;
    }[];
    for (const a of audit) expect(a.d ?? '').not.toContain(CODE);
    expect(s.t.logs.join('\n')).not.toContain(CODE);
    // Only printer.connect carries the code to the agent.
    const withCode = s.rpcs.filter((r) => JSON.stringify(r).includes(CODE)).map((r) => r.action);
    expect(new Set(withCode)).toEqual(new Set(['printer.connect']));
  });

  it('trust stores only the fingerprints a fresh probe still shows', async () => {
    const s = await setup();
    grantStepUp(s.t);
    const res = await api(s, 'POST', '/api/printer', { ...VALID, serverId: s.serverId });
    const id = res.json<{ id: string }>().id;
    // Not trusted yet: nothing connects, control is refused.
    await poll(s);
    expect(rpcsOf(s, 'printer.connect')).toEqual([]);
    expect((await api(s, 'POST', `/api/printer/${id}/control`, { kind: 'pause' })).statusCode).toBe(
      409,
    );
    // The printer now presents another certificate than the admin confirmed.
    s.sim.fingerprint = FP_B;
    const bad = await api(s, 'POST', `/api/printer/${id}/trust`, {
      mqtt: FP_A,
      ftps: null,
      camera: null,
    });
    expect(bad.statusCode).toBe(409);
    expect(rpcsOf(s, 'printer.connect')).toEqual([]);
  });

  it('create, delete, trust and sensitive edits need step-up; cosmetic edits do not', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    const before = rpcsOf(s, 'printer.probe').length;
    // Without step-up.
    expect(
      (await api(s, 'POST', '/api/printer', { ...VALID, serverId: s.serverId })).json(),
    ).toMatchObject({ error: 'step_up_required' });
    expect((await api(s, 'DELETE', `/api/printer/${id}`)).statusCode).toBe(403);
    expect(
      (await api(s, 'POST', `/api/printer/${id}/trust`, { mqtt: FP_A, ftps: null, camera: null }))
        .statusCode,
    ).toBe(403);
    expect(rpcsOf(s, 'printer.probe').length).toBe(before);
    for (const body of [
      { accessCode: CODE },
      { host: '192.168.1.51' },
      { serial: '01P00A000000002' },
      { controlEnabled: false },
      { friendJobsPerWeek: 5 },
      { serverId: 'AAAAAAAAAAAAAAAA' },
    ]) {
      const res = await api(s, 'PUT', `/api/printer/${id}`, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(403);
    }
    // Same values as stored and cosmetic fields: no step-up.
    for (const body of [
      { name: 'Werkstatt' },
      { camera: 'none' },
      { model: 'x1' },
      { host: VALID.host, controlEnabled: true },
    ]) {
      const res = await api(s, 'PUT', `/api/printer/${id}`, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(200);
    }
    const [p] = printerListResponseSchema.parse(
      (await api(s, 'GET', '/api/printer')).json(),
    ).printers;
    expect(p).toMatchObject({ accessCodeSet: true, controlEnabled: true, friendJobsPerWeek: 0 });
    // With step-up everything works.
    grantStepUp(s.t);
    expect((await api(s, 'PUT', `/api/printer/${id}`, { friendJobsPerWeek: 5 })).statusCode).toBe(
      200,
    );
    expect((await api(s, 'DELETE', `/api/printer/${id}`)).statusCode).toBe(204);
  });

  it('control is refused while controlEnabled is off (no developer mode)', async () => {
    const s = await setup();
    const id = await addTrusted(s, { controlEnabled: false });
    grantStepUp(s.t);
    for (const [url, body] of [
      [`/api/printer/${id}/control`, { kind: 'pause' }],
      [`/api/printer/${id}/control`, { kind: 'light', on: true }],
      [`/api/printer/${id}/stop`, { confirmName: 'Bambu P2S' }],
      [`/api/printer/${id}/print`, { file: 'a.3mf' }],
    ] as const) {
      expect((await api(s, 'POST', url, body)).statusCode, url).toBe(409);
    }
    expect(rpcsOf(s, 'printer.command')).toEqual([]);
  });

  it('no free G-code or raw MQTT: unknown commands are 400 and never reach the agent', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    for (const body of [
      { kind: 'gcode', line: 'M104 S300' },
      { kind: 'stop' },
      { kind: 'print', job: { file: 'a.3mf' } },
      { kind: 'raw', payload: {} },
      { kind: 'speed', level: 'warp' },
    ]) {
      expect(
        (await api(s, 'POST', `/api/printer/${id}/control`, body)).statusCode,
        JSON.stringify(body),
      ).toBe(400);
    }
    grantStepUp(s.t);
    for (const file of ['../etc/x.3mf', 'a/b.3mf', 'x.stl', 'x.3mf\r\nDELE y.3mf']) {
      expect((await api(s, 'POST', `/api/printer/${id}/print`, { file })).statusCode, file).toBe(
        400,
      );
    }
    expect(rpcsOf(s, 'printer.command')).toEqual([]);
  });

  it('upload: only .3mf (ZIP) and .gcode (text), no path in the name, size limited', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    for (const name of ['../x.3mf', 'a/b.3mf', 'x.exe', 'x.stl', '.x.3mf', 'x.3mf.sh']) {
      expect((await upload(s, id, name, ZIP)).statusCode, name).toBe(400);
    }
    // .3mf that is not a ZIP, .gcode with binary content.
    expect((await upload(s, id, 'x.3mf', Buffer.from('MZ\u0090\u0000binary'))).statusCode).toBe(
      400,
    );
    expect((await upload(s, id, 'x.gcode', Buffer.from([0x47, 0x31, 0, 0]))).statusCode).toBe(400);
    expect([400, 415]).toContain(
      (await upload(s, id, 'x.3mf', ZIP, 'application/json')).statusCode,
    );
    expect((await upload(s, id, 'x.3mf', ZIP, 'text/plain')).statusCode).toBe(415);
    // Announced size above the limit: refused before anything reaches the agent.
    const big = await s.t.app.inject({
      method: 'POST',
      url: `/api/printer/${id}/files?name=big.3mf`,
      headers: {
        ...authHeaders(s.cookie),
        'content-type': 'application/octet-stream',
        'content-length': String(PRINTER_UPLOAD_MAX_BYTES + 1),
      },
      payload: ZIP,
    });
    expect([400, 413]).toContain(big.statusCode);
    expect(s.sim.files.size).toBe(0);
    // Refused uploads after begin were aborted on the agent.
    expect(rpcsOf(s, 'printer.upload.abort').length).toBe(rpcsOf(s, 'printer.upload.begin').length);
    expect((await upload(s, id, 'ok.gcode', Buffer.from('G28\nG1 X10\n'))).statusCode).toBe(200);
  });

  it('only files the Zentrale uploaded can be deleted', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    s.sim.files.set('foreign.3mf', ZIP);
    expect((await api(s, 'DELETE', `/api/printer/${id}/files/foreign.3mf`)).statusCode).toBe(403);
    expect(s.sim.files.has('foreign.3mf')).toBe(true);
    expect(rpcsOf(s, 'printer.file.delete')).toEqual([]);
  });

  it('an upload never overwrites a file on the SD card the Zentrale did not put there', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    s.sim.files.set('foreign.3mf', Buffer.from('theirs'));
    const r = await upload(s, id, 'foreign.3mf', ZIP);
    expect(r.statusCode).toBe(409);
    expect(s.sim.files.get('foreign.3mf')?.toString()).toBe('theirs');
    expect(rpcsOf(s, 'printer.upload.begin')).toEqual([]);
    // An own file may be replaced.
    expect((await upload(s, id, 'mine.3mf', ZIP)).statusCode).toBe(200);
    expect((await upload(s, id, 'mine.3mf', ZIP)).statusCode).toBe(200);
  });

  it('file type check: a .3mf head split over small chunks, NUL in any .gcode chunk', () => {
    const zip = new TypeCheck('a.3mf');
    expect(zip.push(Buffer.from([0x50]))).toBe(true);
    expect(zip.done()).toBe(false);
    expect(zip.push(Buffer.from([0x4b, 3]))).toBe(true);
    expect(zip.push(Buffer.from([4, 9, 9]))).toBe(true);
    expect(zip.done()).toBe(true);
    const bad = new TypeCheck('b.3mf');
    expect(bad.push(Buffer.from([0x50, 0x4b]))).toBe(true);
    expect(bad.push(Buffer.from('xy'))).toBe(false);
    // Too short to tell: not done, the caller refuses it.
    const short = new TypeCheck('c.3mf');
    short.push(Buffer.from([0x50, 0x4b]));
    expect(short.done()).toBe(false);
    const g = new TypeCheck('d.gcode');
    expect(g.push(Buffer.from('G28\n'))).toBe(true);
    expect(g.push(Buffer.from([0x47, 0, 0x31]))).toBe(false);
  });

  it('camera: only through the agent, not without ffmpeg or camera; the wall cookie is limited to the wall routes', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    // P2S profile: RTSPS, the agent has no ffmpeg -> 404 without asking it.
    s.sim.status = idleStatus({ cameraState: 'no_ffmpeg' });
    await poll(s);
    expect((await api(s, 'GET', `/api/printer/${id}/camera`)).statusCode).toBe(404);
    expect(rpcsOf(s, 'printer.camera')).toEqual([]);
    // Camera switched off by the admin: 404 as well.
    s.sim.status = idleStatus();
    await poll(s);
    expect((await api(s, 'PUT', `/api/printer/${id}`, { camera: 'none' })).statusCode).toBe(200);
    expect((await api(s, 'GET', `/api/printer/${id}/camera`)).statusCode).toBe(404);
    expect(rpcsOf(s, 'printer.camera')).toEqual([]);
    // With ffmpeg the frame comes through the agent.
    expect((await api(s, 'PUT', `/api/printer/${id}`, { camera: 'rtsps' })).statusCode).toBe(200);
    const img = await api(s, 'GET', `/api/printer/${id}/camera`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(rpcsOf(s, 'printer.camera')).toHaveLength(1);
    // A forged wall cookie does not open admin routes.
    const res = await s.t.app.inject({
      method: 'GET',
      url: `/api/printer/${id}/camera`,
      headers: { host: 'hz.test', cookie: 'hz_wall=forged' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('commands while printing are not queued for a busy printer', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    s.sim.status = idleStatus({ state: 'printing' });
    await poll(s);
    grantStepUp(s.t);
    expect((await api(s, 'POST', `/api/printer/${id}/print`, { file: 'a.3mf' })).statusCode).toBe(
      409,
    );
  });
});

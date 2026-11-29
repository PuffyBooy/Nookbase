import { afterEach, describe, expect, it } from 'vitest';
import {
  printerHistoryResponseSchema,
  printerListResponseSchema,
  printerViewSchema,
  printerWallResponseSchema,
} from '@hz/shared';
import type { WsClient } from './agent-helpers.js';
import { authHeaders, type TestApp } from './helpers.js';
import {
  addTrusted,
  FP_A,
  idleStatus,
  JPEG,
  poll,
  withPrinter,
  type PrinterSetup,
} from './printer-helpers.js';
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

const list = async (s: PrinterSetup) =>
  printerListResponseSchema.parse((await api(s, 'GET', '/api/printer')).json()).printers;

describe('printer (M30 acceptance against the simulated agent)', () => {
  it('connects after the certificate is confirmed and shows live status and progress', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    const connect = s.sim.connects[0];
    expect(connect?.params).toMatchObject({ printerId: id, host: '192.168.1.50', model: 'p2s' });
    // P2S defaults to an RTSPS camera (port 322, pinned like the other ports).
    expect(connect?.params).toMatchObject({
      camera: 'rtsps',
      pins: { camera: { fingerprint: FP_A } },
    });
    // The probe asked for the camera port of this model.
    expect(s.sim.probes.at(-1)).toMatchObject({ camera: 'rtsps' });
    s.sim.status = idleStatus({
      state: 'printing',
      fileName: 'Benchy',
      progress: 42,
      remainingMin: 61,
      layer: 50,
      totalLayers: 120,
    });
    await poll(s);
    const [p] = await list(s);
    expect(p?.live).toMatchObject({ state: 'printing', progress: 42, remainingMin: 61, layer: 50 });
    expect(p?.live?.finishAt).toBe(new Date(s.t.clock.t + 61 * 60_000).toISOString());
    expect(p?.problem).toBeNull();
    // The agent session is reused, not reconnected on every poll.
    await poll(s);
    expect(s.sim.connects.length).toBe(1);
  });

  it('a finished print sends a push entry and lands in the history', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    s.sim.status = idleStatus({
      state: 'printing',
      fileName: 'Benchy',
      progress: 10,
      remainingMin: 30,
    });
    await poll(s);
    s.t.clock.advance(30 * 60_000);
    s.sim.status = idleStatus({
      state: 'finished',
      fileName: 'Benchy',
      progress: 100,
      remainingMin: 0,
      totalLayers: 120,
    });
    await poll(s);
    const alerts = s.t.db.sqlite
      .prepare("SELECT key, level, title FROM alerts WHERE key LIKE 'printer:%'")
      .all() as { key: string; level: string; title: string }[];
    expect(alerts).toContainEqual({
      key: `printer:${id}:finished`,
      level: 'info',
      title: 'Bambu P2S: Druck fertig',
    });
    const h = printerHistoryResponseSchema.parse(
      (await api(s, 'GET', `/api/printer/${id}/history`)).json(),
    );
    expect(h.entries[0]).toMatchObject({
      fileName: 'Benchy',
      outcome: 'finished',
      durationMin: 30,
      layers: 120,
    });
    expect(h.stats).toMatchObject({ prints: 1, finished: 1 });
    // Polling again does not log a second entry.
    await poll(s);
    expect(
      printerHistoryResponseSchema.parse((await api(s, 'GET', `/api/printer/${id}/history`)).json())
        .entries.length,
    ).toBe(1);
  });

  it('pause and resume work; an own pause raises no alert, a printer pause does', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    s.sim.status = idleStatus({ state: 'printing', fileName: 'Benchy' });
    await poll(s);
    expect((await api(s, 'POST', `/api/printer/${id}/control`, { kind: 'pause' })).statusCode).toBe(
      204,
    );
    await poll(s);
    expect((await list(s))[0]?.live?.state).toBe('paused');
    const paused = () =>
      s.t.db.sqlite.prepare("SELECT count(*) AS n FROM alerts WHERE key LIKE '%:paused'").get() as {
        n: number;
      };
    expect(paused().n).toBe(0);
    expect(
      (await api(s, 'POST', `/api/printer/${id}/control`, { kind: 'resume' })).statusCode,
    ).toBe(204);
    await poll(s);
    expect((await list(s))[0]?.live?.state).toBe('printing');
    s.t.clock.advance(5 * 60_000);
    s.sim.status = { ...s.sim.status, state: 'paused', hms: ['HMS_0700_2000_0002_0001'] };
    await poll(s);
    expect(paused().n).toBe(1);
    const cmds = rpcsOf(s, 'printer.command').map(
      (r) => (r.params as { command: unknown }).command,
    );
    expect(cmds).toEqual([{ kind: 'pause' }, { kind: 'resume' }]);
  });

  it('cancel needs step-up and the name, then logs a cancelled print', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    s.sim.status = idleStatus({ state: 'printing', fileName: 'Benchy' });
    await poll(s);
    expect(
      (await api(s, 'POST', `/api/printer/${id}/stop`, { confirmName: 'Bambu P2S' })).statusCode,
    ).toBe(403);
    grantStepUp(s.t);
    expect(
      (await api(s, 'POST', `/api/printer/${id}/stop`, { confirmName: 'falsch' })).statusCode,
    ).toBe(400);
    expect(
      (await api(s, 'POST', `/api/printer/${id}/stop`, { confirmName: 'Bambu P2S' })).statusCode,
    ).toBe(204);
    await poll(s);
    const h = printerHistoryResponseSchema.parse(
      (await api(s, 'GET', `/api/printer/${id}/history`)).json(),
    );
    expect(h.entries[0]?.outcome).toBe('cancelled');
  });

  it('uploads a .3mf through the agent in chunks and starts it with step-up', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    const body = Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(1_200_000, 1)]);
    const up = await s.t.app.inject({
      method: 'POST',
      url: `/api/printer/${id}/files?name=Benchy.3mf`,
      headers: { ...authHeaders(s.cookie), 'content-type': 'application/octet-stream' },
      payload: body,
    });
    expect(up.statusCode, up.body).toBe(200);
    expect(s.sim.files.get('Benchy.3mf')?.equals(body)).toBe(true);
    expect(rpcsOf(s, 'printer.upload.chunk').length).toBe(3);
    expect(up.json<{ files: { name: string; ours: boolean }[] }>().files).toEqual([
      { name: 'Benchy.3mf', bytes: body.length, modifiedAt: null, ours: true },
    ]);
    const job = { file: 'Benchy.3mf', plate: 1, useAms: true, amsMapping: [0], bedLeveling: true };
    expect((await api(s, 'POST', `/api/printer/${id}/print`, job)).statusCode).toBe(403);
    grantStepUp(s.t);
    expect((await api(s, 'POST', `/api/printer/${id}/print`, job)).statusCode).toBe(204);
    await poll(s);
    expect((await list(s))[0]?.live?.state).toBe('printing');
    // Busy: a second print is refused.
    expect((await api(s, 'POST', `/api/printer/${id}/print`, job)).statusCode).toBe(409);
    expect((await api(s, 'DELETE', `/api/printer/${id}/files/Benchy.3mf`)).statusCode).toBe(204);
    expect(s.sim.files.size).toBe(0);
  });

  it('wall: remaining time and camera frame without ids or addresses', async () => {
    const s = await setup();
    await addTrusted(s, { model: 'p1' });
    s.sim.status = idleStatus({
      state: 'printing',
      fileName: 'Benchy',
      progress: 50,
      remainingMin: 20,
    });
    await poll(s);
    const res = await api(s, 'GET', '/api/printer/wall');
    const w = printerWallResponseSchema.parse(res.json());
    expect(w.printers[0]).toMatchObject({
      name: 'Bambu P2S',
      online: true,
      remainingMin: 20,
      camera: true,
    });
    expect(res.body).not.toContain('192.168.1.50');
    expect(res.body).not.toContain('01P00A000000001');
    const cam = await s.t.app.inject({
      method: 'GET',
      url: '/api/printer/wall/camera?i=0',
      headers: authHeaders(s.cookie),
    });
    expect(cam.statusCode).toBe(200);
    expect(cam.headers['content-type']).toBe('image/jpeg');
    expect(cam.rawPayload.equals(JPEG)).toBe(true);
  });

  it('reconnects when the agent lost the session, marks old agents', async () => {
    const s = await setup();
    await addTrusted(s);
    s.sim.forgetOnce = true;
    await poll(s);
    expect(s.sim.connects.length).toBe(2);
    s.sim.outdated = true;
    await poll(s);
    expect((await list(s))[0]?.problem).toBe('agent_outdated');
  });

  it('changing the host drops the access code and the pinned certificates', async () => {
    const s = await setup();
    const id = await addTrusted(s);
    grantStepUp(s.t);
    const res = await api(s, 'PUT', `/api/printer/${id}`, { host: '192.168.1.51' });
    const v = printerViewSchema.parse(res.json());
    expect(v).toMatchObject({
      accessCodeSet: false,
      pins: { mqtt: null, ftps: null, camera: null },
      problem: 'no_code',
    });
  });
});

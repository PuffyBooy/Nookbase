import type { Modules, PrinterStatusData } from '@hz/shared';
import type { Received, WsClient } from './agent-helpers.js';
import type { TestApp } from './helpers.js';
import { api, grantStepUp, ok, rpcFail, withAutomation, type AutoSetup } from './tasks-helpers.js';

/** Ends the step-up of every session (the next sensitive call is refused again). */
export function dropStepUp(t: TestApp): void {
  t.db.sqlite.prepare('UPDATE sessions SET step_up_until = NULL').run();
}

/** Fingerprints/PEM the simulated printer presents (fake values, never real keys). */
export const FP_A = `${'AA:'.repeat(31)}AA`;
export const FP_B = `${'BB:'.repeat(31)}BB`;
export const PEM = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(64)}\n-----END CERTIFICATE-----\n`;
/** Access code used in tests (built so no scanner sees a literal secret). */
export const CODE = ['8642', '9753'].join('');
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 0xff, 0xd9]);

export function idleStatus(over: Partial<PrinterStatusData> = {}): PrinterStatusData {
  return {
    connection: 'online',
    lastReportAt: '2026-11-25T12:00:00.000Z',
    state: 'idle',
    fileName: null,
    progress: null,
    remainingMin: null,
    layer: null,
    totalLayers: null,
    nozzle: { current: 24, target: 0 },
    bed: { current: 23, target: 0 },
    chamber: null,
    speed: 'standard',
    light: false,
    ams: [],
    errorCode: 0,
    hms: [],
    cameraState: 'ready',
    ...over,
  };
}

/** Simulated agent with one printer behind it. */
export interface SimPrinter {
  status: PrinterStatusData;
  fingerprint: string;
  files: Map<string, Buffer>;
  uploads: Map<string, { name: string; chunks: Buffer[] }>;
  connects: Received[];
  /** Params of every printer.probe. */
  probes: unknown[];
  /** Answer printer.* with not_allowed (old agent). */
  outdated: boolean;
  /** printer.status answers not_found once (agent restarted). */
  forgetOnce: boolean;
}

export interface PrinterSetup extends AutoSetup {
  sim: SimPrinter;
}

function handle(sim: SimPrinter, m: Received): Record<string, unknown> | null {
  const action = m.action as string;
  if (!action.startsWith('printer.')) return null;
  if (sim.outdated) return rpcFail(m, 'not_allowed', 'action not allowed');
  const p = m.params as Record<string, unknown>;
  const cert = {
    fingerprint: sim.fingerprint,
    subject: '01P00A000000001',
    issuer: 'BBL CA',
    validTo: '2036-01-01T00:00:00.000Z',
    pem: PEM,
  };
  switch (action) {
    case 'printer.probe':
      sim.probes.push(m.params);
      return ok(m, { mqtt: cert, ftps: cert, camera: cert });
    case 'printer.connect':
      sim.connects.push(m);
      return ok(m, sim.status);
    case 'printer.status':
      if (sim.forgetOnce) {
        sim.forgetOnce = false;
        return rpcFail(m, 'not_found', 'printer not connected');
      }
      return ok(m, sim.status);
    case 'printer.command': {
      const c = p.command as { kind: string; job?: { file: string } };
      if (c.kind === 'pause') sim.status = { ...sim.status, state: 'paused' };
      if (c.kind === 'resume') sim.status = { ...sim.status, state: 'printing' };
      if (c.kind === 'stop') sim.status = { ...sim.status, state: 'failed', errorCode: 0x0300400c };
      if (c.kind === 'print') {
        sim.status = {
          ...sim.status,
          state: 'printing',
          fileName: c.job?.file ?? null,
          progress: 0,
          remainingMin: 90,
        };
      }
      return ok(m, null);
    }
    case 'printer.files':
      return ok(m, {
        files: [...sim.files].map(([name, b]) => ({ name, bytes: b.length, modifiedAt: null })),
      });
    case 'printer.file.delete':
      sim.files.delete(p.name as string);
      return ok(m, null);
    case 'printer.upload.begin':
      sim.uploads.set(p.uploadId as string, { name: p.name as string, chunks: [] });
      return ok(m, null);
    case 'printer.upload.chunk':
      sim.uploads.get(p.uploadId as string)?.chunks.push(Buffer.from(p.data as string, 'base64'));
      return ok(m, null);
    case 'printer.upload.end': {
      const u = sim.uploads.get(p.uploadId as string);
      if (u) sim.files.set(u.name, Buffer.concat(u.chunks));
      sim.uploads.delete(p.uploadId as string);
      return ok(m, null);
    }
    case 'printer.upload.abort':
      sim.uploads.delete(p.uploadId as string);
      return ok(m, null);
    case 'printer.camera':
      return ok(m, { jpeg: JPEG.toString('base64'), at: '2026-11-25T12:00:00.000Z' });
    default:
      return ok(m, null);
  }
}

export async function withPrinter(
  clients: WsClient[],
  opts: { modules?: Partial<Modules>; captureLogs?: boolean; env?: Record<string, string> } = {},
): Promise<PrinterSetup> {
  const sim: SimPrinter = {
    status: idleStatus(),
    fingerprint: FP_A,
    files: new Map(),
    uploads: new Map(),
    connects: [],
    probes: [],
    outdated: false,
    forgetOnce: false,
  };
  const s = await withAutomation(clients, {
    modules: { printer: true, ...opts.modules },
    ...(opts.captureLogs ? { captureLogs: true } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    reply: (m) => handle(sim, m),
  });
  return { ...s, sim };
}

export const VALID = {
  name: 'Bambu P2S',
  model: 'p2s',
  host: '192.168.1.50',
  serial: '01P00A000000001',
  accessCode: CODE,
  controlEnabled: true,
};

export async function settlePrinter(t: TestApp): Promise<void> {
  await t.app.hzCore.features.printer.idle();
}

/** One poll round on the fake clock. */
export async function poll(s: AutoSetup): Promise<void> {
  s.t.clock.advance(5_000);
  await s.t.app.hzCore.scheduler.tick();
  await settlePrinter(s.t);
}

/** Creates the printer and confirms its certificate; returns its id. */
export async function addTrusted(
  s: PrinterSetup,
  over: Record<string, unknown> = {},
): Promise<string> {
  // Create and trust need step-up; it is dropped again afterwards, so tests see the refusal.
  grantStepUp(s.t);
  const res = await api(s, 'POST', '/api/printer', { ...VALID, serverId: s.serverId, ...over });
  if (res.statusCode !== 201) throw new Error(`create ${res.statusCode} ${res.body}`);
  const id = res.json<{ id: string }>().id;
  const probe = await api(s, 'POST', `/api/printer/${id}/probe`, {});
  if (probe.statusCode !== 200) throw new Error(`probe ${probe.statusCode}`);
  const trust = await api(s, 'POST', `/api/printer/${id}/trust`, {
    mqtt: FP_A,
    ftps: FP_A,
    camera: FP_A,
  });
  if (trust.statusCode !== 200) throw new Error(`trust ${trust.statusCode} ${trust.body}`);
  dropStepUp(s.t);
  await settlePrinter(s.t);
  return id;
}

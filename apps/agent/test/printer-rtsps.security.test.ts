import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { printerStatusDataSchema } from '@hz/shared';
import { handlers, type ActionContext } from '../src/actions/index.js';
import { makeSpawner, spawnFile } from '../src/exec.js';
import { createLogger } from '../src/log.js';
import { PrinterManager, type PrinterConfig } from '../src/printer/manager.js';
import { ffmpegArgs, findFfmpeg, type FfmpegCmd } from '../src/printer/rtsps.js';
import {
  FAKE_CODE,
  FAKE_JPEG,
  FAKE_SERIAL,
  FakePrinter,
  hasOpenssl,
  makeCerts,
  type CertPair,
} from './printer-fake.js';

/** M30: RTSPS camera (X1/P2S/H2) through the pinned local bridge and a fake ffmpeg. */

const FAKE_FFMPEG: FfmpegCmd = {
  cmd: process.execPath,
  prefix: [fileURLToPath(new URL('./fake-ffmpeg.mjs', import.meta.url))],
  // Test spawner with its own allowlist (only node); production uses spawnFile + PROGRAMS.
  spawn: makeSpawner(new Set([process.execPath])),
};

let leaf: CertPair;
let other: CertPair;
const fakes: FakePrinter[] = [];
const managers: PrinterManager[] = [];

beforeAll(() => {
  if (!hasOpenssl()) return;
  leaf = makeCerts().leaf;
  other = makeCerts().leaf;
});

afterEach(async () => {
  for (const m of managers.splice(0)) m.closeAll();
  await Promise.all(fakes.splice(0).map((f) => f.stop()));
});

async function setup(opts: { ffmpeg?: FfmpegCmd | null; cameraPin?: CertPair } = {}) {
  const fake = await new FakePrinter(leaf).start();
  fakes.push(fake);
  const lines: string[] = [];
  const ports = fake.ports();
  const mgr = new PrinterManager({
    log: createLogger('debug', (l) => lines.push(l)),
    ports,
    policy: { ports: Object.values(ports), loopback: true },
    backoffMs: [50],
    ffmpeg: opts.ffmpeg === undefined ? FAKE_FFMPEG : opts.ffmpeg,
  });
  managers.push(mgr);
  const pin = { fingerprint: leaf.fingerprint, pem: leaf.cert };
  const cam = opts.cameraPin ?? leaf;
  const cfg: PrinterConfig = {
    printerId: 'prn00000002',
    host: '127.0.0.1',
    serial: FAKE_SERIAL,
    accessCode: FAKE_CODE,
    model: 'p2s',
    pins: { mqtt: pin, ftps: pin, camera: { fingerprint: cam.fingerprint, pem: cam.cert } },
  };
  return { fake, mgr, cfg, lines };
}

function ctxWith(printers: PrinterManager): ActionContext {
  return { log: createLogger('error', () => undefined), printers } as unknown as ActionContext;
}

describe.skipIf(!hasOpenssl())('printer RTSPS camera', () => {
  it('one frame through the pinned bridge; ffmpeg only talks to 127.0.0.1', async () => {
    const { fake, mgr, cfg, lines } = await setup();
    const st = mgr.connect(cfg);
    expect(printerStatusDataSchema.parse(st).cameraState).toBe('ready');
    const a = await mgr.camera(cfg.printerId);
    expect(Buffer.from(a.jpeg, 'base64').equals(FAKE_JPEG)).toBe(true);
    expect(fake.rtspRequests).toHaveLength(1);
    expect(fake.rtspRequests[0]).toMatch(
      /^DESCRIBE rtsp:\/\/127\.0\.0\.1:\d+\/streaming\/live\/1 RTSP\/1\.0$/,
    );
    // Rate limited like the jpeg camera.
    await mgr.camera(cfg.printerId);
    expect(fake.rtspConnections).toBe(1);
    expect(lines.join('\n')).not.toContain(FAKE_CODE);
  });

  it('a different certificate on 322 ends the bridge before ffmpeg can log in', async () => {
    const { fake, mgr, cfg } = await setup({ cameraPin: other });
    mgr.connect(cfg);
    await expect(mgr.camera(cfg.printerId)).rejects.toMatchObject({ code: 'failed' });
    expect(fake.rtspConnections).toBe(0);
    expect(fake.rtspRequests).toEqual([]);
  });

  it('without ffmpeg: camera state no_ffmpeg and no connection to the printer', async () => {
    const { fake, mgr, cfg } = await setup({ ffmpeg: null });
    expect(mgr.connect(cfg).cameraState).toBe('no_ffmpeg');
    await expect(mgr.camera(cfg.printerId)).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.rtspConnections).toBe(0);
  });

  it('camera kind from printer.connect overrides the model (none = no camera)', async () => {
    const { mgr, cfg } = await setup();
    expect(mgr.connect({ ...cfg, camera: 'none' }).cameraState).toBe('none');
    await expect(mgr.camera(cfg.printerId)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('probe reads port 322 for rtsps models and sends nothing', async () => {
    const { fake, mgr } = await setup();
    const probe = handlers['printer.probe'];
    const r = (await probe({ host: '127.0.0.1', camera: 'rtsps' }, ctxWith(mgr), 'rpc_x')) as {
      camera: { fingerprint: string } | null;
    };
    expect(r.camera?.fingerprint).toBe(leaf.fingerprint);
    const none = (await probe({ host: '127.0.0.1', camera: 'none' }, ctxWith(mgr), 'rpc_y')) as {
      camera: unknown;
    };
    expect(none.camera).toBeNull();
    expect(fake.rtspConnections).toBe(0);
    expect(fake.cameraLogins).toBe(0);
  });
});

describe('ffmpeg invocation', () => {
  it('fixed argv, the URL is the only variable part', () => {
    const a = ffmpegArgs('rtsp://bblp:x@127.0.0.1:1/streaming/live/1');
    expect(a).toEqual([
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-rtsp_transport',
      'tcp',
      '-i',
      'rtsp://bblp:x@127.0.0.1:1/streaming/live/1',
      '-frames:v',
      '1',
      '-f',
      'image2pipe',
      '-c:v',
      'mjpeg',
      '-q:v',
      '5',
      'pipe:1',
    ]);
  });

  it('found only on fixed paths', () => {
    expect(findFfmpeg(['/nonexistent/ffmpeg'])).toBeNull();
    // Found on a fixed path, started by name through the exec wrapper (PROGRAMS, fixed PATH).
    expect(findFfmpeg([process.execPath])).toEqual({ cmd: 'ffmpeg', prefix: [], spawn: spawnFile });
  });
});

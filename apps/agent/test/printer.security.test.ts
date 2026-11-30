import { createHash } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  PRINTER_UPLOAD_CHUNK_BYTES,
  printerCommandPayload,
  printerStatusDataSchema,
  rpcActions,
  type AgentEvent,
  type RpcEnvelope,
} from '@hz/shared';
import { Dispatcher, handlers, type ActionContext } from '../src/actions/index.js';
import { createLogger } from '../src/log.js';
import { PrinterManager, type PrinterConfig } from '../src/printer/manager.js';
import { parseListLine } from '../src/printer/ftps.js';
import { mergeReport, normalize } from '../src/printer/report.js';
import { assertTarget, connectPinned } from '../src/printer/tls.js';
import { StreamManager } from '../src/streams.js';
import {
  FAKE_CODE,
  FAKE_JPEG,
  FAKE_SERIAL,
  FakePrinter,
  hasOpenssl,
  makeCerts,
  type CertPair,
} from './printer-fake.js';

const TEST_POLICY = { ports: [] as number[], loopback: true };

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

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function logLines(): { lines: string[]; log: ReturnType<typeof createLogger> } {
  const lines: string[] = [];
  return { lines, log: createLogger('debug', (l) => lines.push(l)) };
}

async function setup(opts: { cert?: CertPair; code?: string } = {}) {
  const fake = await new FakePrinter(opts.cert ?? leaf).start();
  fakes.push(fake);
  const { lines, log } = logLines();
  const ports = fake.ports();
  const mgr = new PrinterManager({
    log,
    ports,
    policy: { ports: Object.values(ports), loopback: true },
    backoffMs: [50],
  });
  managers.push(mgr);
  const pin = { fingerprint: leaf.fingerprint, pem: leaf.cert };
  const cfg: PrinterConfig = {
    printerId: 'prn00000001',
    host: '127.0.0.1',
    serial: FAKE_SERIAL,
    accessCode: opts.code ?? FAKE_CODE,
    model: 'p1',
    pins: { mqtt: pin, ftps: pin, camera: pin },
  };
  return { fake, mgr, cfg, lines };
}

function ctxWith(printers: PrinterManager | undefined): ActionContext {
  return {
    name: 'heimserver',
    allowTerminal: false,
    homelabRoot: '/opt/homelab/',
    host: { hostProc: '/proc', hostRoot: '/', docker: null, exec: async () => ({}) },
    log: createLogger('error', () => undefined),
    later: () => undefined,
    streams: new StreamManager({ send: () => true, bufferedAmount: () => 0 }),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    dockerSocket: '/var/run/docker.sock',
    spawn: () => {
      throw new Error('spawn not expected');
    },
    dataDir: '/nonexistent',
    ...(printers ? { printers } : {}),
  } as unknown as ActionContext;
}

let n = 0;
const rpc = (action: string, params: unknown): RpcEnvelope => ({
  type: 'rpc',
  id: `rpc_prn${String(++n).padStart(6, '0')}`,
  action,
  params,
});

const PIN = {
  fingerprint: `${'AB:'.repeat(31)}AB`,
  pem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
};

describe('printer actions: allowlist and params', () => {
  it('every printer action has a handler', () => {
    for (const a of rpcActions.filter((x) => x.startsWith('printer.'))) {
      expect(typeof handlers[a], a).toBe('function');
    }
    expect(rpcActions.filter((x) => x.startsWith('printer.')).length).toBe(12);
  });

  it('refuses public, loopback and link-local hosts and host names', async () => {
    const events: AgentEvent[] = [];
    const d = new Dispatcher(ctxWith(undefined), (e) => events.push(e));
    for (const host of [
      '8.8.8.8',
      '127.0.0.1',
      '169.254.169.254',
      'printer.local',
      '192.168.1.300',
      '0.0.0.0',
      '172.32.0.1',
      '010.0.0.1',
    ]) {
      const r = await d.handle(rpc('printer.probe', { host }));
      expect(r.ok, host).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('invalid_params');
    }
    const ok = await d.handle(
      rpc('printer.connect', {
        printerId: 'prn00000001',
        host: '8.8.8.8',
        serial: FAKE_SERIAL,
        accessCode: FAKE_CODE,
        model: 'p1',
        pins: { mqtt: PIN, ftps: null, camera: null },
      }),
    );
    expect(ok.ok).toBe(false);
  });

  it('has no way to send free G-code, MQTT payloads, ports or paths', async () => {
    const d = new Dispatcher(ctxWith(undefined), () => undefined);
    const bad: unknown[] = [
      { kind: 'gcode', line: 'M104 S300' },
      { kind: 'pause', extra: 1 },
      { kind: 'raw', payload: { print: { command: 'gcode_line', param: 'G28' } } },
      { kind: 'speed', level: 9 },
      { kind: 'print', job: { file: '../../etc/passwd.3mf' } },
      { kind: 'print', job: { file: 'model.stl' } },
      { kind: 'print', job: { file: 'a/b.3mf' } },
      { kind: 'print', job: { file: 'x.3mf\r\nDELE y.3mf' } },
    ];
    for (const command of bad) {
      const r = await d.handle(rpc('printer.command', { printerId: 'prn00000001', command }));
      expect(r.ok, JSON.stringify(command)).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('invalid_params');
    }
    for (const extra of [{ port: 22 }, { topic: 'device/x/request' }, { path: '/etc' }]) {
      const r = await d.handle(rpc('printer.status', { printerId: 'prn00000001', ...extra }));
      expect(r.ok).toBe(false);
    }
  });

  it('upload names: only .3mf/.gcode, no directories, no line breaks', async () => {
    const d = new Dispatcher(ctxWith(undefined), () => undefined);
    for (const name of [
      '../x.3mf',
      '/sdcard/x.3mf',
      'x.exe',
      '.hidden.3mf',
      'a\nb.3mf',
      'x.3mf ',
      'x..3mf',
      'model.stl',
      'x.gcode.zip',
    ]) {
      const r = await d.handle(
        rpc('printer.upload.begin', {
          printerId: 'prn00000001',
          uploadId: 'up_00000001',
          name,
          bytes: 10,
        }),
      );
      expect(r.ok, name).toBe(false);
      if (!r.ok) expect(r.error.code).toBe('invalid_params');
    }
    const big = await d.handle(
      rpc('printer.upload.begin', {
        printerId: 'prn00000001',
        uploadId: 'up_00000001',
        name: 'a.3mf',
        bytes: 300 * 1024 * 1024,
      }),
    );
    expect(big.ok).toBe(false);
  });

  it('builds only fixed payloads', () => {
    expect(printerCommandPayload({ kind: 'pause' }, 1)).toEqual({
      print: { sequence_id: '1', command: 'pause', param: '' },
    });
    expect(printerCommandPayload({ kind: 'speed', level: 'sport' }, 2)).toEqual({
      print: { sequence_id: '2', command: 'print_speed', param: '3' },
    });
    const p = printerCommandPayload(
      {
        kind: 'print',
        job: {
          file: 'Benchy.gcode.3mf',
          plate: 2,
          useAms: true,
          amsMapping: [0],
          bedLeveling: true,
          timelapse: false,
        },
      },
      3,
    ) as { print: Record<string, unknown> };
    expect(p.print.command).toBe('project_file');
    expect(p.print.param).toBe('Metadata/plate_2.gcode');
    expect(p.print.url).toBe('file:///sdcard/Benchy.gcode.3mf');
    expect(p.print.subtask_name).toBe('Benchy');
  });

  it('the TLS layer refuses other ports and hosts even when called directly', () => {
    expect(() => assertTarget('192.168.1.20', 22)).toThrow();
    expect(() => assertTarget('8.8.8.8', 8883)).toThrow();
    expect(() => assertTarget('127.0.0.1', 8883)).toThrow();
    expect(() => assertTarget('192.168.1.20', 8883)).not.toThrow();
  });

  it('without a manager the handlers answer not_allowed', async () => {
    const d = new Dispatcher(ctxWith(undefined), () => undefined);
    const r = await d.handle(rpc('printer.status', { printerId: 'prn00000001' }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('not_allowed');
  });
});

describe('printer reports', () => {
  it('normalizes known fields only and bounds every value', () => {
    const raw: Record<string, unknown> = {};
    mergeReport(raw, {
      print: {
        gcode_state: 'RUNNING',
        mc_percent: 42,
        mc_remaining_time: 77,
        subtask_name: 'Benchy\u0000‮ evil',
        nozzle_temper: 219.96,
        nozzle_target_temper: 220,
        bed_temper: '60',
        hms: [{ attr: 0x03000100, code: 0x00010002 }],
        secret_field: 'x',
        print_error: 9999999999999,
        ams: {
          ams: [{ id: '0', humidity: '9', tray: [{ id: '0', tray_color: 'zzzzzz', remain: 120 }] }],
          tray_now: '0',
        },
      },
    });
    const s = normalize(raw, 'online', Date.UTC(2026, 10, 29, 12), false);
    expect(printerStatusDataSchema.parse(s)).toEqual(s);
    expect(s.state).toBe('printing');
    expect(s.fileName).toBe('Benchy evil');
    expect(s.nozzle).toEqual({ current: 220, target: 220 });
    expect(s.bed).toEqual({ current: 60, target: 0 });
    expect(s.hms).toEqual(['HMS_0300_0100_0001_0002']);
    expect(s.errorCode).toBeNull();
    expect(s.ams[0]?.humidity).toBeNull();
    expect(s.ams[0]?.trays[0]).toEqual({
      slot: 0,
      type: null,
      color: null,
      remain: null,
      active: true,
    });
    expect(JSON.stringify(s)).not.toContain('secret_field');
  });

  it('parses LIST lines and drops directories and other files', () => {
    const now = new Date(Date.UTC(2026, 10, 29));
    expect(parseListLine('-rw-rw-rw- 1 root root 1234 Nov 28 12:00 Benchy.gcode.3mf', now)).toEqual(
      {
        name: 'Benchy.gcode.3mf',
        bytes: 1234,
        modifiedAt: '2026-11-28T12:00:00.000Z',
      },
    );
    expect(parseListLine('drwxrwxrwx 1 root root 0 Nov 28 12:00 cache.3mf', now)).toBeNull();
    expect(parseListLine('-rw-rw-rw- 1 root root 12 Nov 28 12:00 notes.txt', now)).toBeNull();
    expect(parseListLine('-rw-rw-rw- 1 root root 12 Nov 28 12:00 ../x.3mf', now)).toBeNull();
  });
});

describe.skipIf(!hasOpenssl())('printer sessions against the fake printer', () => {
  it('connects with the pinned certificate (CA not sent) and reports live state', async () => {
    const { fake, mgr, cfg } = await setup();
    mgr.connect(cfg);
    await until(
      () => mgr.status(cfg.printerId).connection === 'online' && fake.requests.length > 0,
    );
    expect(fake.requests[0]).toEqual({ pushing: { sequence_id: '1', command: 'pushall' } });
    await until(() => mgr.status(cfg.printerId).lastReportAt !== null);
    expect(mgr.status(cfg.printerId).state).toBe('idle');
    fake.report({
      gcode_state: 'RUNNING',
      mc_percent: 12,
      mc_remaining_time: 61,
      subtask_name: 'Benchy',
    });
    await until(() => mgr.status(cfg.printerId).progress === 12);
    const s = mgr.status(cfg.printerId);
    expect(s).toMatchObject({
      state: 'printing',
      remainingMin: 61,
      fileName: 'Benchy',
      speed: 'standard',
      light: false,
    });
    expect(s.ams[0]?.trays[0]).toMatchObject({
      type: 'PLA',
      color: '#FF6A00',
      remain: 80,
      active: true,
    });
  });

  it('pause, resume, light and speed publish fixed payloads and take effect', async () => {
    const { fake, mgr, cfg } = await setup();
    mgr.connect(cfg);
    await until(() => mgr.status(cfg.printerId).connection === 'online');
    fake.report({ gcode_state: 'RUNNING' });
    mgr.command(cfg.printerId, { kind: 'pause' });
    await until(() => mgr.status(cfg.printerId).state === 'paused');
    mgr.command(cfg.printerId, { kind: 'resume' });
    await until(() => mgr.status(cfg.printerId).state === 'printing');
    mgr.command(cfg.printerId, { kind: 'light', on: true });
    await until(() => mgr.status(cfg.printerId).light === true);
    mgr.command(cfg.printerId, { kind: 'speed', level: 'silent' });
    await until(() => mgr.status(cfg.printerId).speed === 'silent');
    const commands = fake.requests.map((r) => JSON.stringify(r));
    expect(commands.some((c) => c.includes('gcode_line'))).toBe(false);
  });

  it('refuses a printer with a different certificate (pin mismatch), no login sent', async () => {
    const { fake, mgr, cfg } = await setup({ cert: other });
    mgr.connect(cfg);
    await until(() => mgr.status(cfg.printerId).connection === 'pin_mismatch');
    expect(fake.logins).toEqual([]);
  });

  it('a wrong access code ends in auth_failed and is never logged', async () => {
    const wrong = ['8765', '4321'].join('');
    const { mgr, cfg, lines } = await setup({ code: wrong });
    mgr.connect(cfg);
    await until(() => mgr.status(cfg.printerId).connection === 'auth_failed');
    const out = lines.join('\n');
    expect(out).not.toContain(wrong);
    expect(out).not.toContain(FAKE_CODE);
  });

  it('reconnects after the printer drops the connection', async () => {
    const { fake, mgr, cfg } = await setup();
    mgr.connect(cfg);
    await until(() => mgr.status(cfg.printerId).connection === 'online');
    fake.dropAll();
    await until(() => mgr.status(cfg.printerId).connection === 'offline');
    await until(() => mgr.status(cfg.printerId).connection === 'online');
  });

  it('uploads a file (checked size and sha256), lists it, prints it, deletes it', async () => {
    const { fake, mgr, cfg } = await setup();
    mgr.connect(cfg);
    await until(() => mgr.status(cfg.printerId).connection === 'online');
    const body = Buffer.alloc(PRINTER_UPLOAD_CHUNK_BYTES + 1000, 7);
    await mgr.uploadBegin({
      printerId: cfg.printerId,
      uploadId: 'up_00000001',
      name: 'Benchy.3mf',
      bytes: body.length,
    });
    await mgr.uploadChunk({
      uploadId: 'up_00000001',
      seq: 0,
      data: body.subarray(0, PRINTER_UPLOAD_CHUNK_BYTES).toString('base64'),
    });
    await mgr.uploadChunk({
      uploadId: 'up_00000001',
      seq: 1,
      data: body.subarray(PRINTER_UPLOAD_CHUNK_BYTES).toString('base64'),
    });
    await mgr.uploadEnd({
      uploadId: 'up_00000001',
      sha256: createHash('sha256').update(body).digest('hex'),
    });
    expect(fake.files.get('Benchy.3mf')?.equals(body)).toBe(true);
    const files = await mgr.files(cfg.printerId);
    expect(files.map((f) => f.name)).toEqual(['Benchy.3mf']);
    mgr.command(cfg.printerId, {
      kind: 'print',
      job: {
        file: 'Benchy.3mf',
        plate: 1,
        useAms: true,
        amsMapping: [0],
        bedLeveling: true,
        timelapse: false,
      },
    });
    await until(() => mgr.status(cfg.printerId).state === 'printing');
    await mgr.deleteFile(cfg.printerId, 'Benchy.3mf');
    expect(fake.files.size).toBe(0);
  });

  it('a wrong checksum or an out-of-order chunk deletes the partial file', async () => {
    const { fake, mgr, cfg } = await setup();
    mgr.connect(cfg);
    await until(() => mgr.status(cfg.printerId).connection === 'online');
    await mgr.uploadBegin({
      printerId: cfg.printerId,
      uploadId: 'up_00000002',
      name: 'a.3mf',
      bytes: 4,
    });
    await mgr.uploadChunk({
      uploadId: 'up_00000002',
      seq: 0,
      data: Buffer.from('abcd').toString('base64'),
    });
    await expect(
      mgr.uploadEnd({ uploadId: 'up_00000002', sha256: '0'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'failed' });
    await until(() => !fake.files.has('a.3mf'));
    await mgr.uploadBegin({
      printerId: cfg.printerId,
      uploadId: 'up_00000003',
      name: 'b.3mf',
      bytes: 8,
    });
    await expect(
      mgr.uploadChunk({
        uploadId: 'up_00000003',
        seq: 1,
        data: Buffer.from('abcd').toString('base64'),
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' });
    // More bytes than announced.
    await mgr.uploadBegin({
      printerId: cfg.printerId,
      uploadId: 'up_00000004',
      name: 'c.3mf',
      bytes: 2,
    });
    await expect(
      mgr.uploadChunk({
        uploadId: 'up_00000004',
        seq: 0,
        data: Buffer.from('abcd').toString('base64'),
      }),
    ).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('camera: one frame through the pinned TLS connection, rate limited', async () => {
    const { fake, mgr, cfg } = await setup();
    mgr.connect(cfg);
    const a = await mgr.camera(cfg.printerId);
    expect(Buffer.from(a.jpeg, 'base64').equals(FAKE_JPEG)).toBe(true);
    await mgr.camera(cfg.printerId);
    expect(fake.cameraLogins).toBe(1);
  });

  it('connectPinned refuses the fake when the pin is for another certificate', async () => {
    const { fake } = await setup();
    await expect(
      connectPinned({
        host: '127.0.0.1',
        port: fake.mqttPort,
        pin: { fingerprint: other.fingerprint, pem: other.cert },
        timeoutMs: 2000,
        policy: { ...TEST_POLICY, ports: [fake.mqttPort] },
      }),
    ).rejects.toMatchObject({ reason: 'pin_mismatch' });
    // Right chain, wrong fingerprint.
    await expect(
      connectPinned({
        host: '127.0.0.1',
        port: fake.mqttPort,
        pin: { fingerprint: other.fingerprint, pem: leaf.cert },
        timeoutMs: 2000,
        policy: { ...TEST_POLICY, ports: [fake.mqttPort] },
      }),
    ).rejects.toMatchObject({ reason: 'pin_mismatch' });
  });

  it('probe through the dispatcher reads fingerprints and sends nothing', async () => {
    const { fake, mgr } = await setup();
    const handler = handlers['printer.probe'];
    const data = (await handler({ host: '127.0.0.1' }, ctxWith(mgr), 'rpc_x')) as {
      mqtt: { fingerprint: string; pem: string } | null;
      ftps: { fingerprint: string } | null;
    };
    expect(data.mqtt?.fingerprint).toBe(leaf.fingerprint);
    expect(data.ftps?.fingerprint).toBe(leaf.fingerprint);
    expect(fake.logins).toEqual([]);
    expect(fake.requests).toEqual([]);
  });

  it('results and errors never carry the access code', async () => {
    const { mgr, cfg } = await setup();
    const d = new Dispatcher(ctxWith(mgr), () => undefined);
    mgr.connect(cfg);
    const results = [
      await d.handle(rpc('printer.status', { printerId: cfg.printerId })),
      await d.handle(rpc('printer.status', { printerId: 'prn00000009' })),
      await d.handle(rpc('printer.files', { printerId: 'prn00000009' })),
    ];
    for (const r of results) expect(JSON.stringify(r)).not.toContain(FAKE_CODE);
  });
});

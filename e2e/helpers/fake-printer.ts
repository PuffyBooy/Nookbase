import type { SimRpcAnswer } from './sim-agent.js';

/**
 * M30 e2e: a Bambu printer as the agent reports it (the printer.* actions of
 * packages/shared/src/agent-printer.ts). The MQTT/FTPS/camera fake with real TLS lives in
 * apps/agent/test/printer-fake.ts; here the simulated agent answers at RPC level.
 * Fake fingerprint and certificate, never real keys.
 */

export const FAKE_FP = `${'AB:'.repeat(31)}AB`;
const PEM = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(64)}\n-----END CERTIFICATE-----\n`;
/** 1x1 grey JPEG. */
export const FAKE_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
);

type State = 'idle' | 'prepare' | 'printing' | 'paused' | 'finished' | 'failed';

export class FakePrinter {
  state: State = 'idle';
  fileName: string | null = null;
  progress: number | null = null;
  remainingMin: number | null = null;
  light = false;
  errorCode = 0;
  readonly files = new Map<string, number>();
  readonly commands: Record<string, unknown>[] = [];
  private readonly uploads = new Map<string, { name: string; bytes: number }>();

  status(): Record<string, unknown> {
    const active = this.state === 'printing' || this.state === 'paused';
    return {
      connection: 'online',
      lastReportAt: new Date().toISOString(),
      state: this.state,
      fileName: this.fileName,
      progress: this.progress,
      remainingMin: this.remainingMin,
      layer: active ? 42 : null,
      totalLayers: active ? 120 : null,
      nozzle: { current: active ? 219.5 : 24, target: active ? 220 : 0 },
      bed: { current: active ? 60 : 23, target: active ? 60 : 0 },
      chamber: 31,
      speed: 'standard',
      light: this.light,
      ams: [
        {
          unit: 0,
          humidity: 4,
          temp: 24,
          trays: [
            { slot: 0, type: 'PLA', color: '#FF6A00', remain: 80, active: true },
            { slot: 1, type: 'PETG', color: '#202020', remain: null, active: false },
          ],
        },
      ],
      errorCode: this.errorCode,
      hms: [],
      cameraState: 'ready',
    };
  }

  /** Print running at `progress` % with `remainingMin` left. */
  printing(file: string, progress: number, remainingMin: number): void {
    this.state = 'printing';
    this.fileName = file;
    this.progress = progress;
    this.remainingMin = remainingMin;
  }

  finish(): void {
    this.state = 'finished';
    this.progress = 100;
    this.remainingMin = 0;
  }

  answer = (action: string, p: Record<string, unknown>): SimRpcAnswer | undefined => {
    if (!action.startsWith('printer.')) return undefined;
    const cert = {
      fingerprint: FAKE_FP,
      pem: PEM,
      subject: '22E8BJ000000001',
      issuer: 'BBL CA',
      validTo: '2035-01-01T00:00:00.000Z',
    };
    switch (action) {
      case 'printer.probe':
        return { ok: true, data: { mqtt: cert, ftps: cert, camera: cert } };
      case 'printer.connect':
      case 'printer.status':
        return { ok: true, data: this.status() };
      case 'printer.command': {
        const c = p.command as { kind: string; on?: boolean; job?: { file: string } };
        this.commands.push(c);
        if (c.kind === 'pause') this.state = 'paused';
        if (c.kind === 'resume') this.state = 'printing';
        if (c.kind === 'light') this.light = !!c.on;
        if (c.kind === 'stop') {
          this.state = 'failed';
          this.errorCode = 0x0300400c;
        }
        if (c.kind === 'print' && c.job) this.printing(c.job.file, 0, 95);
        return { ok: true, data: null };
      }
      case 'printer.files':
        return {
          ok: true,
          data: {
            files: [...this.files].map(([name, bytes]) => ({ name, bytes, modifiedAt: null })),
          },
        };
      case 'printer.file.delete':
        this.files.delete(String(p.name));
        return { ok: true, data: null };
      case 'printer.upload.begin':
        this.uploads.set(String(p.uploadId), { name: String(p.name), bytes: Number(p.bytes) });
        return { ok: true, data: null };
      case 'printer.upload.chunk':
        return { ok: true, data: null };
      case 'printer.upload.end': {
        const u = this.uploads.get(String(p.uploadId));
        if (u) this.files.set(u.name, u.bytes);
        this.uploads.delete(String(p.uploadId));
        return { ok: true, data: null };
      }
      case 'printer.upload.abort':
        this.uploads.delete(String(p.uploadId));
        return { ok: true, data: null };
      case 'printer.camera':
        return {
          ok: true,
          data: { jpeg: FAKE_JPEG.toString('base64'), at: new Date().toISOString() },
        };
      default:
        return { ok: true, data: null };
    }
  };
}

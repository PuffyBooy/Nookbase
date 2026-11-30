import { createHash, type Hash } from 'node:crypto';
import {
  PRINTER_CAMERA_MIN_GAP_MS,
  PRINTER_MAX_PER_AGENT,
  PRINTER_MODELS,
  PRINTER_PORTS,
  PRINTER_UPLOAD_CHUNK_BYTES,
  PRINTER_UPLOAD_IDLE_MS,
  printerCommandPayload,
  type PrinterCameraKind,
  type PrinterCameraState,
  type PrinterCommand,
  type PrinterConnection,
  type PrinterFile,
  type PrinterStatusData,
  type RpcParams,
} from '@hz/shared';
import { ActionError } from '../actions/types.js';
import type { Logger } from '../log.js';
import { CameraError, grabFrame } from './camera.js';
import { findFfmpeg, grabRtspsFrame, type FfmpegCmd } from './rtsps.js';
import { FtpsClient, FtpsError, type FtpsUpload } from './ftps.js';
import { MqttClient, MqttError } from './mqtt.js';
import { mergeReport, normalize, type RawPrint } from './report.js';
import { connectPinned, DEFAULT_POLICY, PrinterTlsError, type TargetPolicy } from './tls.js';

/**
 * Printer sessions of this agent (agent-printer.ts). One MQTT connection per
 * printer, reconnecting with backoff, except after a refused login or a changed
 * certificate (those wait for a new printer.connect). The access code exists only
 * in this process: in the session config and the CONNECT/FTPS/camera logins.
 */

export type PrinterConfig = RpcParams<'printer.connect'>;

const USER = 'bblp';
const BACKOFF_MS = [2_000, 5_000, 10_000, 30_000, 60_000];
const CONNECT_TIMEOUT_MS = 10_000;

export interface PrinterPorts {
  mqtt: number;
  ftps: number;
  camera: number;
  rtsps: number;
}

export interface PrinterManagerDeps {
  log: Logger;
  now?: () => number;
  /** Tests only: the fake printer's ports and loopback (never from config). */
  ports?: PrinterPorts;
  policy?: TargetPolicy;
  backoffMs?: readonly number[];
  /** ffmpeg for rtsps cameras; undefined: look for it (findFfmpeg), null: none. */
  ffmpeg?: FfmpegCmd | null;
}

function sameConfig(a: PrinterConfig, b: PrinterConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

class PrinterSession {
  connection: PrinterConnection = 'connecting';
  private raw: RawPrint = {};
  private lastReportAt: number | null = null;
  private client: MqttClient | null = null;
  private timer: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = false;
  private seq = 1;

  constructor(
    readonly cfg: PrinterConfig,
    private readonly deps: Required<
      Omit<PrinterManagerDeps, 'ports' | 'policy' | 'backoffMs' | 'ffmpeg'>
    > & {
      ports: PrinterPorts;
      policy: TargetPolicy;
      backoffMs: readonly number[];
      ffmpeg: FfmpegCmd | null;
    },
  ) {}

  start(): void {
    void this.open();
  }

  private schedule(): void {
    if (this.stopped) return;
    const b = this.deps.backoffMs;
    const ms = b[Math.min(this.attempt, b.length - 1)] ?? 60_000;
    this.attempt++;
    this.timer = setTimeout(() => void this.open(), ms);
    this.timer.unref();
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    let client: MqttClient;
    try {
      const socket = await connectPinned({
        host: this.cfg.host,
        port: this.deps.ports.mqtt,
        pin: this.cfg.pins.mqtt,
        timeoutMs: CONNECT_TIMEOUT_MS,
        policy: this.deps.policy,
      });
      if (this.stopped) {
        socket.destroy();
        return;
      }
      client = new MqttClient(socket);
      await client.connect({
        clientId: `hz-${this.cfg.printerId}`.slice(0, 23),
        username: USER,
        password: this.cfg.accessCode,
        timeoutMs: CONNECT_TIMEOUT_MS,
      });
    } catch (err) {
      if (err instanceof PrinterTlsError && err.reason === 'pin_mismatch') {
        this.connection = 'pin_mismatch';
        this.deps.log.warn('printer certificate differs from the pinned one', {
          printerId: this.cfg.printerId,
        });
        return;
      }
      if (err instanceof MqttError && err.reason === 'auth') {
        this.connection = 'auth_failed';
        this.deps.log.warn('printer refused the access code', { printerId: this.cfg.printerId });
        return;
      }
      if (this.connection !== 'connecting') this.connection = 'offline';
      else if (this.attempt > 0) this.connection = 'offline';
      this.schedule();
      return;
    }
    if (this.stopped) {
      client.end();
      return;
    }
    this.client = client;
    this.attempt = 0;
    this.connection = 'online';
    const reportTopic = `device/${this.cfg.serial}/report`;
    client.on('message', (topic, payload) => {
      if (topic !== reportTopic) return;
      let msg: unknown;
      try {
        msg = JSON.parse(payload.toString('utf8')) as unknown;
      } catch {
        return;
      }
      if (mergeReport(this.raw, msg)) this.lastReportAt = this.deps.now();
    });
    client.on('close', () => {
      this.client = null;
      if (this.stopped) return;
      this.connection = 'offline';
      this.schedule();
    });
    client.subscribe(reportTopic);
    this.publish({ pushing: { sequence_id: String(this.seq++), command: 'pushall' } });
  }

  private publish(payload: Record<string, unknown>): void {
    if (!this.client || this.client.isClosed)
      throw new ActionError('busy', 'printer offline', false);
    this.client.publish(`device/${this.cfg.serial}/request`, payload);
  }

  command(cmd: PrinterCommand): void {
    if (this.connection !== 'online') throw new ActionError('busy', 'printer offline', false);
    this.publish(printerCommandPayload(cmd, this.seq++));
  }

  status(): PrinterStatusData {
    return normalize(
      this.raw,
      this.connection,
      this.lastReportAt,
      PRINTER_MODELS[this.cfg.model].chamber,
      this.cameraState(),
    );
  }

  cameraKind(): PrinterCameraKind {
    return this.cfg.camera ?? PRINTER_MODELS[this.cfg.model].camera;
  }

  cameraState(): PrinterCameraState {
    const kind = this.cameraKind();
    if (kind === 'none' || !this.cfg.pins.camera) return 'none';
    if (kind === 'rtsps' && !this.deps.ffmpeg) return 'no_ffmpeg';
    return 'ready';
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.client?.end();
    this.client = null;
  }
}

interface Upload {
  printerId: string;
  bytes: number;
  received: number;
  nextSeq: number;
  hash: Hash;
  ftps: FtpsClient;
  upload: FtpsUpload;
  name: string;
  idle: NodeJS.Timeout;
}

function ftpsAction(err: unknown): ActionError {
  if (err instanceof ActionError) return err;
  if (err instanceof FtpsError) {
    switch (err.reason) {
      case 'auth':
        return new ActionError('failed', 'access code rejected', false);
      case 'pin_mismatch':
        return new ActionError('failed', 'certificate does not match the pinned one', false);
      case 'not_found':
        return new ActionError('not_found', 'file not found', false);
      case 'timeout':
        return new ActionError('timeout', 'printer storage did not answer', false);
      default:
        return new ActionError('failed', 'printer storage not reachable', false);
    }
  }
  return new ActionError('failed', 'printer storage not reachable', false);
}

export class PrinterManager {
  private readonly sessions = new Map<string, PrinterSession>();
  private readonly uploads = new Map<string, Upload>();
  private readonly frames = new Map<string, { at: number; jpeg: Buffer }>();
  private readonly deps: ConstructorParameters<typeof PrinterSession>[1];

  constructor(deps: PrinterManagerDeps) {
    this.deps = {
      log: deps.log,
      now: deps.now ?? Date.now,
      ports: deps.ports ?? {
        mqtt: PRINTER_PORTS.mqtt,
        ftps: PRINTER_PORTS.ftps,
        camera: PRINTER_PORTS.camera,
        rtsps: PRINTER_PORTS.rtsps,
      },
      policy: deps.policy ?? DEFAULT_POLICY,
      backoffMs: deps.backoffMs ?? BACKOFF_MS,
      ffmpeg: deps.ffmpeg === undefined ? findFfmpeg() : deps.ffmpeg,
    };
  }

  /** Probe uses the same target policy and ports (tests: the fake printer). */
  policyForProbe(): TargetPolicy {
    return this.deps.policy;
  }

  portsForProbe(): PrinterPorts {
    return this.deps.ports;
  }

  connect(cfg: PrinterConfig): PrinterStatusData {
    const existing = this.sessions.get(cfg.printerId);
    if (existing && sameConfig(existing.cfg, cfg)) return existing.status();
    if (!existing && this.sessions.size >= PRINTER_MAX_PER_AGENT) {
      throw new ActionError('busy', 'too many printers on this agent', false);
    }
    existing?.stop();
    this.frames.delete(cfg.printerId);
    // Mask the code in every later log line, wherever it might appear.
    this.deps.log.addSecret(cfg.accessCode);
    const s = new PrinterSession(cfg, this.deps);
    this.sessions.set(cfg.printerId, s);
    s.start();
    return s.status();
  }

  disconnect(printerId: string): void {
    this.sessions.get(printerId)?.stop();
    this.sessions.delete(printerId);
    this.frames.delete(printerId);
    for (const [id, u] of this.uploads) if (u.printerId === printerId) void this.abort(id);
  }

  private session(printerId: string): PrinterSession {
    const s = this.sessions.get(printerId);
    if (!s) throw new ActionError('not_found', 'printer not connected', false);
    return s;
  }

  status(printerId: string): PrinterStatusData {
    return this.session(printerId).status();
  }

  command(printerId: string, cmd: PrinterCommand): void {
    this.session(printerId).command(cmd);
  }

  private async ftps(printerId: string): Promise<FtpsClient> {
    const s = this.session(printerId);
    const pin = s.cfg.pins.ftps;
    if (!pin) throw new ActionError('not_found', 'storage certificate not confirmed', false);
    const c = new FtpsClient({
      host: s.cfg.host,
      port: this.deps.ports.ftps,
      pin,
      user: USER,
      password: s.cfg.accessCode,
      policy: this.deps.policy,
    });
    try {
      await c.connect();
    } catch (err) {
      c.close();
      throw ftpsAction(err);
    }
    return c;
  }

  async files(printerId: string): Promise<PrinterFile[]> {
    const dir = PRINTER_MODELS[this.session(printerId).cfg.model].storageDir;
    const c = await this.ftps(printerId);
    try {
      return await c.list(dir);
    } catch (err) {
      throw ftpsAction(err);
    } finally {
      c.close();
    }
  }

  async deleteFile(printerId: string, name: string): Promise<void> {
    const c = await this.ftps(printerId);
    try {
      await c.remove(name);
    } catch (err) {
      throw ftpsAction(err);
    } finally {
      c.close();
    }
  }

  async uploadBegin(p: RpcParams<'printer.upload.begin'>): Promise<void> {
    if (this.uploads.has(p.uploadId)) throw new ActionError('busy', 'upload id in use', false);
    for (const u of this.uploads.values()) {
      if (u.printerId === p.printerId) throw new ActionError('busy', 'an upload is running', false);
    }
    const ftps = await this.ftps(p.printerId);
    let upload: FtpsUpload;
    try {
      upload = await ftps.store(p.name);
    } catch (err) {
      ftps.close();
      throw ftpsAction(err);
    }
    this.uploads.set(p.uploadId, {
      printerId: p.printerId,
      bytes: p.bytes,
      received: 0,
      nextSeq: 0,
      hash: createHash('sha256'),
      ftps,
      upload,
      name: p.name,
      idle: this.idleTimer(p.uploadId),
    });
  }

  private idleTimer(uploadId: string): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.deps.log.warn('printer upload idle, aborted', {});
      void this.abort(uploadId);
    }, PRINTER_UPLOAD_IDLE_MS);
    t.unref();
    return t;
  }

  private get(uploadId: string): Upload {
    const u = this.uploads.get(uploadId);
    if (!u) throw new ActionError('not_found', 'no such upload', false);
    return u;
  }

  async uploadChunk(p: RpcParams<'printer.upload.chunk'>): Promise<void> {
    const u = this.get(p.uploadId);
    clearTimeout(u.idle);
    const data = Buffer.from(p.data, 'base64');
    if (
      p.seq !== u.nextSeq ||
      data.length === 0 ||
      data.length > PRINTER_UPLOAD_CHUNK_BYTES ||
      u.received + data.length > u.bytes
    ) {
      await this.abort(p.uploadId);
      throw new ActionError('invalid_params', 'chunk out of order or too large', false);
    }
    try {
      await u.upload.write(data);
    } catch (err) {
      await this.abort(p.uploadId);
      throw ftpsAction(err);
    }
    u.hash.update(data);
    u.received += data.length;
    u.nextSeq++;
    u.idle = this.idleTimer(p.uploadId);
  }

  async uploadEnd(p: RpcParams<'printer.upload.end'>): Promise<void> {
    const u = this.get(p.uploadId);
    clearTimeout(u.idle);
    if (u.received !== u.bytes || u.hash.digest('hex') !== p.sha256) {
      await this.abort(p.uploadId);
      throw new ActionError('failed', 'upload incomplete or checksum mismatch', false);
    }
    this.uploads.delete(p.uploadId);
    try {
      await u.upload.finish();
    } catch (err) {
      u.ftps.close();
      throw ftpsAction(err);
    }
    u.ftps.close();
  }

  /** Stops the upload and deletes the partial file (best effort). */
  async abort(uploadId: string): Promise<void> {
    const u = this.uploads.get(uploadId);
    if (!u) return;
    this.uploads.delete(uploadId);
    clearTimeout(u.idle);
    u.upload.abort();
    u.ftps.close();
    try {
      await this.deleteFile(u.printerId, u.name);
    } catch {
      // The printer keeps a partial file; it is not listed as ours by the core.
    }
  }

  async camera(printerId: string): Promise<{ jpeg: string; at: string }> {
    const s = this.session(printerId);
    const pin = s.cfg.pins.camera;
    const kind = s.cameraKind();
    if (!pin || kind === 'none') {
      throw new ActionError('not_found', 'no camera', false);
    }
    const ffmpeg = this.deps.ffmpeg;
    if (kind === 'rtsps' && !ffmpeg) {
      throw new ActionError('not_found', 'camera needs ffmpeg in the agent', false);
    }
    const now = this.deps.now();
    const last = this.frames.get(printerId);
    if (last && now - last.at < PRINTER_CAMERA_MIN_GAP_MS) {
      return { jpeg: last.jpeg.toString('base64'), at: new Date(last.at).toISOString() };
    }
    let jpeg: Buffer;
    try {
      const base = {
        host: s.cfg.host,
        pin,
        user: USER,
        code: s.cfg.accessCode,
        timeoutMs: CONNECT_TIMEOUT_MS,
        policy: this.deps.policy,
      };
      jpeg =
        kind === 'rtsps' && ffmpeg
          ? await grabRtspsFrame({ ...base, port: this.deps.ports.rtsps, ffmpeg })
          : await grabFrame({ ...base, port: this.deps.ports.camera });
    } catch (err) {
      if (err instanceof CameraError && err.reason === 'pin_mismatch') {
        throw new ActionError('failed', 'certificate does not match the pinned one', false);
      }
      if (err instanceof CameraError && err.reason === 'timeout') {
        throw new ActionError('timeout', 'camera did not answer', false);
      }
      throw new ActionError('failed', 'camera not reachable', false);
    }
    this.frames.set(printerId, { at: now, jpeg });
    return { jpeg: jpeg.toString('base64'), at: new Date(now).toISOString() };
  }

  closeAll(): void {
    for (const id of [...this.uploads.keys()]) void this.abort(id);
    for (const s of this.sessions.values()) s.stop();
    this.sessions.clear();
  }
}

import { createHash, randomBytes } from 'node:crypto';
import {
  PRINTER_MAX,
  PRINTER_MODELS,
  PRINTER_OFFLINE_ALERT_MS,
  PRINTER_UPLOAD_CHUNK_BYTES,
  PRINTER_UPLOAD_MAX_BYTES,
  printerCameraDataSchema,
  printerFilesDataSchema,
  printerProbeDataSchema,
  printerStatusDataSchema,
  type PRINTER_ERRORS,
  type PrinterCameraKind,
  type PrinterControlRequest,
  type PrinterCreateRequest,
  type PrinterFilesResponse,
  type PrinterHistoryResponse,
  type PrinterLive,
  type PrinterPrintRequest,
  type PrinterProbeData,
  type PrinterProbeResponse,
  type PrinterProblem,
  type PrinterStatusData,
  type PrinterTrustRequest,
  type PrinterUpdateRequest,
  type PrinterView,
  type PrinterWallResponse,
  type ErrorCode,
  printerPrintRequestSchema,
  printerCreateRequestSchema,
  hmsLevel,
  hmsText,
} from '@hz/shared';
import { RpcError } from '../agents/hub.js';
import { writeAudit } from '../db/audit.js';
import type { FeatureContext } from '../features.js';
import { HttpError } from '../http/errors.js';
import { clockTime } from '../format.js';
import { PrinterStore, type StoredPin, type StoredPrinter } from './store.js';

/**
 * M30 3D-Drucker (api/printer.ts). Polls every printer through the agent of its
 * server, keeps the live state in memory, turns state changes into history
 * entries and alerts, and forwards the allowlisted commands. The access code is
 * decrypted only to build printer.connect for the agent.
 */

export const PRINTER_POLL_MS = 5_000;
/** print_error the printer reports after a cancel. */
export const PRINTER_CANCELLED_ERROR = 0x0300400c;
/** A pause started from the Zentrale within this window raises no alert. */
const OWN_PAUSE_MS = 60_000;
const CAMERA_CACHE_MS = 2_000;

type PrinterErrorText = (typeof PRINTER_ERRORS)[number];

export function fail(status: number, code: ErrorCode, message?: PrinterErrorText): HttpError {
  return new HttpError(status, code, undefined, message);
}

/** Agent failure -> HTTP error with a fixed German text. */
export function httpOfRpc(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (!(err instanceof RpcError)) return fail(502, 'agent_error', 'Aktion fehlgeschlagen');
  switch (err.code) {
    case 'offline':
    case 'disconnected':
      return fail(409, 'agent_offline', 'Agent nicht verbunden');
    case 'not_allowed':
      return fail(409, 'agent_error', 'Agent zu alt für den 3D-Drucker, bitte aktualisieren');
    case 'timeout':
      return fail(504, 'agent_timeout', 'Drucker nicht erreichbar');
    case 'busy':
      return fail(409, 'busy', 'Drucker ist beschäftigt');
    case 'not_found':
      return fail(404, 'not_found');
    default:
      if (/certificate/.test(err.detail)) {
        return fail(502, 'agent_error', 'Zertifikat des Druckers hat sich geändert');
      }
      if (/access code/.test(err.detail)) return fail(502, 'agent_error', 'Zugangscode falsch');
      return fail(502, 'agent_error', 'Drucker nicht erreichbar');
  }
}

interface Live {
  status: PrinterStatusData;
  at: number;
}

interface Runtime {
  live: Live | null;
  problem: PrinterProblem | null;
  /** Since when the printer is unreachable while a print was running. */
  offlineSince: number | null;
  ownPauseAt: number;
  camera: { at: number; jpeg: Buffer } | null;
  connectedWith: string | null;
}

/** Alert level of an HMS code (info codes raise no alert). */
export function hmsAlertLevel(code: string): 'crit' | 'warn' | null {
  const l = hmsLevel(code);
  return l === 'info' ? null : l;
}

export class PrinterService {
  readonly store: PrinterStore;
  /** M30 friends' jobs (jobs.ts): a print on this printer ended. */
  onPrintEnded: ((printerId: string, outcome: 'finished' | 'failed' | 'cancelled') => void) | null =
    null;
  private readonly rt = new Map<string, Runtime>();
  private readonly printLocks = new Set<string>();
  private removeJob: (() => void) | null = null;
  private offAgent: (() => void) | null = null;
  private running = new Set<Promise<unknown>>();
  private polling = false;

  constructor(private readonly ctx: FeatureContext) {
    this.store = new PrinterStore(ctx.db, ctx.box, ctx.now);
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.running.add(p);
    void p.finally(() => this.running.delete(p)).catch(() => undefined);
    return p;
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  start(): void {
    if (this.removeJob) return;
    this.removeJob = this.ctx.scheduler.every(
      'printer.poll',
      PRINTER_POLL_MS,
      () => this.pollAll(),
      {
        immediate: true,
      },
    );
    this.offAgent = this.ctx.servers.onAgentConnected((serverId) => {
      for (const p of this.store.list()) {
        if (p.serverId === serverId) this.runtime(p.id).connectedWith = null;
      }
    });
  }

  stop(): void {
    this.removeJob?.();
    this.removeJob = null;
    this.offAgent?.();
    this.offAgent = null;
  }

  /** Module switched off: stop polling, close the agent sessions, close alerts. */
  disable(): void {
    this.stop();
    for (const p of this.store.list()) void this.disconnect(p);
    this.rt.clear();
    this.ctx.alerts.resolveAllWithPrefix('printer:');
  }

  private runtime(id: string): Runtime {
    let r = this.rt.get(id);
    if (!r) {
      r = {
        live: null,
        problem: null,
        offlineSince: null,
        ownPauseAt: 0,
        camera: null,
        connectedWith: null,
      };
      this.rt.set(id, r);
    }
    return r;
  }

  private audit(action: string, target: string | null, details?: Record<string, unknown>): void {
    writeAudit(this.ctx.db, this.ctx.now(), {
      actor: 'admin',
      action,
      target,
      ...(details ? { details } : {}),
    });
  }

  // ---- views -------------------------------------------------------------------

  cameraKind(p: StoredPrinter): PrinterCameraKind {
    return p.camera ?? PRINTER_MODELS[p.model].camera;
  }

  /** A camera kind and its pinned certificate (jpeg: port 6000, rtsps: port 322). */
  private hasCamera(p: StoredPrinter): boolean {
    return this.cameraKind(p) !== 'none' && p.pins.camera !== null;
  }

  private liveOf(p: StoredPrinter): PrinterLive | null {
    const l = this.rt.get(p.id)?.live;
    if (!l) return null;
    const s = l.status;
    const finishAt =
      s.connection === 'online' && s.state === 'printing' && s.remainingMin !== null
        ? new Date(l.at + s.remainingMin * 60_000).toISOString()
        : null;
    return { ...s, finishAt };
  }

  view(p: StoredPrinter): PrinterView {
    return {
      id: p.id,
      name: p.name,
      model: p.model,
      serverId: p.serverId,
      host: p.host,
      serial: p.serial,
      accessCodeSet: this.store.codeSet(p.id),
      controlEnabled: p.controlEnabled,
      camera: this.cameraKind(p),
      friendJobsPerWeek: p.friendJobsPerWeek,
      pins: {
        mqtt: p.pins.mqtt?.fingerprint ?? null,
        ftps: p.pins.ftps?.fingerprint ?? null,
        camera: p.pins.camera?.fingerprint ?? null,
      },
      live: this.liveOf(p),
      problem: this.problemOf(p),
    };
  }

  private problemOf(p: StoredPrinter): PrinterProblem | null {
    if (!this.store.codeSet(p.id)) return 'no_code';
    if (!p.pins.mqtt) return 'not_trusted';
    if (!this.ctx.hub.isConnected(p.serverId)) return 'agent_offline';
    return this.rt.get(p.id)?.problem ?? null;
  }

  list(): PrinterView[] {
    return this.store.list().map((p) => this.view(p));
  }

  private must(id: string): StoredPrinter {
    const p = this.store.get(id);
    if (!p) throw fail(404, 'not_found');
    return p;
  }

  one(id: string): PrinterView {
    return this.view(this.must(id));
  }

  // ---- settings ------------------------------------------------------------------

  private checkServer(serverId: string): void {
    if (!this.ctx.servers.row(serverId)) throw fail(404, 'not_found');
  }

  create(body: PrinterCreateRequest): PrinterView {
    const b = printerCreateRequestSchema.parse(body);
    if (this.store.list().length >= PRINTER_MAX) throw fail(409, 'conflict');
    this.checkServer(b.serverId);
    const p: StoredPrinter = {
      id: randomBytes(8).toString('hex'),
      name: b.name,
      model: b.model,
      serverId: b.serverId,
      host: b.host,
      serial: b.serial,
      controlEnabled: b.controlEnabled,
      camera: b.camera,
      friendJobsPerWeek: b.friendJobsPerWeek,
      pins: { mqtt: null, ftps: null, camera: null },
      uploaded: [],
    };
    this.store.save(p);
    this.store.setCode(p.id, b.accessCode);
    this.audit('printer.create', p.id, { name: p.name, model: p.model });
    return this.view(p);
  }

  /** Changes that need step-up (PUT): access code, device, agent, control, friends' quota. */
  updateNeedsStepUp(id: string, body: PrinterUpdateRequest): boolean {
    const p = this.must(id);
    return (
      body.accessCode !== undefined ||
      (body.host !== undefined && body.host !== p.host) ||
      (body.serial !== undefined && body.serial !== p.serial) ||
      (body.serverId !== undefined && body.serverId !== p.serverId) ||
      (body.controlEnabled !== undefined && body.controlEnabled !== p.controlEnabled) ||
      (body.friendJobsPerWeek !== undefined && body.friendJobsPerWeek !== p.friendJobsPerWeek)
    );
  }

  async update(id: string, body: PrinterUpdateRequest): Promise<PrinterView> {
    const prev = this.must(id);
    if (body.serverId !== undefined) this.checkServer(body.serverId);
    const deviceChanged =
      (body.host !== undefined && body.host !== prev.host) ||
      (body.serial !== undefined && body.serial !== prev.serial);
    const next: StoredPrinter = {
      ...prev,
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.serverId !== undefined ? { serverId: body.serverId } : {}),
      ...(body.host !== undefined ? { host: body.host } : {}),
      ...(body.serial !== undefined ? { serial: body.serial } : {}),
      ...(body.controlEnabled !== undefined ? { controlEnabled: body.controlEnabled } : {}),
      ...(body.camera !== undefined ? { camera: body.camera } : {}),
      ...(body.friendJobsPerWeek !== undefined
        ? { friendJobsPerWeek: body.friendJobsPerWeek }
        : {}),
      // Certificates and uploaded files belong to the device they were confirmed for.
      ...(deviceChanged ? { pins: { mqtt: null, ftps: null, camera: null }, uploaded: [] } : {}),
    };
    if (body.serverId !== undefined && body.serverId !== prev.serverId) await this.disconnect(prev);
    this.store.save(next);
    if (body.accessCode !== undefined) this.store.setCode(id, body.accessCode);
    else if (deviceChanged) this.store.dropCode(id);
    const r = this.runtime(id);
    r.connectedWith = null;
    r.camera = null;
    if (deviceChanged) r.live = null;
    this.audit('printer.update', id, {
      fields: Object.keys(body).filter((k) => k !== 'accessCode'),
      accessCodeChanged: body.accessCode !== undefined,
    });
    return this.view(next);
  }

  async remove(id: string): Promise<void> {
    const p = this.must(id);
    await this.disconnect(p);
    this.store.remove(id);
    this.rt.delete(id);
    this.ctx.alerts.resolveAllWithPrefix(`printer:${id}:`);
    this.audit('printer.delete', id, { name: p.name });
  }

  private async disconnect(p: StoredPrinter): Promise<void> {
    if (!this.ctx.hub.isConnected(p.serverId)) return;
    try {
      await this.ctx.hub.call(
        p.serverId,
        'printer.disconnect',
        { printerId: p.id },
        { timeoutMs: 5_000 },
      );
    } catch {
      // Agent gone or too old: nothing to close.
    }
  }

  // ---- trust on first use ------------------------------------------------------

  private async probeRaw(p: StoredPrinter): Promise<PrinterProbeData> {
    if (!this.ctx.hub.isConnected(p.serverId))
      throw fail(409, 'agent_offline', 'Agent nicht verbunden');
    let data: unknown;
    try {
      data = await this.ctx.hub.call(
        p.serverId,
        'printer.probe',
        { host: p.host, camera: this.cameraKind(p) },
        { timeoutMs: 20_000 },
      );
    } catch (err) {
      throw httpOfRpc(err);
    }
    const parsed = printerProbeDataSchema.safeParse(data);
    if (!parsed.success) throw fail(502, 'agent_error', 'Aktion fehlgeschlagen');
    if (!parsed.data.mqtt) throw fail(502, 'agent_error', 'Drucker nicht erreichbar');
    return parsed.data;
  }

  async probe(id: string): Promise<PrinterProbeResponse> {
    const p = this.must(id);
    const data = await this.probeRaw(p);
    const v = (c: PrinterProbeData['mqtt']) =>
      c
        ? { fingerprint: c.fingerprint, subject: c.subject, issuer: c.issuer, validTo: c.validTo }
        : null;
    return { mqtt: v(data.mqtt), ftps: v(data.ftps), camera: v(data.camera) };
  }

  /**
   * Stores the confirmed fingerprints with their chains. A fresh probe must show
   * exactly what the admin confirmed (and what the earlier probe showed).
   */
  async trust(id: string, body: PrinterTrustRequest): Promise<PrinterView> {
    const p = this.must(id);
    const fresh = await this.probeRaw(p);
    const pinOf = (
      confirmed: string | null,
      seen: PrinterProbeData['mqtt'],
    ): StoredPin | null | 'mismatch' => {
      if (confirmed === null) return null;
      if (!seen || seen.fingerprint !== confirmed) return 'mismatch';
      return { fingerprint: seen.fingerprint, pem: seen.pem };
    };
    const mqtt = pinOf(body.mqtt, fresh.mqtt);
    const ftps = pinOf(body.ftps, fresh.ftps);
    const camera = pinOf(body.camera, fresh.camera);
    if (mqtt === 'mismatch' || mqtt === null || ftps === 'mismatch' || camera === 'mismatch') {
      throw fail(409, 'conflict', 'Zertifikat des Druckers hat sich geändert');
    }
    const next: StoredPrinter = { ...p, pins: { mqtt, ftps, camera } };
    this.store.save(next);
    const r = this.runtime(id);
    r.connectedWith = null;
    this.audit('printer.cert_pinned', id, {
      mqtt: mqtt.fingerprint,
      ftps: ftps?.fingerprint ?? null,
      camera: camera?.fingerprint ?? null,
    });
    await this.track(this.poll(next));
    return this.view(next);
  }

  // ---- polling -------------------------------------------------------------------

  private connectParams(p: StoredPrinter, code: string) {
    const mqtt = p.pins.mqtt;
    if (!mqtt) return null;
    const kind = this.cameraKind(p);
    const camera = kind === 'none' ? null : p.pins.camera;
    return {
      printerId: p.id,
      host: p.host,
      serial: p.serial,
      accessCode: code,
      model: p.model,
      camera: kind,
      pins: { mqtt, ftps: p.pins.ftps, camera },
    };
  }

  /** Fingerprint of the config last sent with printer.connect (never the code itself). */
  private configKey(p: StoredPrinter): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          p.host,
          p.serial,
          p.model,
          p.pins,
          this.cameraKind(p),
          this.store.code(p.id),
        ]),
      )
      .digest('hex');
  }

  private async ensureConnected(p: StoredPrinter, force = false): Promise<boolean> {
    const r = this.runtime(p.id);
    const key = this.configKey(p);
    if (!force && r.connectedWith === key) return true;
    const code = this.store.code(p.id);
    const params = code === null ? null : this.connectParams(p, code);
    if (!params) return false;
    await this.ctx.hub.call(p.serverId, 'printer.connect', params, { timeoutMs: 15_000 });
    r.connectedWith = key;
    return true;
  }

  private pollAll(): Promise<void> {
    if (this.polling) return Promise.resolve();
    this.polling = true;
    const all = Promise.allSettled(this.store.list().map((p) => this.poll(p))).then(() => {
      this.polling = false;
    });
    return this.track(all);
  }

  private async poll(p: StoredPrinter): Promise<void> {
    const r = this.runtime(p.id);
    const now = this.ctx.now();
    if (!this.store.codeSet(p.id) || !p.pins.mqtt) return;
    if (!this.ctx.hub.isConnected(p.serverId)) {
      this.unreachable(p, now);
      return;
    }
    let data: unknown;
    try {
      if (!(await this.ensureConnected(p))) return;
      try {
        data = await this.ctx.hub.call(
          p.serverId,
          'printer.status',
          { printerId: p.id },
          { timeoutMs: 8_000 },
        );
      } catch (err) {
        if (!(err instanceof RpcError) || err.code !== 'not_found') throw err;
        // The agent restarted and lost the session: connect again.
        await this.ensureConnected(p, true);
        data = await this.ctx.hub.call(
          p.serverId,
          'printer.status',
          { printerId: p.id },
          { timeoutMs: 8_000 },
        );
      }
    } catch (err) {
      r.problem = err instanceof RpcError && err.code === 'not_allowed' ? 'agent_outdated' : null;
      this.unreachable(p, now);
      return;
    }
    const parsed = printerStatusDataSchema.safeParse(data);
    if (!parsed.success) return;
    r.problem = null;
    const prev = r.live?.status ?? null;
    r.live = { status: parsed.data, at: now };
    if (parsed.data.connection === 'online') {
      r.offlineSince = null;
      this.ctx.alerts.resolve(`printer:${p.id}:offline`, {
        title: `${p.name} wieder erreichbar`,
        body: `Verbindung zum Drucker steht wieder (${clockTime(now)}).`,
      });
      this.transitions(p, prev, parsed.data, now);
    } else {
      this.unreachable(p, now);
    }
  }

  private unreachable(p: StoredPrinter, now: number): void {
    const r = this.runtime(p.id);
    const job = this.store.job(p.id);
    if (!job) return;
    r.offlineSince ??= now;
    if (now - r.offlineSince >= PRINTER_OFFLINE_ALERT_MS) {
      this.ctx.alerts.raise(
        `printer:${p.id}:offline`,
        'warn',
        `${p.name} offline während des Drucks`,
        `Seit ${clockTime(r.offlineSince)} keine Verbindung zum Drucker. Der Druck läuft vielleicht weiter.`,
        p.serverId,
        'system',
      );
    }
  }

  /** History and alerts from the change between two reports. */
  private transitions(
    p: StoredPrinter,
    prev: PrinterStatusData | null,
    s: PrinterStatusData,
    now: number,
  ): void {
    const job = this.store.job(p.id);
    const active = s.state === 'printing' || s.state === 'paused' || s.state === 'prepare';
    if (active && !job) {
      this.store.setJob(p.id, { startedAt: now, fileName: s.fileName });
    }
    if (s.state === 'paused' && prev?.state !== 'paused') {
      const own = now - this.runtime(p.id).ownPauseAt < OWN_PAUSE_MS;
      if (!own) {
        this.ctx.alerts.raise(
          `printer:${p.id}:paused`,
          'warn',
          `${p.name}: Druck pausiert`,
          `${s.fileName ?? 'Druck'} wurde um ${clockTime(now)} angehalten${s.hms.length ? ` (${s.hms.map(hmsText).join(', ')})` : ''}.`,
          p.serverId,
          'system',
        );
      }
    }
    if (s.state !== 'paused') this.ctx.alerts.resolve(`printer:${p.id}:paused`);
    // HMS messages of the printer (filament out, nozzle clog ...).
    const worst = s.hms
      .map(hmsAlertLevel)
      .reduce<'crit' | 'warn' | null>(
        (a, b) => (a === 'crit' || b === 'crit' ? 'crit' : (a ?? b)),
        null,
      );
    if (worst) {
      this.ctx.alerts.raise(
        `printer:${p.id}:hms`,
        worst,
        `${p.name}: Meldung vom Drucker`,
        s.hms.map(hmsText).join(', '),
        p.serverId,
        'system',
      );
    } else {
      this.ctx.alerts.resolve(`printer:${p.id}:hms`);
    }
    const ended = s.state === 'finished' || s.state === 'failed';
    if (ended && job) {
      const cancelled = s.state === 'failed' && s.errorCode === PRINTER_CANCELLED_ERROR;
      const outcome = s.state === 'finished' ? 'finished' : cancelled ? 'cancelled' : 'failed';
      const durationMin = Math.max(0, Math.round((now - job.startedAt) / 60_000));
      this.store.addHistory(p.id, {
        fileName: s.fileName ?? job.fileName,
        startedAt: new Date(job.startedAt).toISOString(),
        endedAt: new Date(now).toISOString(),
        durationMin,
        outcome,
        layers: s.totalLayers,
      });
      this.store.setJob(p.id, null);
      this.onPrintEnded?.(p.id, outcome);
      const name = s.fileName ?? job.fileName ?? 'Druck';
      if (outcome === 'finished') {
        this.ctx.alerts.log(
          `printer:${p.id}:finished`,
          'info',
          `${p.name}: Druck fertig`,
          `${name} ist um ${clockTime(now)} fertig geworden (${durationMin} Min).`,
          p.serverId,
          'system',
        );
      } else if (outcome === 'cancelled') {
        this.ctx.alerts.log(
          `printer:${p.id}:cancelled`,
          'info',
          `${p.name}: Druck abgebrochen`,
          `${name} wurde um ${clockTime(now)} abgebrochen.`,
          p.serverId,
          'system',
        );
      } else {
        this.ctx.alerts.raise(
          `printer:${p.id}:failed`,
          'warn',
          `${p.name}: Druck fehlgeschlagen`,
          `${name} ist um ${clockTime(now)} fehlgeschlagen${s.errorCode ? ` (Fehler ${s.errorCode.toString(16).toUpperCase()})` : ''}.`,
          p.serverId,
          'system',
        );
      }
    }
    if (active) this.ctx.alerts.resolve(`printer:${p.id}:failed`);
  }

  // ---- control -------------------------------------------------------------------

  private controllable(id: string): StoredPrinter {
    const p = this.must(id);
    if (!p.controlEnabled) {
      throw fail(409, 'conflict', 'Steuern ist ausgeschaltet (Entwicklermodus am Drucker nötig)');
    }
    this.ready(p);
    return p;
  }

  private ready(p: StoredPrinter): void {
    if (!this.store.codeSet(p.id)) throw fail(409, 'conflict', 'Zugangscode fehlt');
    if (!p.pins.mqtt) throw fail(409, 'conflict', 'Zertifikat noch nicht bestätigt');
    if (!this.ctx.hub.isConnected(p.serverId))
      throw fail(409, 'agent_offline', 'Agent nicht verbunden');
  }

  private async sendCommand(
    p: StoredPrinter,
    command:
      | PrinterControlRequest
      | { kind: 'stop' }
      | { kind: 'print'; job: ReturnType<typeof printerPrintRequestSchema.parse> },
  ): Promise<void> {
    try {
      await this.ensureConnected(p);
      await this.ctx.hub.call(
        p.serverId,
        'printer.command',
        { printerId: p.id, command },
        { timeoutMs: 10_000 },
      );
    } catch (err) {
      throw httpOfRpc(err);
    }
    // Next poll right away so the UI sees the effect.
    void this.track(this.poll(p));
  }

  async control(id: string, req: PrinterControlRequest): Promise<void> {
    const p = this.controllable(id);
    if (req.kind === 'pause') this.runtime(id).ownPauseAt = this.ctx.now();
    await this.sendCommand(p, req);
    this.audit(
      `printer.${req.kind}`,
      id,
      req.kind === 'light'
        ? { on: req.on }
        : req.kind === 'speed'
          ? { level: req.level }
          : undefined,
    );
  }

  async stopPrint(id: string, confirmName: string): Promise<void> {
    const p = this.controllable(id);
    if (confirmName !== p.name) throw fail(400, 'confirm_mismatch');
    await this.sendCommand(p, { kind: 'stop' });
    this.audit('printer.stop', id);
  }

  /** Control allowed and no print running (else 409). */
  assertCanPrint(id: string): StoredPrinter {
    const p = this.controllable(id);
    const live = this.rt.get(id)?.live?.status;
    if (
      live &&
      (live.state === 'printing' || live.state === 'paused' || live.state === 'prepare')
    ) {
      throw fail(409, 'busy', 'Drucker ist beschäftigt');
    }
    return p;
  }

  /**
   * One start at a time per printer (admin print, friend approval with its upload).
   * Returns the release function; a second caller gets 409 busy.
   */
  lockPrint(id: string): () => void {
    if (this.printLocks.has(id)) throw fail(409, 'busy', 'Drucker ist beschäftigt');
    this.printLocks.add(id);
    return () => this.printLocks.delete(id);
  }

  /** `held`: the caller already holds lockPrint (friend approval). */
  async print(id: string, body: PrinterPrintRequest, held = false): Promise<void> {
    const job = printerPrintRequestSchema.parse(body);
    const p = this.assertCanPrint(id);
    const release = held ? null : this.lockPrint(id);
    try {
      await this.sendCommand(p, { kind: 'print', job });
    } finally {
      release?.();
    }
    this.audit('printer.print', id, { file: job.file, plate: job.plate });
  }

  // ---- files ---------------------------------------------------------------------

  async files(id: string): Promise<PrinterFilesResponse> {
    const p = this.must(id);
    this.ready(p);
    if (!p.pins.ftps) throw fail(409, 'conflict', 'Zertifikat noch nicht bestätigt');
    let data: unknown;
    try {
      await this.ensureConnected(p);
      data = await this.ctx.hub.call(
        p.serverId,
        'printer.files',
        { printerId: p.id },
        { timeoutMs: 30_000 },
      );
    } catch (err) {
      throw httpOfRpc(err);
    }
    const parsed = printerFilesDataSchema.safeParse(data);
    if (!parsed.success) throw fail(502, 'agent_error', 'Aktion fehlgeschlagen');
    const ours = new Set(this.must(id).uploaded);
    return { files: parsed.data.files.map((f) => ({ ...f, ours: ours.has(f.name) })) };
  }

  /**
   * Streams an upload to the printer in PRINTER_UPLOAD_CHUNK_BYTES pieces. The
   * first bytes must match the type (.3mf = ZIP, .gcode = text without NUL).
   */
  async upload(
    id: string,
    name: string,
    declared: number,
    body: AsyncIterable<Buffer>,
  ): Promise<void> {
    const p = this.must(id);
    this.ready(p);
    if (!p.pins.ftps) throw fail(409, 'conflict', 'Zertifikat noch nicht bestätigt');
    if (!Number.isInteger(declared) || declared < 1 || declared > PRINTER_UPLOAD_MAX_BYTES) {
      throw fail(413, 'invalid_input');
    }
    // Never overwrite a file on the printer that the Zentrale did not upload itself.
    const existing = await this.files(id);
    if (existing.files.some((f) => f.name === name && !f.ours)) {
      throw fail(409, 'conflict', 'Eine Datei mit diesem Namen liegt schon auf dem Drucker');
    }
    const uploadId = randomBytes(12).toString('base64url');
    const call = (
      action: 'printer.upload.chunk' | 'printer.upload.end' | 'printer.upload.abort',
      params: Record<string, unknown>,
    ) => this.ctx.hub.call(p.serverId, action, params as never, { timeoutMs: 60_000 });
    try {
      await this.ensureConnected(p);
      await this.ctx.hub.call(
        p.serverId,
        'printer.upload.begin',
        { printerId: p.id, uploadId, name, bytes: declared },
        { timeoutMs: 30_000 },
      );
    } catch (err) {
      throw httpOfRpc(err);
    }
    const hash = createHash('sha256');
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let seq = 0;
    let total = 0;
    const type = new TypeCheck(name);
    const flush = async (all: boolean): Promise<void> => {
      while (pendingBytes >= PRINTER_UPLOAD_CHUNK_BYTES || (all && pendingBytes > 0)) {
        const buf = Buffer.concat(pending);
        const piece = buf.subarray(0, PRINTER_UPLOAD_CHUNK_BYTES);
        const rest = buf.subarray(piece.length);
        pending = rest.length ? [rest] : [];
        pendingBytes = rest.length;
        await call('printer.upload.chunk', { uploadId, seq, data: piece.toString('base64') });
        seq++;
      }
    };
    try {
      for await (const chunk of body) {
        total += chunk.length;
        if (total > declared) throw fail(413, 'invalid_input');
        if (!type.push(chunk)) throw fail(400, 'invalid_input');
        hash.update(chunk);
        pending.push(chunk);
        pendingBytes += chunk.length;
        await flush(false);
      }
      if (total !== declared) throw fail(400, 'invalid_input');
      if (!type.done()) throw fail(400, 'invalid_input');
      await flush(true);
      await call('printer.upload.end', { uploadId, sha256: hash.digest('hex') });
    } catch (err) {
      await call('printer.upload.abort', { uploadId }).catch(() => undefined);
      throw httpOfRpc(err);
    }
    const now = this.must(id);
    if (!now.uploaded.includes(name)) {
      this.store.save({ ...now, uploaded: [name, ...now.uploaded].slice(0, 500) });
    }
    this.audit('printer.upload', id, { file: name, bytes: declared });
  }

  async deleteFile(id: string, name: string): Promise<void> {
    const p = this.must(id);
    if (!p.uploaded.includes(name)) throw fail(403, 'forbidden');
    this.ready(p);
    try {
      await this.ensureConnected(p);
      await this.ctx.hub.call(
        p.serverId,
        'printer.file.delete',
        { printerId: p.id, name },
        { timeoutMs: 30_000 },
      );
    } catch (err) {
      const e = httpOfRpc(err);
      if (e.code !== 'not_found') throw e;
    }
    const cur = this.must(id);
    this.store.save({ ...cur, uploaded: cur.uploaded.filter((n) => n !== name) });
    this.audit('printer.file_delete', id, { file: name });
  }

  // ---- camera --------------------------------------------------------------------

  async camera(id: string): Promise<Buffer> {
    const p = this.must(id);
    if (!this.hasCamera(p)) throw fail(404, 'not_found');
    this.ready(p);
    // rtsps models need ffmpeg in the agent; the view shows the hint instead.
    if (this.liveOf(p)?.cameraState === 'no_ffmpeg') throw fail(404, 'not_found');
    const r = this.runtime(id);
    const now = this.ctx.now();
    if (r.camera && now - r.camera.at < CAMERA_CACHE_MS) return r.camera.jpeg;
    let data: unknown;
    try {
      await this.ensureConnected(p);
      data = await this.ctx.hub.call(
        p.serverId,
        'printer.camera',
        { printerId: p.id },
        { timeoutMs: 15_000 },
      );
    } catch (err) {
      throw httpOfRpc(err);
    }
    const parsed = printerCameraDataSchema.safeParse(data);
    if (!parsed.success) throw fail(502, 'agent_error', 'Aktion fehlgeschlagen');
    const jpeg = Buffer.from(parsed.data.jpeg, 'base64');
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8)
      throw fail(502, 'agent_error', 'Aktion fehlgeschlagen');
    r.camera = { at: now, jpeg };
    return jpeg;
  }

  // ---- history and wall ------------------------------------------------------------

  history(id: string): PrinterHistoryResponse {
    this.must(id);
    const entries = this.store.history(id);
    const count = (o: string) => entries.filter((e) => e.outcome === o).length;
    return {
      entries,
      stats: {
        prints: entries.length,
        finished: count('finished'),
        failed: count('failed'),
        cancelled: count('cancelled'),
        totalMin: entries.reduce((a, e) => a + e.durationMin, 0),
      },
    };
  }

  wall(): PrinterWallResponse {
    return {
      printers: this.store.list().map((p) => {
        const live = this.liveOf(p);
        const online = live?.connection === 'online' && this.problemOf(p) === null;
        return {
          name: p.name,
          online,
          state: online && live ? live.state : 'unknown',
          fileName: online && live ? live.fileName : null,
          progress: online && live ? live.progress : null,
          remainingMin: online && live ? live.remainingMin : null,
          finishAt: online && live ? live.finishAt : null,
          camera: this.hasCamera(p) && live?.cameraState === 'ready',
        };
      }),
    };
  }

  /** Camera of the n-th printer (wall: no ids). */
  async wallCamera(i: number): Promise<Buffer> {
    const p = this.store.list()[i];
    if (!p) throw fail(404, 'not_found');
    return this.camera(p.id);
  }
}

/**
 * Streaming type check: .3mf must start with the ZIP signature (buffered until 4 bytes
 * are there), .gcode must not contain NUL anywhere (every chunk is scanned).
 */
export class TypeCheck {
  private head = Buffer.alloc(0);
  private decided = false;
  private readonly gcode: boolean;

  constructor(private readonly name: string) {
    this.gcode = /\.gcode$/i.test(name);
  }

  /** false: the file does not fit its extension. */
  push(chunk: Buffer): boolean {
    if (this.gcode) return !chunk.includes(0);
    if (this.decided) return true;
    this.head = Buffer.concat([this.head, chunk.subarray(0, 4 - this.head.length)]);
    if (this.head.length < 4) return true;
    this.decided = true;
    return typeMatches(this.name, this.head);
  }

  /** At the end of the stream: a .3mf with fewer than 4 bytes is not a ZIP. */
  done(): boolean {
    return this.gcode || this.decided;
  }
}

/** The first bytes must fit the extension. */
export function typeMatches(name: string, head: Buffer): boolean {
  if (/\.3mf$/i.test(name)) {
    return (
      head.length >= 4 &&
      head[0] === 0x50 &&
      head[1] === 0x4b &&
      head[2] === 0x03 &&
      head[3] === 0x04
    );
  }
  return !head.includes(0);
}

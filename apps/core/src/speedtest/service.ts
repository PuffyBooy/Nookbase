import { asc, desc, eq, gte, lt } from 'drizzle-orm';
import {
  defaultSpeedtestSettings,
  effectiveSpeedtestEngine,
  ooklaInstallDataSchema,
  OOKLA_RUN_TIMEOUT_SEC,
  speedtestDataSchema,
  speedtestResultSchema,
  speedtestSettingsSchema,
  SPEEDTEST_KEEP_DAYS,
  SPEEDTEST_MANUAL_GAP_MS,
  SPEEDTEST_SLOW_ALERT_KEY,
  SPEEDTEST_SLOW_STREAK,
  type SpeedtestData,
  type SpeedtestEngine,
  type SpeedtestResponse,
  type SpeedtestResult,
  type SpeedtestSettings,
} from '@hz/shared';
import { RpcError } from '../agents/hub.js';
import { writeAudit } from '../db/audit.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { servers, speedtestResults, type SpeedtestResultRow } from '../db/schema.js';
import type { FeatureContext } from '../features.js';
import { clockTime } from '../format.js';
import { HttpError } from '../http/errors.js';

export const SPEEDTEST_SETTING = 'speedtest';
export const SPEEDTEST_TICK_MS = 60_000;
export const MSG_NO_SERVER = 'Kein Server für den Speedtest gewählt';
export const MSG_SERVER_OFFLINE = 'Der Speedtest-Server ist offline';
export const MSG_OOKLA_INSTALL_FAILED = 'Ookla-CLI konnte nicht installiert werden';
/** Install: download (~1 MB) + checksum + unpack in the agent. */
const OOKLA_INSTALL_TIMEOUT_MS = 120_000;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;

export type Trigger = 'schedule' | 'manual';

const mbps = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 });
const fmt = (v: number): string => `${mbps.format(v)} Mbit/s`;

const errorText = (err: unknown): string => {
  if (!(err instanceof RpcError)) return 'Messung fehlgeschlagen';
  switch (err.code) {
    case 'offline':
    case 'disconnected':
      return 'Server offline';
    case 'timeout':
      return 'Zeitüberschreitung';
    case 'busy':
      return 'Messung läuft bereits';
    case 'not_allowed':
      return 'Vom Agent abgelehnt';
    case 'not_found':
      return 'Ookla-CLI nicht installiert';
    default:
      return 'Messung fehlgeschlagen';
  }
};

/** Engine columns of a result row (migration 20). */
export interface ResultSource {
  engine: SpeedtestEngine;
  fallback: boolean;
  colo: string | null;
  location: string | null;
}

/**
 * Fixed German text for a failed install. The agent's message is only matched against
 * its own fixed phrases (actions/ookla.ts), never shown.
 */
export function installErrorText(err: unknown): string {
  if (!(err instanceof RpcError)) return 'Installation fehlgeschlagen';
  const d = err.detail;
  switch (err.code) {
    case 'offline':
    case 'disconnected':
      return 'Server offline';
    case 'timeout':
      return 'Zeitüberschreitung';
    case 'busy':
      return 'Installation läuft bereits';
    // Agents before the Ookla engine refuse the unknown action.
    case 'not_allowed':
      return 'Agent zu alt, bitte aktualisieren';
    default:
      break;
  }
  if (d.startsWith('checksum mismatch')) return 'Prüfsumme falsch, nichts installiert';
  if (d.startsWith('download redirected')) return 'Download umgeleitet, bitte melden';
  if (d.startsWith('CPU architecture')) return 'CPU-Architektur nicht unterstützt';
  if (d.startsWith('download') || d.includes('not reachable') || d.startsWith('invalid tarball')) {
    return 'Download fehlgeschlagen';
  }
  return 'Installation fehlgeschlagen';
}

type AgentRun =
  { ok: true; data: SpeedtestData } | { ok: false; error: string; notInstalled: boolean };

const avg = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100;

/**
 * Speed test history (api/speedtest.ts). Job `speedtest.tick` (every minute)
 * starts a test when intervalHours have passed since the last start; "Jetzt
 * messen" starts one at once (409 busy, 429 within 5 min, 409 without server).
 * Engine: Ookla CLI when wanted, accepted and installed on the chosen server
 * (effectiveSpeedtestEngine), else Cloudflare; a failed Ookla run falls back to
 * Cloudflare in the same run. The agent fixes every host (install.speedtest.net,
 * speed.cloudflare.com); the core sends no URL.
 */
export class SpeedtestService {
  private running: Promise<void> | null = null;
  private installing = false;
  private lastStart: number | null = null;
  /** Base of the first scheduled test when there is no result yet. */
  private armedAt: number;
  private removeJob: (() => void) | null = null;
  private lastPrune = 0;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly opts: { tickMs: number },
  ) {
    this.armedAt = ctx.now();
  }

  get enabled(): boolean {
    return this.ctx.modules.enabled('speedtest');
  }

  start(): void {
    if (this.removeJob) return;
    this.armedAt = this.ctx.now();
    this.removeJob = this.ctx.scheduler.every('speedtest.tick', this.opts.tickMs, () =>
      this.tick(),
    );
  }

  stop(): void {
    this.removeJob?.();
    this.removeJob = null;
  }

  disable(): void {
    this.stop();
    this.ctx.alerts.resolveAllWithPrefix('speedtest:');
  }

  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  // ---- settings ---------------------------------------------------------------------

  /** Stored settings; documents from before the Ookla engine get its defaults. */
  settings(): SpeedtestSettings {
    const p = speedtestSettingsSchema.safeParse(readSetting(this.ctx.db, SPEEDTEST_SETTING));
    return p.success ? p.data : { ...defaultSpeedtestSettings };
  }

  /** Merges a validated patch; the server must exist. The ookla state is never patched. */
  update(patch: {
    [K in Exclude<keyof SpeedtestSettings, 'ookla'>]?: SpeedtestSettings[K] | undefined;
  }): void {
    const now = this.ctx.now();
    const prev = this.settings();
    const defined = Object.fromEntries(
      Object.entries(patch).filter(([k, v]) => v !== undefined && k !== 'ookla'),
    );
    const next = speedtestSettingsSchema.parse({ ...prev, ...defined, ookla: prev.ookla });
    if (next.serverId !== null && !this.serverExists(next.serverId)) {
      throw new HttpError(404, 'not_found');
    }
    writeSetting(this.ctx.db, SPEEDTEST_SETTING, next, now);
    if (next.serverId !== prev.serverId) this.armedAt = now;
    writeAudit(this.ctx.db, now, {
      actor: 'admin',
      action: 'speedtest.settings',
      details: {
        serverId: next.serverId,
        intervalHours: next.intervalHours,
        maxMb: next.maxMb,
        maxSeconds: next.maxSeconds,
        minDownMbps: next.minDownMbps,
        minUpMbps: next.minUpMbps,
        engine: next.engine,
        ooklaServerId: next.ooklaServerId,
      },
    });
  }

  private writeOokla(ookla: SpeedtestSettings['ookla']): void {
    const next = speedtestSettingsSchema.parse({ ...this.settings(), ookla });
    writeSetting(this.ctx.db, SPEEDTEST_SETTING, next, this.ctx.now());
  }

  private serverExists(id: string): boolean {
    return (
      this.ctx.db.select({ id: servers.id }).from(servers).where(eq(servers.id, id)).get() !==
      undefined
    );
  }

  // ---- Ookla ------------------------------------------------------------------------

  isInstalling(): boolean {
    return this.installing;
  }

  /**
   * The admin accepted the Ookla license + GDPR terms (the route checks step-up and the
   * literal-true flags). Stores the acceptance time, then the chosen server downloads
   * and verifies the CLI (speedtest.install). The acceptance stays when that fails.
   */
  async acceptAndInstallOokla(): Promise<void> {
    const s = this.settings();
    if (s.serverId === null) throw new HttpError(409, 'conflict', undefined, MSG_NO_SERVER);
    if (!this.ctx.hub.isConnected(s.serverId)) {
      throw new HttpError(409, 'agent_offline', undefined, MSG_SERVER_OFFLINE);
    }
    if (this.installing || this.running) throw new HttpError(409, 'busy');
    const serverId = s.serverId;
    const acceptedAt = this.ctx.now();
    this.writeOokla({ acceptedAt, installed: s.ookla.installed });
    writeAudit(this.ctx.db, acceptedAt, {
      actor: 'admin',
      action: 'speedtest.ookla.accept',
      target: serverId,
    });
    this.installing = true;
    let data: unknown;
    try {
      data = await this.ctx.hub.call(
        serverId,
        'speedtest.install',
        { acceptLicense: true, acceptGdpr: true },
        { timeoutMs: OOKLA_INSTALL_TIMEOUT_MS },
      );
    } catch (err) {
      writeAudit(this.ctx.db, this.ctx.now(), {
        actor: 'admin',
        action: 'speedtest.ookla.install',
        target: serverId,
        details: { ok: false },
      });
      const timeout = err instanceof RpcError && err.code === 'timeout';
      throw new HttpError(
        timeout ? 504 : 502,
        timeout ? 'agent_timeout' : 'agent_error',
        undefined,
        `${MSG_OOKLA_INSTALL_FAILED}: ${installErrorText(err)}`,
      );
    } finally {
      this.installing = false;
    }
    const parsed = ooklaInstallDataSchema.safeParse(data);
    if (!parsed.success) {
      throw new HttpError(502, 'agent_error', undefined, MSG_OOKLA_INSTALL_FAILED);
    }
    const at = this.ctx.now();
    this.writeOokla({ acceptedAt, installed: { serverId, version: parsed.data.version, at } });
    writeAudit(this.ctx.db, at, {
      actor: 'admin',
      action: 'speedtest.ookla.install',
      target: serverId,
      details: { version: parsed.data.version, arch: parsed.data.arch },
    });
  }

  /**
   * Withdraws the acceptance: no Ookla run any more (Cloudflare measures). 409 busy while
   * an install runs (it would write its result over the withdrawal). The server that has
   * the CLI deletes it (speedtest.uninstall) when it is online; returns whether it did.
   */
  async withdrawOokla(): Promise<boolean> {
    if (this.installing) throw new HttpError(409, 'busy');
    const prev = this.settings().ookla.installed;
    this.writeOokla({ acceptedAt: null, installed: null });
    writeAudit(this.ctx.db, this.ctx.now(), {
      actor: 'admin',
      action: 'speedtest.ookla.withdraw',
      ...(prev ? { target: prev.serverId } : {}),
    });
    const target = prev?.serverId ?? this.settings().serverId;
    if (target === null || !this.ctx.hub.isConnected(target)) return false;
    try {
      await this.ctx.hub.call(target, 'speedtest.uninstall', {}, { timeoutMs: 30_000 });
      return true;
    } catch (err) {
      this.ctx.log.warn(
        { code: err instanceof RpcError ? err.code : 'error' },
        'ookla cli could not be removed',
      );
      return false;
    }
  }

  /** The agent reports the CLI missing (new volume, other server): install again. */
  private forgetInstall(serverId: string): void {
    const s = this.settings();
    if (s.ookla.installed?.serverId === serverId) {
      this.writeOokla({ acceptedAt: s.ookla.acceptedAt, installed: null });
    }
  }

  // ---- reads ------------------------------------------------------------------------

  private toResult(r: SpeedtestResultRow): SpeedtestResult {
    return speedtestResultSchema.parse({
      id: r.id,
      at: r.at,
      serverId: r.serverId,
      trigger: r.trigger,
      ok: r.ok,
      downloadMbps: r.downloadMbps,
      uploadMbps: r.uploadMbps,
      latencyMs: r.latencyMs,
      jitterMs: r.jitterMs,
      bytes: r.bytes,
      engine: r.engine === 'ookla' ? 'ookla' : 'cloudflare',
      fallback: r.fallback,
      colo: r.colo,
      location: r.location,
      error: r.error,
    });
  }

  private lastResultAt(): number | null {
    return (
      this.ctx.db
        .select({ at: speedtestResults.at })
        .from(speedtestResults)
        .orderBy(desc(speedtestResults.at))
        .limit(1)
        .get()?.at ?? null
    );
  }

  /** Last start: in memory (also while running), else the newest stored result. */
  private lastStartAt(): number | null {
    const stored = this.lastResultAt();
    if (this.lastStart === null) return stored;
    return stored === null ? this.lastStart : Math.max(stored, this.lastStart);
  }

  nextRunAt(s = this.settings()): number | null {
    if (!this.enabled || s.serverId === null) return null;
    return (this.lastStartAt() ?? this.armedAt) + s.intervalHours * HOUR;
  }

  isRunning(): boolean {
    return this.running !== null;
  }

  response(days: number): SpeedtestResponse {
    const s = this.settings();
    const rows = this.ctx.db
      .select()
      .from(speedtestResults)
      .where(gte(speedtestResults.at, this.ctx.now() - days * DAY))
      .orderBy(asc(speedtestResults.at), asc(speedtestResults.id))
      .all();
    const results = rows.map((r) => this.toResult(r));
    const good = results.filter((r) => r.ok);
    const downs = good.flatMap((r) => (r.downloadMbps === null ? [] : [r.downloadMbps]));
    const ups = good.flatMap((r) => (r.uploadMbps === null ? [] : [r.uploadMbps]));
    const lat = good.flatMap((r) => (r.latencyMs === null ? [] : [r.latencyMs]));
    const limited = s.minDownMbps !== null || s.minUpMbps !== null;
    return {
      settings: s,
      results,
      summary: {
        count: results.length,
        avgDownMbps: avg(downs),
        avgUpMbps: avg(ups),
        avgLatencyMs: avg(lat),
        minDownMbps: downs.length === 0 ? null : Math.min(...downs),
        maxDownMbps: downs.length === 0 ? null : Math.max(...downs),
        slowShare:
          !limited || good.length === 0
            ? null
            : good.filter((r) => this.isSlow(r, s)).length / good.length,
      },
      running: this.isRunning(),
      nextRunAt: this.nextRunAt(s),
      engine: effectiveSpeedtestEngine(s),
      installing: this.installing,
    };
  }

  // ---- runs -------------------------------------------------------------------------

  tick(): void {
    if (!this.enabled) return;
    const now = this.ctx.now();
    if (now - this.lastPrune >= HOUR) {
      this.lastPrune = now;
      this.prune();
    }
    const s = this.settings();
    const next = this.nextRunAt(s);
    if (next === null || next > now || this.running || this.installing) return;
    this.begin(s, 'schedule');
  }

  prune(): void {
    const cutoff = this.ctx.now() - SPEEDTEST_KEEP_DAYS * DAY;
    this.ctx.db.delete(speedtestResults).where(lt(speedtestResults.at, cutoff)).run();
  }

  /** "Jetzt messen". Returns the start time. */
  runNow(): number {
    const s = this.settings();
    if (this.running || this.installing) throw new HttpError(409, 'busy');
    if (s.serverId === null) throw new HttpError(409, 'conflict', undefined, MSG_NO_SERVER);
    if (!this.ctx.hub.isConnected(s.serverId)) {
      throw new HttpError(409, 'agent_offline', undefined, MSG_SERVER_OFFLINE);
    }
    const now = this.ctx.now();
    const last = this.lastStartAt();
    if (last !== null && now - last < SPEEDTEST_MANUAL_GAP_MS) {
      throw new HttpError(
        429,
        'rate_limited',
        Math.ceil((SPEEDTEST_MANUAL_GAP_MS - (now - last)) / 1000),
      );
    }
    writeAudit(this.ctx.db, now, {
      actor: 'admin',
      action: 'speedtest.run',
      target: s.serverId,
    });
    return this.begin(s, 'manual');
  }

  private begin(s: SpeedtestSettings, trigger: Trigger): number {
    const serverId = s.serverId;
    if (serverId === null) throw new HttpError(409, 'conflict', undefined, MSG_NO_SERVER);
    const startedAt = this.ctx.now();
    this.lastStart = startedAt;
    this.running = this.measure(serverId, s, trigger, startedAt)
      .catch((err: unknown) => {
        this.ctx.log.error({ err: err instanceof Error ? err.name : 'error' }, 'speedtest failed');
      })
      .finally(() => {
        this.running = null;
      });
    return startedAt;
  }

  private async measure(
    serverId: string,
    s: SpeedtestSettings,
    trigger: Trigger,
    at: number,
  ): Promise<void> {
    const store = (src: ResultSource, v: Partial<typeof speedtestResults.$inferInsert>): void => {
      this.ctx.db
        .insert(speedtestResults)
        .values({
          at,
          serverId,
          trigger,
          ok: false,
          bytes: 0,
          ...v,
          engine: src.engine,
          fallback: src.fallback,
          colo: src.colo,
          location: src.location === null ? null : src.location.slice(0, 170),
        })
        .run();
    };
    const wanted = effectiveSpeedtestEngine(s);
    if (!this.ctx.hub.isConnected(serverId)) {
      store(
        { engine: wanted, fallback: false, colo: null, location: null },
        { error: 'Server offline' },
      );
      return;
    }
    let fallback = false;
    let result: AgentRun | null = null;
    if (wanted === 'ookla') {
      result = await this.callAgent(serverId, s, 'ookla');
      if (!result.ok) {
        // Ookla failed: Cloudflare measures in the same run.
        fallback = true;
        if (result.notInstalled) this.forgetInstall(serverId);
        this.ctx.log.warn({ error: result.error }, 'ookla speed test failed, using cloudflare');
      }
    }
    if (result === null || !result.ok) result = await this.callAgent(serverId, s, 'cloudflare');
    if (!result.ok) {
      store(
        { engine: 'cloudflare', fallback, colo: null, location: null },
        { error: result.error },
      );
      return;
    }
    const d = result.data;
    store(
      {
        engine: d.engine,
        fallback,
        colo: d.engine === 'cloudflare' ? d.colo : null,
        location: d.ooklaServer ? `${d.ooklaServer.name} · ${d.ooklaServer.location}` : null,
      },
      {
        ok: true,
        downloadMbps: Math.round(d.downloadMbps * 100) / 100,
        uploadMbps: Math.round(d.uploadMbps * 100) / 100,
        latencyMs: Math.round(d.latencyMs * 100) / 100,
        jitterMs: Math.round(d.jitterMs * 100) / 100,
        bytes: d.downloadBytes + d.uploadBytes,
        error: null,
      },
    );
    if (this.enabled) this.evaluateSlow(serverId);
  }

  private async callAgent(
    serverId: string,
    s: SpeedtestSettings,
    engine: SpeedtestEngine,
  ): Promise<AgentRun> {
    // Cloudflare sends no engine key, so agents before the Ookla engine still accept it.
    const caps = { maxSeconds: s.maxSeconds, maxBytes: s.maxMb * MIB };
    const params =
      engine === 'ookla'
        ? {
            engine,
            ...(s.ooklaServerId !== null ? { ooklaServerId: s.ooklaServerId } : {}),
            ...caps,
          }
        : caps;
    // Cloudflare: latency + download + upload + trace, each bounded by the agent.
    const timeoutMs =
      engine === 'ookla' ? (OOKLA_RUN_TIMEOUT_SEC + 30) * 1000 : (2 * s.maxSeconds + 30) * 1000;
    let data: unknown;
    try {
      data = await this.ctx.hub.call(serverId, 'speedtest.run', params, { timeoutMs });
    } catch (err) {
      return {
        ok: false,
        error: errorText(err),
        notInstalled: err instanceof RpcError && err.code === 'not_found',
      };
    }
    const parsed = speedtestDataSchema.safeParse(data);
    if (!parsed.success || parsed.data.engine !== engine) {
      return { ok: false, error: 'Ungültige Antwort des Agents', notInstalled: false };
    }
    return { ok: true, data: parsed.data };
  }

  private isSlow(r: Pick<SpeedtestResult, 'downloadMbps' | 'uploadMbps'>, s: SpeedtestSettings) {
    return (
      (s.minDownMbps !== null && r.downloadMbps !== null && r.downloadMbps < s.minDownMbps) ||
      (s.minUpMbps !== null && r.uploadMbps !== null && r.uploadMbps < s.minUpMbps)
    );
  }

  /** SPEEDTEST_SLOW_STREAK slow ok results in a row: warn; a good one resolves it. */
  private evaluateSlow(serverId: string): void {
    const s = this.settings();
    const last = this.ctx.db
      .select()
      .from(speedtestResults)
      .where(eq(speedtestResults.ok, true))
      .orderBy(desc(speedtestResults.at), desc(speedtestResults.id))
      .limit(SPEEDTEST_SLOW_STREAK)
      .all()
      .map((r) => this.toResult(r));
    const newest = last[0];
    if (!newest) return;
    const now = this.ctx.now();
    if (!this.isSlow(newest, s)) {
      this.ctx.alerts.resolve(SPEEDTEST_SLOW_ALERT_KEY, {
        title: 'Internet wieder schnell',
        body: `${fmt(newest.downloadMbps ?? 0)} Download, ${fmt(newest.uploadMbps ?? 0)} Upload (${clockTime(now)}).`,
      });
      return;
    }
    if (last.length < SPEEDTEST_SLOW_STREAK || !last.every((r) => this.isSlow(r, s))) return;
    const downSlow =
      s.minDownMbps !== null && newest.downloadMbps !== null && newest.downloadMbps < s.minDownMbps;
    const title = downSlow
      ? `Internet langsam: ${fmt(newest.downloadMbps ?? 0)} statt ${mbps.format(s.minDownMbps ?? 0)}`
      : `Internet langsam: ${fmt(newest.uploadMbps ?? 0)} Upload statt ${mbps.format(s.minUpMbps ?? 0)}`;
    this.ctx.alerts.raise(
      SPEEDTEST_SLOW_ALERT_KEY,
      'warn',
      title,
      `${SPEEDTEST_SLOW_STREAK} Messungen in Folge unter der Schwelle, zuletzt ${clockTime(now)}.`,
      serverId,
      'system',
    );
  }
}

import { and, eq } from 'drizzle-orm';
import {
  APPS_ROOT,
  LOCAL_AI_APP_ID,
  LOCAL_AI_LIMITS,
  LOCAL_AI_MODELS,
  LOCAL_AI_SPEED,
  LOCAL_AI_TEMPLATE_ID,
  localAiBenchmarkSchema,
  localAiModel,
  localAiModelSchema,
  localAiRoutingSchema,
  localAiStateSchema,
  OLLAMA_PORT,
  type LocalAiBenchmark,
  type LocalAiCheck,
  type LocalAiModelId,
  type LocalAiRouting,
  type LocalAiState,
  type LocalAiStatus,
} from '@hz/shared';
import { z } from 'zod';
import type { FastifyBaseLogger } from 'fastify';
import type { AppService } from '../../appstore/service.js';
import type { Clock } from '../../clock.js';
import { writeAudit } from '../../db/audit.js';
import type { Db } from '../../db/index.js';
import { containers } from '../../db/schema.js';
import { readSetting, writeSetting } from '../../db/settings.js';
import { HttpError } from '../../http/errors.js';
import { dockerArch } from '../../games/service.js';
import type { ServerService } from '../../servers/service.js';
import type { ThrottleService } from '../../throttle/service.js';
import { assessServer, freeDiskMbFor } from './check.js';
import { ollamaBase, ollamaCall, OllamaError, type LocalFetch } from './ollama.js';

export const AI_LOCAL_KEY = 'ai.local';
const MIB = 1024 * 1024;
const APP_DIR = `${APPS_ROOT}${LOCAL_AI_APP_ID}`;
/** A pulled model may be at most this much larger than the list says. */
const SIZE_SLACK = 1.25;
const BENCH_PROMPT =
  'Antworte auf Deutsch in zwei kurzen Sätzen: Wozu dient ein Heimserver mit Docker?';

const storedSchema = z.object({
  serverId: z.string().max(64).nullable().catch(null),
  appRowId: z.string().max(64).nullable().catch(null),
  model: localAiModelSchema.nullable().catch(null),
  routing: localAiRoutingSchema.catch('local_then_cloud'),
  state: localAiStateSchema.catch('none'),
  lastError: z.string().max(300).nullable().catch(null),
  benchmark: localAiBenchmarkSchema.nullable().catch(null),
  pulled: z.array(localAiModelSchema).max(10).catch([]),
});
type Stored = z.infer<typeof storedSchema>;

const EMPTY: Stored = {
  serverId: null,
  appRowId: null,
  model: null,
  routing: 'local_then_cloud',
  state: 'none',
  lastError: null,
  benchmark: null,
  pulled: [],
};

export interface LocalAiDeps {
  db: Db;
  now: Clock;
  log: FastifyBaseLogger;
  servers: Pick<ServerService, 'detail' | 'row' | 'isConnected'>;
  throttle: Pick<ThrottleService, 'ramCheck' | 'containerPriority' | 'setContainerPriority'>;
  apps: Pick<AppService, 'install' | 'remove' | 'row'>;
  fetch: LocalFetch;
  /** A cloud provider with key is configured (fallback possible). */
  cloudReady: () => boolean;
  /** Its host for the status line, null without key. */
  cloudHost: () => string | null;
  enabled: () => boolean;
  /** Tests: no real waiting between polls. */
  sleep?: (ms: number) => Promise<void>;
}

/** The local model as the AI service uses it (only while ready). */
export interface LocalTarget {
  url: string;
  model: LocalAiModelId;
}

/**
 * M36 Lokale KI: Ollama on one server (docs/M36-LOKALE-KI-PLAN.md). Installs the
 * app template `ollama` through the M21 AppService (bind tailnet only), pulls a
 * listed model over the Ollama API, measures tokens per second and removes it
 * all again. State lives in the settings key `ai.local` (no migration).
 */
export class LocalAiService {
  private readonly tracked = new Set<Promise<void>>();
  private busyNow = false;
  private job = false;
  private jobSeq = 0;

  constructor(private readonly deps: LocalAiDeps) {}

  // ---- state ----------------------------------------------------------------------

  private stored(): Stored {
    const p = storedSchema.safeParse(readSetting(this.deps.db, AI_LOCAL_KEY) ?? {});
    return p.success ? p.data : { ...EMPTY };
  }

  private save(next: Stored): void {
    writeSetting(this.deps.db, AI_LOCAL_KEY, next, this.deps.now());
  }

  private patch(p: Partial<Stored>): Stored {
    const next = { ...this.stored(), ...p };
    this.save(next);
    return next;
  }

  /**
   * The app row is the truth: removed in the App-Store = not installed any more.
   * Read only (no settings write): GET /api/ai/local has no side effects.
   */
  private current(): Stored {
    const s = this.stored();
    if (s.state === 'none' || s.appRowId === null) return s;
    const row = this.deps.apps.row(s.appRowId);
    if (!row && s.state !== 'installing') return { ...EMPTY, routing: s.routing };
    return s;
  }

  private ipOf(serverId: string | null): string | null {
    if (serverId === null) return null;
    return this.deps.servers.row(serverId)?.tailscaleIp ?? null;
  }

  status(): LocalAiStatus {
    const s = this.current();
    const server = s.serverId ? this.deps.servers.row(s.serverId) : undefined;
    const ip = server?.tailscaleIp ?? null;
    return {
      state: s.state,
      serverId: s.state === 'none' ? null : s.serverId,
      serverName: s.state === 'none' ? null : (server?.name ?? null),
      appId: s.state === 'none' ? null : LOCAL_AI_APP_ID,
      model: s.model,
      pulled: s.pulled,
      routing: s.routing,
      cloudReady: this.deps.cloudReady(),
      cloudHost: this.deps.cloudHost()?.slice(0, 200) ?? null,
      host: s.state !== 'none' && ip ? `${ip}:${OLLAMA_PORT}` : null,
      benchmark: s.benchmark,
      lastError: s.lastError,
      models: LOCAL_AI_MODELS.map((m) => ({
        id: m.id as LocalAiModelId,
        label: m.label,
        params: m.params,
        sizeBytes: m.sizeBytes,
        ramMb: m.ramMb,
      })),
      busy: this.busyNow,
    };
  }

  /** Installed (any state but none): routing applies. */
  installed(): boolean {
    return this.current().state !== 'none';
  }

  routing(): LocalAiRouting {
    return this.stored().routing;
  }

  /** The local model, only when ready (state ready, IP known). */
  target(): LocalTarget | null {
    const s = this.current();
    if (s.state !== 'ready' || s.model === null) return null;
    try {
      return { url: ollamaBase(this.ipOf(s.serverId)), model: s.model };
    } catch {
      return null;
    }
  }

  /** Concurrency 1: returns a release function, or null while a local request runs. */
  acquire(): (() => void) | null {
    if (this.busyNow) return null;
    this.busyNow = true;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.busyNow = false;
    };
  }

  // ---- performance check ------------------------------------------------------------

  check(serverId: string): LocalAiCheck {
    const row = this.deps.servers.row(serverId);
    const det = this.deps.servers.detail(serverId);
    if (!row || !det) throw new HttpError(404, 'not_found');
    const sys = det.system;
    // ramCheck with an impossible need answers the free bytes and the M10 reserve.
    const ram = this.deps.throttle.ramCheck(serverId, Number.MAX_SAFE_INTEGER, []);
    const freeRamMb =
      ram.kind === 'insufficient'
        ? Math.max(0, Math.floor((ram.details.freeBytes - ram.details.reserveBytes) / MIB))
        : null;
    return assessServer({
      serverId,
      serverName: row.name,
      online: this.deps.servers.isConnected(serverId),
      hasTailscaleIp: (() => {
        try {
          ollamaBase(row.tailscaleIp);
          return true;
        } catch {
          return false;
        }
      })(),
      arch: archOf(sys?.arch ?? row.arch ?? null),
      cores: sys?.cpuCores ?? null,
      cpuModel: sys?.cpuModel ?? null,
      avx2: sys?.cpuAvx2 ?? null,
      freeRamMb,
      totalRamMb: det.ram ? Math.floor(det.ram.totalBytes / MIB) : null,
      freeDiskMb: freeDiskMbFor(det.disks, APP_DIR),
    });
  }

  // ---- install, model, remove -------------------------------------------------------

  install(serverId: string, model: LocalAiModelId): LocalAiStatus {
    const s = this.current();
    if (s.state !== 'none') {
      throw new HttpError(409, 'exists', undefined, 'Lokale KI ist schon eingerichtet.');
    }
    const c = this.check(serverId);
    if (c.verdict === 'too_weak') {
      throw new HttpError(409, 'conflict', undefined, `Zu schwach: ${c.reasons[0] ?? ''}`);
    }
    if (!c.fits.includes(model)) {
      throw new HttpError(409, 'conflict', undefined, 'Dieses Modell passt nicht auf den Server.');
    }
    const def = localAiModel(model);
    if (!def) throw new HttpError(400, 'invalid_input');
    // Leave one core for the server itself; RAM limit = model need + 1 GB room.
    const cpus = Math.max(1, (c.cores ?? 2) - 1);
    const memMb = Math.min(65_536, def.ramMb + 1024);
    const app = this.deps.apps.install({
      templateId: LOCAL_AI_TEMPLATE_ID,
      serverId,
      appId: LOCAL_AI_APP_ID,
      name: 'Lokale KI (Ollama)',
      bind: 'tailnet',
      params: { API_PORT: OLLAMA_PORT, CPUS: cpus, MEM_LIMIT_MB: memMb },
    });
    this.save({
      ...EMPTY,
      routing: 'local_then_cloud',
      serverId,
      appRowId: app.id,
      model,
      state: 'installing',
    });
    this.audit('ai.local.installed', { serverId, model, cpus, memMb });
    this.run(async (live) => {
      await this.waitForApp(app.id);
      live();
      await this.setLowPriority(serverId);
      live();
      await this.waitForOllama(serverId);
      live();
      await this.pull(serverId, model, live);
      live();
      this.patch({ state: 'ready', lastError: null });
      await this.benchmarkSafe();
    });
    return this.status();
  }

  changeModel(model: LocalAiModelId): LocalAiStatus {
    const s = this.current();
    if (s.state !== 'ready' || s.serverId === null) {
      throw new HttpError(409, 'conflict', undefined, 'Lokale KI ist nicht bereit.');
    }
    if (this.job) throw new HttpError(409, 'busy');
    const c = this.check(s.serverId);
    if (!c.fits.includes(model) && !s.pulled.includes(model)) {
      throw new HttpError(409, 'conflict', undefined, 'Dieses Modell passt nicht auf den Server.');
    }
    const serverId = s.serverId;
    this.patch({ state: 'pulling', lastError: null });
    this.audit('ai.local.model', { serverId, model });
    this.run(
      async (live) => {
        await this.pull(serverId, model, live);
        live();
        this.patch({ state: 'ready', model, benchmark: null });
        await this.benchmarkSafe();
      },
      // A failed switch keeps the old model in use.
      (text) => this.patch({ state: 'ready', lastError: text }),
    );
    return this.status();
  }

  setRouting(routing: LocalAiRouting): LocalAiStatus {
    const before = this.stored().routing;
    this.patch({ routing });
    this.audit('ai.local.routing', { from: before, to: routing });
    return this.status();
  }

  remove(confirmName: string): LocalAiStatus {
    const s = this.current();
    if (s.state === 'none' || s.appRowId === null) throw new HttpError(404, 'not_found');
    if (confirmName !== LOCAL_AI_APP_ID) throw new HttpError(400, 'confirm_mismatch');
    if (s.state === 'removing' || s.state === 'installing' || s.state === 'pulling' || this.job) {
      throw new HttpError(
        409,
        'busy',
        undefined,
        'Die lokale KI wird gerade eingerichtet. Danach entfernen.',
      );
    }
    const appRowId = s.appRowId;
    // deleteData: the app folder with ./data/ollama (the models) goes too.
    this.deps.apps.remove(appRowId, LOCAL_AI_APP_ID, true);
    this.patch({ state: 'removing', lastError: null });
    this.audit('ai.local.removed', { serverId: s.serverId });
    this.run(async (live) => {
      for (let i = 0; i < 300; i += 1) {
        live();
        const row = this.deps.apps.row(appRowId);
        if (!row) {
          this.save({ ...EMPTY, routing: this.stored().routing });
          return;
        }
        if (row.status === 'error')
          throw new StepError(row.lastError ?? 'Entfernen fehlgeschlagen.');
        await this.sleep(2000);
      }
      throw new StepError('Entfernen dauert zu lange.');
    });
    return this.status();
  }

  // ---- benchmark --------------------------------------------------------------------

  async benchmark(): Promise<LocalAiBenchmark> {
    const s = this.current();
    if (s.state !== 'ready' || s.model === null || s.serverId === null) {
      throw new HttpError(409, 'conflict', undefined, 'Lokale KI ist nicht bereit.');
    }
    const release = this.acquire();
    if (!release) {
      throw new HttpError(409, 'busy', undefined, 'Die lokale KI beantwortet gerade eine Anfrage.');
    }
    let data: Record<string, unknown>;
    try {
      data = obj(
        await ollamaCall(
          this.deps.fetch,
          this.ipOf(s.serverId),
          'generate',
          {
            model: s.model,
            prompt: BENCH_PROMPT,
            stream: false,
            keep_alive: '10m',
            options: { num_predict: LOCAL_AI_LIMITS.benchmarkTokens, num_ctx: 2048 },
          },
          LOCAL_AI_LIMITS.benchmarkTimeoutMs,
        ),
      );
    } catch (err) {
      throw new HttpError(502, 'ai_error', undefined, errText(err));
    } finally {
      release();
    }
    const evalCount = num(data.eval_count);
    const evalNs = num(data.eval_duration);
    if (evalCount <= 0 || evalNs <= 0) {
      throw new HttpError(502, 'ai_error', undefined, new OllamaError('bad_answer').text);
    }
    const tps = round1(evalCount / (evalNs / 1e9));
    const pCount = num(data.prompt_eval_count);
    const pNs = num(data.prompt_eval_duration);
    const loadNs = num(data.load_duration);
    const verdict =
      tps >= LOCAL_AI_SPEED.ok ? 'ok' : tps >= LOCAL_AI_SPEED.slow ? 'slow' : 'too_slow';
    const tpsText = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 }).format(tps);
    const text =
      verdict === 'ok'
        ? `${tpsText} Tokens/s: gut für Vorschläge und kurze Fragen.`
        : verdict === 'slow'
          ? `${tpsText} Tokens/s: langsam, Antworten dauern eine Weile. Kleineres Modell probieren.`
          : `${tpsText} Tokens/s: zu langsam. Kleineres Modell wählen oder Cloud nutzen.`;
    const bench: LocalAiBenchmark = {
      model: s.model,
      at: new Date(this.deps.now()).toISOString(),
      tokensPerSec: tps,
      promptTokensPerSec: pCount > 0 && pNs > 0 ? round1(pCount / (pNs / 1e9)) : null,
      firstTokenSec: pNs + loadNs > 0 ? round1((pNs + loadNs) / 1e9) : null,
      verdict,
      text,
    };
    this.patch({ benchmark: bench });
    this.audit('ai.local.benchmark', { model: s.model, tokensPerSec: tps });
    return bench;
  }

  private async benchmarkSafe(): Promise<void> {
    try {
      await this.benchmark();
    } catch {
      // Measuring is a bonus after the install; the admin can repeat it.
    }
  }

  // ---- steps ------------------------------------------------------------------------

  private async waitForApp(appRowId: string): Promise<void> {
    // Up to 15 minutes (image pull of about 1 GB on a slow line).
    for (let i = 0; i < 450; i += 1) {
      const row = this.deps.apps.row(appRowId);
      if (!row) throw new StepError('App wurde entfernt.');
      if (row.status === 'running') return;
      if (row.status === 'error')
        throw new StepError(row.lastError ?? 'Installation fehlgeschlagen.');
      await this.sleep(2000);
    }
    throw new StepError('Installation dauert zu lange.');
  }

  private async waitForOllama(serverId: string): Promise<void> {
    let last: unknown = null;
    for (let i = 0; i < 30; i += 1) {
      try {
        await ollamaCall(
          this.deps.fetch,
          this.ipOf(serverId),
          'tags',
          null,
          LOCAL_AI_LIMITS.infoTimeoutMs,
        );
        return;
      } catch (err) {
        last = err;
        if (err instanceof OllamaError && err.kind === 'host_not_allowed') break;
      }
      await this.sleep(2000);
    }
    throw new StepError(errText(last));
  }

  private async pull(serverId: string, model: LocalAiModelId, live: () => void): Promise<void> {
    const def = localAiModel(model);
    if (!def) throw new StepError('Modell nicht erlaubt.');
    live();
    this.patch({ state: 'pulling' });
    const ip = this.ipOf(serverId);
    let res: Record<string, unknown>;
    try {
      res = obj(
        await ollamaCall(
          this.deps.fetch,
          ip,
          'pull',
          { model, stream: false },
          LOCAL_AI_LIMITS.pullTimeoutMs,
        ),
      );
    } catch (err) {
      throw new StepError(`Modell laden: ${errText(err)}`);
    }
    if (res.status !== 'success') throw new StepError('Modell laden fehlgeschlagen.');
    const tags = obj(
      await ollamaCall(this.deps.fetch, ip, 'tags', null, LOCAL_AI_LIMITS.infoTimeoutMs).catch(
        (err: unknown) => {
          throw new StepError(errText(err));
        },
      ),
    );
    const list = Array.isArray(tags.models) ? tags.models.map(obj) : [];
    const entry = list.find((m) => m.name === model || m.model === model);
    if (!entry) throw new StepError('Modell fehlt nach dem Laden.');
    if (num(entry.size) > def.sizeBytes * SIZE_SLACK) {
      throw new StepError('Modell ist größer als erwartet und wird nicht benutzt.');
    }
    const pulled = LOCAL_AI_MODELS.map((m) => m.id as LocalAiModelId).filter((id) =>
      list.some((m) => m.name === id || m.model === id),
    );
    live();
    this.patch({ pulled });
  }

  /**
   * Install job, once the app runs: priority niedrig, so M10 throttles the
   * container under load. Waits a little for the inventory; best effort.
   */
  private async setLowPriority(serverId: string): Promise<void> {
    for (let i = 0; i < 30; i += 1) {
      const row = this.deps.db
        .select({ id: containers.id })
        .from(containers)
        .where(and(eq(containers.serverId, serverId), eq(containers.composeDir, APP_DIR)))
        .get();
      if (row) {
        try {
          if (this.deps.throttle.containerPriority(row.id).priority !== 'niedrig') {
            await this.deps.throttle.setContainerPriority(row.id, {
              priority: 'niedrig',
              allowStop: false,
            });
          }
        } catch {
          // Container gone again or the agent refused: the admin can set it by hand.
        }
        return;
      }
      await this.sleep(2000);
    }
  }

  // ---- helpers ----------------------------------------------------------------------

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise((r) => setTimeout(r, ms));
  }

  /**
   * One background job at a time. `live()` throws once a newer job started, so
   * an old job never overwrites the state of the new one (or its job flag).
   */
  private run(fn: (live: () => void) => Promise<void>, onFail?: (text: string) => void): void {
    this.jobSeq += 1;
    const id = this.jobSeq;
    this.job = true;
    const live = (): void => {
      if (id !== this.jobSeq) throw new Superseded();
    };
    const p = fn(live)
      .catch((err: unknown) => {
        if (err instanceof Superseded || id !== this.jobSeq) return;
        const text = (err instanceof StepError ? err.text : errText(err)).slice(0, 300);
        if (onFail) onFail(text);
        else {
          this.patch({
            state: this.current().state === 'none' ? 'none' : 'error',
            lastError: text,
          });
        }
        writeAudit(this.deps.db, this.deps.now(), {
          actor: 'system',
          action: 'ai.local.failed',
          target: null,
          details: { reason: text.slice(0, 300) },
        });
        this.deps.log.info({ mod: 'ai.local' }, 'local ai step failed');
      })
      .finally(() => {
        if (id === this.jobSeq) this.job = false;
        this.tracked.delete(p);
      });
    this.tracked.add(p);
  }

  private audit(action: string, details: Record<string, unknown>): void {
    writeAudit(this.deps.db, this.deps.now(), { actor: 'admin', action, target: null, details });
  }

  idle(): Promise<void> {
    return Promise.all([...this.tracked]).then(() => undefined);
  }

  stateOf(): LocalAiState {
    return this.current().state;
  }
}

/** A newer job took over; the old one stops without touching the state. */
class Superseded extends Error {}

/** A failed step with a fixed German text. */
class StepError extends Error {
  constructor(readonly text: string) {
    super('step failed');
  }
}

function errText(err: unknown): string {
  if (err instanceof OllamaError) return err.text;
  if (err instanceof StepError) return err.text;
  if (err instanceof HttpError && err.userMessage) return err.userMessage;
  return 'Schritt fehlgeschlagen.';
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** amd64/arm64 for the Docker names, the raw value otherwise (refused by the check). */
function archOf(raw: string | null): string | null {
  if (raw === null) return null;
  return dockerArch(raw) ?? raw;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

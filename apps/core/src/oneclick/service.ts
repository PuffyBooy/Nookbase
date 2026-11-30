import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  installedAppIdSchema,
  ONECLICK_KINDS,
  ONECLICK_MODE,
  ONECLICK_READY_TIMEOUT_MS,
  ONECLICK_TARGET,
  ONECLICK_TEMPLATES,
  oneClickErrorSchema,
  oneClickKindSchema,
  oneClickPhaseSchema,
  type InstalledApp,
  type OneClickError,
  type OneClickInstall,
  type OneClickKind,
  type OneClickPhase,
  type OneClickRecipe,
  type OneClickSecretsResponse,
  type oneClickInstallRequestSchema,
} from '@hz/shared';
import { readBackupState } from '../appstore/app-state.js';
import { generatePassword } from '../appstore/render.js';
import type { AppService } from '../appstore/service.js';
import { writeAudit } from '../db/audit.js';
import { servers, settings } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import type { FeatureContext } from '../features.js';
import type { HaService } from '../homeassistant/service.js';
import { HttpError } from '../http/errors.js';
import type { IntegrationService } from '../integrations/base.js';
import {
  adguardConfigure,
  adguardReady,
  AlreadySetUp,
  appBaseUrl,
  haCreateOwner,
  haFinish,
  haLoginCode,
  haReady,
  NotReady,
  OneClickFailure,
  piholeReady,
  webReady,
} from './connectors.js';

type InstallRequest = z.output<typeof oneClickInstallRequestSchema>;

/** How often a waiting install is probed (and the tick interval). */
export const ONECLICK_TICK_MS = 5_000;
export const ONECLICK_PROBE_MS = 10_000;
/** After the app is set up, the integration may take a moment (AdGuard restarts its web server). */
export const ONECLICK_CONNECT_GRACE_MS = 2 * 60_000;
/** compose.write + pull + up of a large image: then "Installation fehlgeschlagen". */
export const ONECLICK_INSTALL_TIMEOUT_MS = 30 * 60_000;
const ADGUARD_USER = 'admin';
const SECRET_AAD = 'oneclick.secret';
/** The daily app backup switched on for every one-click app (M29 mechanism). */
export const ONECLICK_BACKUP = { enabled: true, hour: 3, keep: 7 } as const;

const DESCRIPTIONS: Record<OneClickKind, string> = {
  homeassistant: 'Konto anlegen, Token holen, Modul verbinden.',
  pihole: 'Admin-Passwort setzen, als DNS-Filter verbinden.',
  adguard: 'Admin einrichten, als DNS-Filter verbinden.',
  uptimekuma: 'Adresse setzt die Zentrale, API-Schlüssel du.',
  ntfy: 'Push-Server, Meldungskanal mit Anleitung.',
};

const secretSchema = z.strictObject({
  name: z.string().max(60).nullable(),
  username: z.string().max(40),
  password: z.string().max(128),
});
type Secret = z.infer<typeof secretSchema>;

const recordSchema = z.strictObject({
  kind: oneClickKindSchema,
  phase: oneClickPhaseSchema,
  error: oneClickErrorSchema.nullable(),
  homeNetwork: z.boolean(),
  replaceExisting: z.boolean(),
  /** AES-256-GCM of `secretSchema` (HA owner, AdGuard admin); Pi-hole keeps it in the app row. */
  secretEnc: z.string().max(4000).nullable(),
  /** First seen running (or since the last retry): the ready timeout counts from here. */
  runningSince: z.number().int().nullable(),
  /** Set up on the app itself (HA owner, AdGuard admin); only the integration is left. */
  setupDone: z.boolean(),
  /** Since when the integration is being connected after the setup. */
  connectingSince: z.number().int().nullable(),
  /** When the current phase began (deadlines per phase). */
  phaseSince: z.number().int().default(0),
  /**
   * The account on the app is about to be / was created (HA owner after the 200,
   * AdGuard before configure): a retry or a restart logs in instead of failing
   * with "already set up".
   */
  setupStarted: z.boolean().default(false),
  /** URL and secret were written to the integration; later ticks only test. */
  written: z.boolean().default(false),
  connectedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
type Record_ = z.output<typeof recordSchema>;

const PREFIX = 'oneclick.';
const manualAlertKey = (id: string): string => `oneclick:manual:${id}`;
const keyOf = (id: string): string => `${PREFIX}${installedAppIdSchema.parse(id)}`;

const ACTIVE: readonly OneClickPhase[] = ['installing', 'starting', 'connecting'];

export interface OneClickDeps {
  /** Probe interval of a waiting install (default 10 s). */
  probeMs?: number;
  /** Ready timeout (default 15 min). */
  readyTimeoutMs?: number;
  /** Connecting after the setup (default 2 min). */
  connectGraceMs?: number;
  /** Installing (default 30 min). */
  installTimeoutMs?: number;
}

/**
 * M34 one-click installs (docs/M34-ALLES-PER-KLICK-PLAN.md). Installs through
 * AppService (same checks and agent actions), switches the app's daily backup
 * on and connects the app to its integration once it answers. Built-in
 * templates only; the connect target is always the app's own address.
 */
export class OneClickService {
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly lastProbe = new Map<string, number>();
  private readonly probeMs: number;
  private readonly readyTimeoutMs: number;
  private readonly connectGraceMs: number;
  private readonly installTimeoutMs: number;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly apps: AppService,
    private readonly ha: HaService | null,
    deps: OneClickDeps = {},
  ) {
    this.probeMs = deps.probeMs ?? ONECLICK_PROBE_MS;
    this.readyTimeoutMs = deps.readyTimeoutMs ?? ONECLICK_READY_TIMEOUT_MS;
    this.connectGraceMs = deps.connectGraceMs ?? ONECLICK_CONNECT_GRACE_MS;
    this.installTimeoutMs = deps.installTimeoutMs ?? ONECLICK_INSTALL_TIMEOUT_MS;
  }

  // ---- storage ---------------------------------------------------------------------------

  private read(id: string): Record_ | null {
    const p = recordSchema.safeParse(readSetting(this.ctx.db, keyOf(id)));
    return p.success ? p.data : null;
  }

  private write(id: string, r: Record_): void {
    const now = this.ctx.now();
    writeSetting(this.ctx.db, keyOf(id), { ...r, updatedAt: now }, now);
  }

  private patch(id: string, p: Partial<Record_>): Record_ | null {
    const cur = this.read(id);
    if (!cur) return null;
    const next = { ...cur, ...p };
    if (p.phase !== undefined && p.phase !== cur.phase) next.phaseSince = this.ctx.now();
    this.write(id, next);
    return next;
  }

  private forget(id: string): void {
    this.ctx.db
      .delete(settings)
      .where(eq(settings.key, keyOf(id)))
      .run();
    this.lastProbe.delete(id);
    this.resolveManualAlert(id);
  }

  private ids(): string[] {
    return this.ctx.db
      .select({ key: settings.key })
      .from(settings)
      .all()
      .map((r) => r.key)
      .filter((k) => k.startsWith(PREFIX))
      .map((k) => k.slice(PREFIX.length))
      .filter((id) => installedAppIdSchema.safeParse(id).success);
  }

  private secretOf(id: string, r: Record_): Secret | null {
    if (r.secretEnc === null) return null;
    try {
      const raw = this.ctx.box.decrypt(r.secretEnc, `${SECRET_AAD}.${id}`);
      const p = secretSchema.safeParse(JSON.parse(raw));
      return p.success ? p.data : null;
    } catch {
      return null;
    }
  }

  // ---- targets ---------------------------------------------------------------------------

  private integration(kind: OneClickKind): IntegrationService<unknown> | null {
    const t = ONECLICK_TARGET[kind];
    if (t === 'dnsfilter') return this.ctx.integrations.dnsfilter;
    if (t === 'uptimekuma') return this.ctx.integrations.uptimekuma;
    return null;
  }

  /** URL the target integration is connected to now (null: nothing). */
  private targetUrl(kind: OneClickKind): string | null {
    if (ONECLICK_TARGET[kind] === 'homeassistant') {
      const s = this.ha?.settings();
      return s && s.url !== null && s.tokenSet ? s.url : null;
    }
    const svc = this.integration(kind);
    return svc ? svc.store.config().url : null;
  }

  // ---- views ---------------------------------------------------------------------------

  recipes(): OneClickRecipe[] {
    return ONECLICK_KINDS.map((kind) => {
      const t = this.apps.template(ONECLICK_TEMPLATES[kind]);
      const builtin = t !== null && t.source === 'builtin';
      const web = builtin ? t.meta.params.find((p) => p.type === 'port' && p.web) : undefined;
      return {
        kind,
        templateId: ONECLICK_TEMPLATES[kind],
        name: builtin ? t.meta.name.slice(0, 40) : ONECLICK_TEMPLATES[kind],
        description: DESCRIPTIONS[kind],
        mode: ONECLICK_MODE[kind],
        target: ONECLICK_TARGET[kind],
        available: builtin && (kind !== 'homeassistant' || this.ha !== null),
        webPort: web && web.type === 'port' ? web.default : null,
        exceptions: builtin && t.meta.exceptions.length > 0,
        targetInUse: this.targetUrl(kind) !== null,
      };
    });
  }

  private view(id: string, r: Record_, app: InstalledApp): OneClickInstall {
    const b = readBackupState(this.ctx.db, id);
    const hasSecrets =
      r.secretEnc !== null ||
      (r.kind === 'pihole' && this.apps.secretValue(id, 'WEB_PASSWORD') !== null);
    return {
      id,
      kind: r.kind,
      appId: app.appId,
      appName: app.name,
      serverId: app.serverId,
      serverName: app.serverName,
      appStatus: app.status,
      phase: r.phase,
      error: r.error,
      url: app.url,
      homeNetwork: r.homeNetwork,
      hasSecrets,
      backup: { ...b.schedule, lastBackupAt: b.lastBackupAt, lastError: b.lastError },
      connectedAt: r.connectedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** Installs whose app still exists (removed apps are forgotten here). */
  list(): OneClickInstall[] {
    const out: OneClickInstall[] = [];
    for (const id of this.ids()) {
      const r = this.read(id);
      if (!r || !this.apps.row(id)) {
        this.forget(id);
        continue;
      }
      out.push(this.view(id, r, this.apps.get(id)));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, 200);
  }

  get(id: string): OneClickInstall {
    const r = this.read(id);
    if (!r || !this.apps.row(id)) throw new HttpError(404, 'not_found');
    return this.view(id, r, this.apps.get(id));
  }

  // ---- install ---------------------------------------------------------------------------

  /** Route: step-up first. Returns the new install (202). */
  install(kind: OneClickKind, body: InstallRequest): OneClickInstall {
    const templateId = ONECLICK_TEMPLATES[kind];
    const t = this.apps.template(templateId);
    // Only the repo's built-in template is ever installed and connected automatically.
    if (!t || t.source !== 'builtin') throw new HttpError(404, 'not_found');
    if (kind === 'homeassistant' && this.ha === null) throw new HttpError(404, 'not_found');
    if (kind === 'homeassistant' && body.owner === undefined) {
      throw new HttpError(400, 'invalid_input', undefined, 'Konto für Home Assistant fehlt');
    }
    if (kind !== 'homeassistant' && body.owner !== undefined) {
      throw new HttpError(400, 'invalid_input', undefined, 'Konto gibt es nur bei Home Assistant');
    }
    if (body.password !== undefined && kind !== 'pihole' && kind !== 'adguard') {
      throw new HttpError(400, 'invalid_input', undefined, 'Passwort gibt es nur beim DNS-Filter');
    }
    const server = this.ctx.db
      .select({ id: servers.id, ip: servers.tailscaleIp })
      .from(servers)
      .where(eq(servers.id, body.serverId))
      .get();
    if (!server) throw new HttpError(404, 'not_found');
    const web = t.meta.params.find((p) => p.type === 'port' && p.web);
    const port = body.webPort ?? (web && web.type === 'port' ? web.default : null);
    const base = appBaseUrl(server.ip, port, this.ctx.config.demo);
    if (base === null) {
      throw new HttpError(409, 'conflict', undefined, 'Server hat keine Tailscale-IP');
    }
    const inUse = this.targetUrl(kind);
    if (inUse !== null && inUse !== base && !body.replaceExisting) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Die Anbindung ist schon mit einer anderen Adresse verbunden',
      );
    }
    for (const id of this.ids()) {
      const r = this.read(id);
      if (
        r &&
        ONECLICK_TARGET[r.kind] === ONECLICK_TARGET[kind] &&
        ACTIVE.includes(r.phase) &&
        this.apps.row(id)
      ) {
        throw new HttpError(
          409,
          'busy',
          undefined,
          'Für diese Anbindung läuft schon eine Einrichtung',
        );
      }
    }
    const appId = body.appId ?? this.apps.suggestAppId(server.id, templateId);
    if (appId === null) {
      throw new HttpError(409, 'exists', undefined, 'Kein freier App-Ordner auf dem Server');
    }

    const params: Record<string, string | number> = {};
    if (web && body.webPort !== undefined) params[web.key] = body.webPort;
    let secret: Secret | null = null;
    const generated = body.password === undefined && body.owner?.password === undefined;
    if (kind === 'pihole') params.WEB_PASSWORD = body.password ?? generatePassword();
    if (kind === 'ntfy') params.BASE_URL = base;
    if (kind === 'adguard') {
      secret = {
        name: null,
        username: ADGUARD_USER,
        password: body.password ?? generatePassword(),
      };
    }
    if (kind === 'homeassistant' && body.owner) {
      secret = {
        name: body.owner.name,
        username: body.owner.username,
        password: body.owner.password ?? generatePassword(),
      };
    }

    const app = this.apps.install({
      templateId,
      serverId: server.id,
      appId,
      name: t.meta.name.slice(0, 60),
      bind: body.bind,
      params,
      acceptExceptions: body.acceptExceptions,
    });
    // M29 daily backup with restore, on by default for every one-click app.
    this.apps.setBackupSchedule(app.id, { ...ONECLICK_BACKUP });
    const now = this.ctx.now();
    this.write(app.id, {
      kind,
      phase: 'installing',
      error: null,
      homeNetwork: body.bind === 'all',
      replaceExisting: body.replaceExisting,
      secretEnc:
        secret === null
          ? null
          : this.ctx.box.encrypt(JSON.stringify(secret), `${SECRET_AAD}.${app.id}`),
      runningSince: null,
      setupDone: false,
      connectingSince: null,
      phaseSince: now,
      setupStarted: false,
      written: false,
      connectedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    this.audit('admin', 'oneclick.installed', app.id, {
      kind,
      appId,
      serverId: server.id,
      bind: body.bind,
      generatedPassword: kind === 'uptimekuma' || kind === 'ntfy' ? false : generated,
      ...(body.replaceExisting ? { replaceExisting: true } : {}),
    });
    return this.get(app.id);
  }

  // ---- connect (route) -----------------------------------------------------------------

  /**
   * Route (step-up). Kuma: connect with the pasted API key (from guided, error
   * or manual). Others: start over from "waiting for the app", only after an
   * error or a manual setup (409 otherwise).
   */
  async connect(id: string, apiKey: string | undefined): Promise<OneClickInstall> {
    const r = this.read(id);
    if (!r || !this.apps.row(id)) throw new HttpError(404, 'not_found');
    if (this.inflight.has(id)) throw new HttpError(409, 'busy');
    if (r.kind === 'uptimekuma') {
      if (apiKey === undefined) {
        throw new HttpError(400, 'invalid_input', undefined, 'API-Schlüssel fehlt');
      }
      if (!['guided', 'error', 'manual'].includes(r.phase)) {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Uptime Kuma wartet nicht auf einen Schlüssel',
        );
      }
      this.audit('admin', 'oneclick.connect', id, { kind: r.kind });
      await this.track(id, async () => {
        try {
          await this.connectKuma(id, apiKey);
        } catch {
          // Fixed text for the admin; nothing from the error is shown or logged.
          this.patch(id, { phase: 'guided', error: 'Verbindung fehlgeschlagen' });
          this.audit('system', 'oneclick.failed', id, {
            kind: r.kind,
            error: 'Verbindung fehlgeschlagen',
          });
        }
      });
      return this.get(id);
    }
    if (apiKey !== undefined) {
      throw new HttpError(
        400,
        'invalid_input',
        undefined,
        'API-Schlüssel gibt es nur bei Uptime Kuma',
      );
    }
    if (r.kind === 'ntfy') {
      throw new HttpError(409, 'conflict', undefined, 'ntfy verbindest du von Hand');
    }
    if (r.phase !== 'error' && r.phase !== 'manual') {
      throw new HttpError(409, 'conflict', undefined, 'Nur nach einem Fehler erneut verbinden');
    }
    this.audit('admin', 'oneclick.connect', id, { kind: r.kind });
    const app = this.apps.row(id);
    const running = app?.status === 'running';
    this.patch(id, {
      phase: running ? 'starting' : 'installing',
      error: null,
      runningSince: running ? this.ctx.now() : null,
      connectingSince: null,
      written: false,
    });
    this.resolveManualAlert(id);
    this.lastProbe.delete(id);
    this.tick();
    return this.get(id);
  }

  /** Route (step-up, audited): the generated or entered password. */
  secrets(id: string): OneClickSecretsResponse {
    const r = this.read(id);
    if (!r || !this.apps.row(id)) throw new HttpError(404, 'not_found');
    let out: OneClickSecretsResponse = { username: null, password: null };
    const s = this.secretOf(id, r);
    if (s) out = { username: s.username, password: s.password };
    else if (r.kind === 'pihole') {
      out = { username: null, password: this.apps.secretValue(id, 'WEB_PASSWORD') };
    }
    this.audit('admin', 'oneclick.secrets_viewed', id, { kind: r.kind });
    return out;
  }

  // ---- tick ------------------------------------------------------------------------------

  /** Deadline of a waiting phase, or null (no deadline). */
  private deadline(r: Record_): number | null {
    if (r.phase === 'installing') return r.phaseSince + this.installTimeoutMs;
    if (r.phase === 'starting') return (r.runningSince ?? r.phaseSince) + this.readyTimeoutMs;
    if (r.phase === 'connecting') {
      return (r.connectingSince ?? r.phaseSince) + this.connectGraceMs;
    }
    return null;
  }

  private timeoutError(r: Record_): OneClickError {
    if (r.phase === 'installing') return 'Installation fehlgeschlagen';
    if (r.phase === 'starting') return 'App antwortet nicht';
    return 'Verbindung fehlgeschlagen';
  }

  /** Moves every waiting install one step (never throws, work runs in the background). */
  tick(): void {
    const now = this.ctx.now();
    for (const id of this.ids()) {
      if (this.inflight.has(id)) continue;
      const r = this.read(id);
      if (!r) continue;
      const app = this.apps.row(id);
      if (!app) {
        this.forget(id);
        continue;
      }
      if (!ACTIVE.includes(r.phase)) continue;
      // Every waiting phase ends: no endless retries.
      const until = this.deadline(r);
      if (until !== null && now > until) {
        this.fail(id, r, this.timeoutError(r));
        continue;
      }
      if (r.phase === 'installing') {
        if (app.status === 'running') {
          this.patch(id, { phase: 'starting', runningSince: now });
        } else if (app.status === 'error') {
          this.fail(id, r, 'Installation fehlgeschlagen');
        }
        continue;
      }
      const last = this.lastProbe.get(id);
      if (last !== undefined && now - last < this.probeMs) continue;
      this.lastProbe.set(id, now);
      void this.track(id, () => this.step(id));
    }
  }

  /** Runs one step with the per-install lock; the lock is always released. */
  private track(id: string, fn: () => Promise<void>): Promise<void> {
    const p = fn()
      .catch((err: unknown) => {
        this.ctx.log.error(
          { id, err: err instanceof Error ? err.name : 'error' },
          'oneclick step failed',
        );
      })
      .finally(() => this.inflight.delete(id));
    this.inflight.set(id, p);
    return p;
  }

  /** The app's base URL, or null (no Tailscale IP, no web port). */
  private baseOf(id: string): string | null {
    const app = this.apps.row(id);
    if (!app) return null;
    const server = this.ctx.db
      .select({ ip: servers.tailscaleIp })
      .from(servers)
      .where(eq(servers.id, app.serverId))
      .get();
    return appBaseUrl(server?.ip ?? null, webPortOf(app.portsJson), this.ctx.config.demo);
  }

  private async step(id: string): Promise<void> {
    const r = this.read(id);
    if (!r) return;
    try {
      await this.stepInner(id, r);
    } catch (err) {
      if (err instanceof NotReady) return; // the phase deadline ends the wait
      if (err instanceof AlreadySetUp) {
        this.toManual(id, r);
        return;
      }
      if (err instanceof OneClickFailure) {
        this.fail(id, r, err.text);
        return;
      }
      // Anything else (an integration refusing the change …): fixed text, no retry loop.
      this.ctx.log.error(
        { id, err: err instanceof Error ? err.name : 'error' },
        'oneclick step failed',
      );
      this.fail(id, r, 'Verbindung fehlgeschlagen');
    }
  }

  private async stepInner(id: string, r: Record_): Promise<void> {
    const app = this.apps.row(id);
    if (!app) return;
    // Stopped or failing again: wait for the app; the phase deadline ends the wait.
    if (app.status !== 'running') return;
    const base = this.baseOf(id);
    if (base === null) {
      this.fail(id, r, 'Server hat keine Tailscale-IP');
      return;
    }
    // Someone connected the integration elsewhere meanwhile: do not overwrite it.
    const inUse = this.targetUrl(r.kind);
    if (inUse !== null && inUse !== base && !r.replaceExisting && r.kind !== 'ntfy') {
      this.toManual(id, r);
      return;
    }
    const http = this.ctx.integrations.http;
    switch (r.kind) {
      case 'homeassistant':
        await this.stepHa(id, r, base);
        return;
      case 'pihole':
        if (!r.written) await piholeReady(http, base);
        await this.connectDns(
          id,
          r,
          base,
          'pihole',
          null,
          this.apps.secretValue(id, 'WEB_PASSWORD'),
        );
        return;
      case 'adguard':
        await this.stepAdguard(id, r, base);
        return;
      case 'uptimekuma':
      case 'ntfy':
        await webReady(http, base);
        this.patch(id, { phase: 'guided', error: null });
        return;
    }
  }

  private async stepHa(id: string, r: Record_, base: string): Promise<void> {
    const ha = this.ha;
    const s = this.secretOf(id, r);
    if (!ha || !s || s.name === null) {
      this.fail(id, r, 'Konto konnte nicht angelegt werden');
      return;
    }
    const now = this.ctx.now();
    // Token written: only wait for the module to report "connected".
    if (r.written) {
      this.checkHa(id, r, base, now);
      return;
    }
    const http = this.ctx.integrations.http;
    const demo = this.ctx.config.demo;
    let code: string;
    if (!r.setupStarted) {
      await haReady(http, base);
      this.patch(id, { phase: 'connecting', connectingSince: now });
      code = await haCreateOwner(http, base, {
        name: s.name,
        username: s.username,
        password: s.password,
      });
      // The owner exists from here on: a retry or a restart logs in with it.
      this.patch(id, { setupStarted: true });
    } else {
      if (r.phase !== 'connecting') this.patch(id, { phase: 'connecting', connectingSince: now });
      code = await haLoginCode(http, base, { username: s.username, password: s.password });
    }
    const token = await haFinish(http, base, code, demo);
    // Module first (connects nothing yet), then URL and token: one reconnect.
    this.ctx.modules.set({ homeassistant: true });
    await ha.updateSettings({ url: base, token });
    const cur = this.patch(id, { setupDone: true, written: true });
    if (cur) this.checkHa(id, cur, base, this.ctx.now());
  }

  /** Connected only when the HA module says so; otherwise wait (phase deadline). */
  private checkHa(id: string, r: Record_, base: string, now: number): void {
    const st = this.ha?.settings();
    if (st && st.url === base && st.status === 'connected') {
      this.connected(id, 'homeassistant');
      return;
    }
    if (st?.error === 'Token ungültig' && now - (r.connectingSince ?? now) > this.probeMs) {
      this.fail(id, r, 'Anmeldung abgelehnt');
    }
  }

  private async stepAdguard(id: string, r: Record_, base: string): Promise<void> {
    const s = this.secretOf(id, r);
    if (!s) {
      this.fail(id, r, 'Konto konnte nicht angelegt werden');
      return;
    }
    const http = this.ctx.integrations.http;
    if (!r.setupDone) {
      try {
        await adguardReady(http, base);
      } catch (err) {
        // Our own configure went through before a restart: just connect.
        if (!(err instanceof AlreadySetUp) || !r.setupStarted) throw err;
        this.patch(id, { setupDone: true, phase: 'connecting', connectingSince: this.ctx.now() });
        return;
      }
      // The credentials are stored since the install; mark the attempt before it runs.
      this.patch(id, { setupStarted: true, phase: 'connecting', connectingSince: this.ctx.now() });
      await adguardConfigure(http, base, s.username, s.password);
      this.patch(id, { setupDone: true });
      // AdGuard restarts its web server: connect on a following tick.
      return;
    }
    const cur = this.read(id) ?? r;
    await this.connectDns(id, cur, base, 'adguard', s.username, s.password);
  }

  private async connectDns(
    id: string,
    r: Record_,
    base: string,
    variant: 'pihole' | 'adguard',
    username: string | null,
    password: string | null,
  ): Promise<void> {
    if (password === null) {
      this.fail(id, r, 'Anmeldung abgelehnt');
      return;
    }
    const svc = this.ctx.integrations.dnsfilter;
    if (!r.written) {
      if (r.phase !== 'connecting') {
        this.patch(id, { phase: 'connecting', connectingSince: this.ctx.now() });
      }
      this.ctx.modules.set({ dnsfilter: true });
      await svc.updateSettings({ url: base, variant, username, secret: password });
      this.patch(id, { written: true });
    }
    // Written once; during the grace time only test again.
    if (svc.settings().status !== 'ok') await svc.test();
    const st = svc.settings();
    if (st.status === 'ok') {
      this.connected(id, 'dnsfilter');
      return;
    }
    if (st.error === 'Zugangsdaten ungültig') this.fail(id, r, 'Anmeldung abgelehnt');
    // Otherwise the next tick tests again until the phase deadline.
  }

  private async connectKuma(id: string, apiKey: string): Promise<void> {
    const r = this.read(id);
    if (!r) return;
    const base = this.baseOf(id);
    if (base === null) {
      this.patch(id, { phase: 'guided', error: 'Server hat keine Tailscale-IP' });
      return;
    }
    const inUse = this.targetUrl('uptimekuma');
    if (inUse !== null && inUse !== base && !r.replaceExisting) {
      this.toManual(id, r);
      return;
    }
    const svc = this.ctx.integrations.uptimekuma;
    this.ctx.modules.set({ uptimekuma: true });
    await svc.updateSettings({ url: base, secret: apiKey });
    if (svc.settings().status !== 'ok') await svc.test();
    const st = svc.settings();
    if (st.status === 'ok') {
      this.connected(id, 'uptimekuma');
      return;
    }
    const error: OneClickError =
      st.error === 'Zugangsdaten ungültig' ? 'Anmeldung abgelehnt' : 'Verbindung fehlgeschlagen';
    this.patch(id, { phase: 'guided', error });
    this.audit('system', 'oneclick.failed', id, { kind: r.kind, error });
  }

  private connected(id: string, target: string): void {
    const r = this.patch(id, { phase: 'connected', error: null, connectedAt: this.ctx.now() });
    this.lastProbe.delete(id);
    this.resolveManualAlert(id);
    if (r) this.audit('system', 'oneclick.connected', id, { kind: r.kind, target });
  }

  /**
   * The app was set up before the Zentrale got to it. Right after a fresh
   * install that may be someone else in the tailnet: warn alert, the tile says
   * to remove the app with its data and install again.
   */
  private toManual(id: string, r: Record_): void {
    this.patch(id, { phase: 'manual', error: null });
    this.audit('system', 'oneclick.manual', id, { kind: r.kind });
    const app = this.apps.row(id);
    this.ctx.alerts.raise(
      manualAlertKey(id),
      'warn',
      `${app?.name ?? 'App'} war schon eingerichtet`,
      'Die Zentrale hat nichts überschrieben. Wenn du das nicht selbst warst: App mit Daten entfernen und neu installieren.',
      app?.serverId ?? null,
      'system',
    );
  }

  private resolveManualAlert(id: string): void {
    const a = this.ctx.alerts.active(manualAlertKey(id));
    if (a) this.ctx.alerts.resolveById(a.id);
  }

  private fail(id: string, r: Record_, error: OneClickError): void {
    this.patch(id, { phase: 'error', error });
    this.lastProbe.delete(id);
    this.audit('system', 'oneclick.failed', id, { kind: r.kind, error });
    this.ctx.log.info({ id, kind: r.kind }, 'oneclick failed');
  }

  private audit(
    actor: 'admin' | 'system',
    action: string,
    target: string,
    details: Record<string, unknown>,
  ): void {
    writeAudit(this.ctx.db, this.ctx.now(), { actor, action, target, details });
  }

  idle(): Promise<void> {
    return Promise.all([...this.inflight.values()]).then(() => undefined);
  }
}

/** The web port stored with an installed app (portsJson of the apps row), or null. */
function webPortOf(portsJson: string): number | null {
  try {
    const ports = JSON.parse(portsJson) as { port?: unknown; web?: unknown }[];
    const web = ports.find((p) => p.web === true && typeof p.port === 'number');
    return typeof web?.port === 'number' ? web.port : null;
  } catch {
    return null;
  }
}

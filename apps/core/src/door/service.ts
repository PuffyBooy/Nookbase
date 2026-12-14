import { desc, inArray } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  DOOR_ARRIVAL_COOLDOWN_MS,
  DOOR_CAMERA_PER_MIN,
  DOOR_EVENTS_MAX,
  DOOR_IMAGE_MAX_BYTES,
  DOOR_OPEN_INTERVAL_MS,
  DOOR_RING_COOLDOWN_MS,
  DOOR_RING_WINDOW_MS,
  DOOR_SETTINGS_DEFAULTS,
  doorAndroidSchema,
  doorAnnounceEntitySchema,
  doorArrivalEntitySchema,
  doorCameraEntitySchema,
  doorImageIdSchema,
  doorOpenerBotSchema,
  doorOpenerEntitySchema,
  doorRingEntitySchema,
  doorSettingsNeedStepUp,
  doorSourceSchema,
  type DoorEvent,
  type DoorSettings,
  type DoorState,
  type NotifySettings,
  type PushPayload,
  type WallDoorState,
} from '@hz/shared';
import { FailureLimiter } from '../auth/rate-limit.js';
import { inQuietHours } from '../calendar.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { auditLog } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { clockTime } from '../format.js';
import { HaCameraError, type HaService } from '../homeassistant/service.js';
import { HttpError } from '../http/errors.js';
import type { FilterLevel } from '../push/notifier.js';
import { WindowLimiter } from '../share/limits.js';
import { DoorAndroidService } from './android.js';
import { DoorImages, type DoorImageType } from './images.js';

export const DOOR_SETTINGS_KEY = 'door.settings';
/** A ring snapshot may take this long (the push goes out within 2 s). */
export const DOOR_SNAPSHOT_TIMEOUT_MS = 1_500;
/** Live camera image timeout. */
export const DOOR_CAMERA_TIMEOUT_MS = 5_000;
/** Wall open attempts (right or wrong code) per device and 5 minutes. */
export const DOOR_WALL_ATTEMPTS = 5;
export const DOOR_WALL_WINDOW_MS = 5 * 60_000;
/** Wrong codes of all wall devices together before every wall open is blocked (15 min). */
export const DOOR_WALL_GLOBAL_FAILURES = 10;
export const DOOR_WALL_GLOBAL_WINDOW_MS = 15 * 60_000;
export const DOOR_RING_TITLE = 'Es klingelt an der Haustür';
export const DOOR_ARRIVAL_TITLE = 'Tür öffnen?';

const ACTIONS = ['door.ring', 'door.open', 'door.open_failed', 'door.arrival'] as const;
type DoorAction = (typeof ACTIONS)[number];

const storedSchema = z.object({
  ringEntity: doorRingEntitySchema.nullable().catch(null),
  openerEntity: doorOpenerEntitySchema.nullable().catch(null),
  openerBot: doorOpenerBotSchema.nullable().catch(null),
  openerAndroid: doorAndroidSchema.nullable().catch(null),
  cameraEntity: doorCameraEntitySchema.nullable().catch(null),
  announceEntity: doorAnnounceEntitySchema.nullable().catch(null),
  arrivalEntity: doorArrivalEntitySchema.nullable().catch(null),
  retentionDays: z.number().int().min(1).max(30).catch(DOOR_SETTINGS_DEFAULTS.retentionDays),
  ringIgnoresQuietHours: z.boolean().catch(true),
  discord: z.boolean().catch(false),
  wallOpenDevices: z
    .array(z.string().regex(/^[A-Za-z0-9_-]{8,64}$/))
    .max(20)
    .catch([]),
});

const detailsSchema = z.object({
  source: doorSourceSchema.nullable().optional().catch(null),
  device: z.string().max(60).nullable().optional().catch(null),
  reason: z.string().max(120).nullable().optional().catch(null),
  imageId: doorImageIdSchema.nullable().optional().catch(null),
});

export interface DoorDeps {
  db: Db;
  now: Clock;
  log: FastifyBaseLogger;
  dataDir: string;
  ha: Pick<
    HaService,
    | 'ready'
    | 'entityState'
    | 'entityInfo'
    | 'onEntityState'
    | 'onChange'
    | 'pressOpener'
    | 'cameraImage'
    | 'setHelper'
  >;
  /** Phone push with urgency high (PushService.sendUrgent). */
  push: { sendUrgent(payload: PushPayload): Promise<number> };
  /** Alert channels (NotifyService.deliver): only Discord, only text. */
  channels: {
    deliver(
      payload: PushPayload,
      level: FilterLevel,
      only?: ReadonlySet<'discord'>,
    ): Promise<number>;
  };
  notifySettings: () => NotifySettings;
  /** Wall device names (WallService.get). */
  wallDevice: (id: string) => { id: string; name: string } | null;
  /** Fresh TOTP code of the admin, with replay protection (AuthService.consumeAdminTotp). */
  consumeTotp: (code: string) => boolean;
  /**
   * Subscribes to "Neuer Link" of a wall device (WallService.onRelink). A relinked
   * device loses its door permission: the admin has to allow it again (step-up).
   */
  onWallRelink?: (fn: (deviceId: string) => void) => () => void;
}

/** The SwitchBot lock of the guest door link (SwitchbotService.guestLock). */
export type GuestLockSource = () => {
  /** `source:id` of the lock. */
  key: string;
  label: string;
  unlock(guest: { id: string; name: string }): Promise<void>;
} | null;

/** The SwitchBot Bot that presses the door key (SwitchbotService.doorBot / isCloudBot). */
export interface DoorBotSource {
  get(id: string): {
    label: string;
    available: boolean;
    press(actor: string): Promise<void>;
  } | null;
  known(id: string): boolean;
}

function parseJson(text: string | null): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

/** Unavailable or unknown: no transition counts from or to these. */
function unusable(state: string | null): boolean {
  return state === null || state === 'unavailable' || state === 'unknown' || state === '';
}

/**
 * M31 Tür und Gegensprechanlage (api/door.ts). Watches the ring and arrival
 * entities over the existing HA connection, stores ring snapshots, sends the ring
 * push (with image), the Echo announcement and the Discord note, and opens the
 * door through the HA door opener path only after the caller checked step-up
 * (phone) or permission, ring window and TOTP code (wall). Nothing opens by itself.
 */
export class DoorService {
  private enabled = false;
  private cache: DoorSettings | null = null;
  private readonly images: DoorImages;
  private readonly lastSeen = new Map<string, string | null>();
  private ring: { at: number; imageId: string | null } | null = null;
  private lastRingAt: number | null = null;
  private lastArrivalAt: number | null = null;
  private lastOpenAt: number | null = null;
  /** No open before this time (DOOR_OPEN_INTERVAL_MS after the last attempt that reached HA). */
  private openBlockedUntil = 0;
  private readonly wallAttempts: WindowLimiter;
  private readonly wallFailures: FailureLimiter;
  /** Wrong codes of all wall devices together (someone tries several tablets). */
  private readonly wallFailuresAll: FailureLimiter;
  private readonly cameraLimiter: WindowLimiter;
  private readonly background = new Set<Promise<unknown>>();
  private readonly unsubscribe: (() => void)[] = [];
  private haWasReady = false;
  private guestLock: GuestLockSource | null = null;
  private bot: DoorBotSource | null = null;
  /** The intercom app in a virtual Android (opener `openerAndroid`). */
  readonly android: DoorAndroidService;
  /** Last known: ADB answered and the app is installed (null: not checked yet). */
  private androidOk: boolean | null = null;
  private androidTicks = 0;

  constructor(private readonly deps: DoorDeps) {
    this.images = new DoorImages(deps.dataDir);
    this.android = new DoorAndroidService({
      log: deps.log,
      settings: () => this.settings().openerAndroid,
    });
    this.wallAttempts = new WindowLimiter(DOOR_WALL_ATTEMPTS, DOOR_WALL_WINDOW_MS, deps.now);
    // Three wrong codes in 5 minutes block that device for 15 minutes (then doubling).
    this.wallFailures = new FailureLimiter(
      {
        max: 3,
        windowMs: DOOR_WALL_WINDOW_MS,
        baseBlockMs: 15 * 60_000,
        maxBlockMs: 24 * 60 * 60_000,
        forgetMs: 24 * 60 * 60_000,
      },
      deps.now,
    );
    this.wallFailuresAll = new FailureLimiter(
      {
        max: DOOR_WALL_GLOBAL_FAILURES,
        windowMs: DOOR_WALL_GLOBAL_WINDOW_MS,
        baseBlockMs: DOOR_WALL_GLOBAL_WINDOW_MS,
        maxBlockMs: 24 * 60 * 60_000,
        forgetMs: 24 * 60 * 60_000,
      },
      deps.now,
    );
    this.cameraLimiter = new WindowLimiter(DOOR_CAMERA_PER_MIN, 60_000, deps.now);
    if (deps.onWallRelink) {
      this.unsubscribe.push(deps.onWallRelink((id) => this.revokeWall(id, 'relink')));
    }
    this.unsubscribe.push(
      deps.ha.onEntityState((id, state) => this.onEntity(id, state)),
      deps.ha.onChange(() => {
        const r = deps.ha.ready;
        if (r && !this.haWasReady) this.seed();
        this.haWasReady = r;
      }),
    );
    this.haWasReady = deps.ha.ready;
  }

  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    this.ring = null;
    this.android.reset();
    if (on) this.seed();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  // ---- settings ------------------------------------------------------------------------

  settings(): DoorSettings {
    if (this.cache) return this.cache;
    const p = storedSchema.safeParse(readSetting(this.deps.db, DOOR_SETTINGS_KEY) ?? {});
    this.cache = p.success ? p.data : { ...DOOR_SETTINGS_DEFAULTS };
    return this.cache;
  }

  needsStepUp(next: DoorSettings): boolean {
    return doorSettingsNeedStepUp(this.settings(), next);
  }

  /**
   * SwitchBot: the Bot that may be the door opener. Set by app.ts after the SwitchBot
   * module is set up; that module checks its own switch.
   */
  setOpenerBot(source: DoorBotSource | null): void {
    this.bot = source;
  }

  /** An opener is set: an HA entity, a SwitchBot Bot or the app in a virtual Android. */
  private hasOpener(s: DoorSettings = this.settings()): boolean {
    return s.openerEntity !== null || s.openerBot !== null || s.openerAndroid !== null;
  }

  /** Full replace. Unknown wall devices and unknown Bots are refused (400). */
  setSettings(next: DoorSettings): DoorSettings {
    const openers = [next.openerEntity, next.openerBot, next.openerAndroid].filter(
      (o) => o !== null,
    );
    if (openers.length > 1) {
      throw new HttpError(
        400,
        'invalid_input',
        undefined,
        'Nur ein Türöffner: Home Assistant, SwitchBot oder Android-App',
      );
    }
    if (
      next.openerBot !== null &&
      next.openerBot !== this.settings().openerBot &&
      !(this.bot?.known(next.openerBot) ?? false)
    ) {
      throw new HttpError(400, 'invalid_input', undefined, 'Unbekannter SwitchBot Bot');
    }
    for (const id of next.wallOpenDevices) {
      if (this.deps.wallDevice(id) === null) {
        throw new HttpError(400, 'invalid_input', undefined, 'Unbekanntes Wandgerät');
      }
    }
    const clean: DoorSettings = { ...next, wallOpenDevices: [...new Set(next.wallOpenDevices)] };
    writeSetting(this.deps.db, DOOR_SETTINGS_KEY, clean, this.deps.now());
    this.cache = null;
    this.android.reset();
    this.androidOk = null;
    this.androidTicks = 0;
    this.seed();
    return this.settings();
  }

  /**
   * Virtual Android, every few seconds (scheduler): a new notification of the app is a
   * ring; every 6th run (and the first) checks that ADB answers and the app is installed.
   */
  async androidTick(): Promise<void> {
    if (!this.enabled) return;
    const a = this.settings().openerAndroid;
    if (a === null) return;
    if (this.androidOk === null || this.androidTicks % 6 === 0) {
      this.androidOk = await this.android.available();
    }
    this.androidTicks++;
    if (await this.android.pollRing()) this.onRing('android');
  }

  /**
   * After an install: when the configured app package is not installed but a new one
   * just was, the new one becomes the app package (the admin uploaded the app to use).
   */
  async androidAdopt(pkg: string | null): Promise<boolean> {
    const s = this.settings();
    if (s.openerAndroid === null || s.openerAndroid.appPackage === pkg) return false;
    if (await this.android.installed()) return false;
    if (pkg === null) {
      // An update of an app that was already there: take it when it is the only one.
      const user = await this.android.userPackages();
      if (user.length !== 1 || user[0] === undefined) return false;
      pkg = user[0];
    }
    writeSetting(
      this.deps.db,
      DOOR_SETTINGS_KEY,
      { ...s, openerAndroid: { ...s.openerAndroid, appPackage: pkg } },
      this.deps.now(),
    );
    this.cache = null;
    this.android.reset();
    this.androidOk = null;
    return true;
  }

  /**
   * Starts the app. When the configured package is not installed and exactly one app
   * is, that one becomes the app package first (the usual first-setup mistake).
   */
  async androidLaunch(): Promise<boolean> {
    const adopted = await this.androidAdopt(null).catch(() => false);
    await this.android.launch();
    return adopted;
  }

  /** ADB status for the settings, also refreshes the door state. */
  async androidStatus(): Promise<ReturnType<DoorAndroidService['status']>> {
    const st = await this.android.status();
    if (st.configured) this.androidOk = st.connected && st.appInstalled;
    return st;
  }

  /** Remembers the current state of the watched entities (no ring on the first event). */
  private seed(): void {
    this.lastSeen.clear();
    const s = this.settings();
    for (const id of [s.ringEntity, s.arrivalEntity]) {
      if (id !== null) this.lastSeen.set(id, this.deps.ha.entityState(id));
    }
  }

  // ---- HA events -----------------------------------------------------------------------

  private onEntity(entityId: string, state: string | null): void {
    if (!this.enabled) return;
    const s = this.settings();
    if (entityId !== s.ringEntity && entityId !== s.arrivalEntity) return;
    const prev = this.lastSeen.has(entityId) ? (this.lastSeen.get(entityId) ?? null) : null;
    this.lastSeen.set(entityId, state);
    if (entityId === s.ringEntity && this.isRing(entityId, prev, state)) this.onRing();
    if (entityId === s.arrivalEntity && this.isArrival(prev, state)) this.onArrival();
  }

  private isRing(entityId: string, prev: string | null, next: string | null): boolean {
    if (unusable(next) || next === prev) return false;
    if (entityId.startsWith('binary_sensor.')) return prev === 'off' && next === 'on';
    // event.*: the state is the time of the last event. A restored old time (HA
    // restart, entity back from unavailable) is no ring.
    const ms = Date.parse(next ?? '');
    return Number.isFinite(ms) && Math.abs(this.deps.now() - ms) <= DOOR_RING_WINDOW_MS;
  }

  private isArrival(prev: string | null, next: string | null): boolean {
    return !unusable(prev) && prev !== 'home' && next === 'home';
  }

  private track(p: Promise<unknown>): void {
    this.background.add(p);
    void p.finally(() => this.background.delete(p));
  }

  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  shutdown(): void {
    for (const off of this.unsubscribe.splice(0)) off();
  }

  private quiet(at: number): boolean {
    const n = this.deps.notifySettings();
    return inQuietHours(at, n.quietStart, n.quietEnd);
  }

  private onRing(from: 'ha' | 'android' = 'ha'): void {
    const at = this.deps.now();
    if (this.lastRingAt !== null && at - this.lastRingAt < DOOR_RING_COOLDOWN_MS) return;
    this.lastRingAt = at;
    const ring = { at, imageId: null as string | null };
    this.ring = ring;
    this.track(this.handleRing(ring, from));
  }

  private async handleRing(
    ring: { at: number; imageId: string | null },
    from: 'ha' | 'android',
  ): Promise<void> {
    const s = this.settings();
    if (s.cameraEntity !== null) {
      try {
        const img = await this.deps.ha.cameraImage(s.cameraEntity, {
          timeoutMs: DOOR_SNAPSHOT_TIMEOUT_MS,
          maxBytes: DOOR_IMAGE_MAX_BYTES,
        });
        ring.imageId = await this.images.write(ring.at, img.data);
      } catch (err) {
        const kind = err instanceof HaCameraError ? err.kind : 'store';
        this.deps.log.info({ kind }, 'door snapshot failed');
      }
    }
    const time = clockTime(ring.at);
    const loud = s.ringIgnoresQuietHours || !this.quiet(ring.at);
    let pushed = 0;
    if (loud) {
      const payload: PushPayload = {
        title: DOOR_RING_TITLE,
        body: `${time} · Tippen, um die Tür zu öffnen`,
        level: 'warn',
        url: '/door',
        tag: 'door:ring',
        ...(ring.imageId !== null ? { image: `/api/door/images/${ring.imageId}` } : {}),
      };
      const tasks: Promise<unknown>[] = [
        this.deps.push.sendUrgent(payload).then((n) => (pushed = n)),
      ];
      if (s.announceEntity !== null) {
        tasks.push(
          this.deps.ha
            .setHelper(s.announceEntity, `${DOOR_RING_TITLE} (${time})`)
            .catch(() => this.deps.log.info('door announcement failed')),
        );
      }
      if (s.discord) {
        // Text only, never the image (it would leave the tailnet).
        tasks.push(
          this.deps.channels.deliver(
            { title: DOOR_RING_TITLE, body: time, level: 'warn', url: '/door', tag: 'door:ring' },
            'warn',
            new Set(['discord'] as const),
          ),
        );
      }
      await Promise.allSettled(tasks);
    }
    this.audit('door.ring', from, {
      imageId: ring.imageId,
      pushed,
      ...(loud ? {} : { quiet: true }),
    });
  }

  private onArrival(): void {
    const at = this.deps.now();
    if (this.lastArrivalAt !== null && at - this.lastArrivalAt < DOOR_ARRIVAL_COOLDOWN_MS) return;
    this.lastArrivalAt = at;
    // Only a question: the button leads to /door, where opening needs step-up as always.
    this.track(
      this.deps.push
        .sendUrgent({
          title: DOOR_ARRIVAL_TITLE,
          body: 'Du bist zu Hause angekommen. Öffnen nur in der Zentrale, mit Code.',
          level: 'info',
          url: '/door?open=1',
          tag: 'door:arrival',
        })
        .then((pushed) => this.audit('door.arrival', 'ha', { pushed })),
    );
  }

  // ---- state ---------------------------------------------------------------------------

  private activeRing(): { at: number; imageId: string | null } | null {
    const r = this.ring;
    if (!r || this.deps.now() - r.at > DOOR_RING_WINDOW_MS) return null;
    return r;
  }

  state(): DoorState {
    const s = this.settings();
    const ready = this.deps.ha.ready;
    const r = this.activeRing();
    const info = s.openerEntity !== null ? this.deps.ha.entityInfo(s.openerEntity) : null;
    const bot = s.openerBot !== null ? (this.bot?.get(s.openerBot) ?? null) : null;
    const iso = (ms: number | null): string | null =>
      ms === null ? null : new Date(ms).toISOString();
    return {
      // A SwitchBot or Android opener works without Home Assistant.
      status:
        !ready && s.openerBot === null && s.openerAndroid === null
          ? 'ha_off'
          : !this.hasOpener(s) && s.ringEntity === null
            ? 'not_configured'
            : 'ready',
      ring: r
        ? {
            at: new Date(r.at).toISOString(),
            imageId: r.imageId,
            until: new Date(r.at + DOOR_RING_WINDOW_MS).toISOString(),
          }
        : null,
      lastRingAt: iso(this.lastRingAt ?? this.lastEventAt('door.ring')),
      lastOpenAt: iso(this.lastOpenAt ?? this.lastEventAt('door.open')),
      opener:
        s.openerEntity !== null
          ? {
              kind: 'ha',
              entityId: s.openerEntity,
              label: info?.label ?? s.openerEntity,
              available: info?.available ?? false,
            }
          : s.openerBot !== null
            ? {
                kind: 'switchbot',
                entityId: s.openerBot,
                label: (bot?.label ?? s.openerBot).slice(0, 200),
                available: bot?.available ?? false,
              }
            : s.openerAndroid !== null
              ? {
                  kind: 'android',
                  entityId: s.openerAndroid.appPackage,
                  label: 'Android',
                  available: this.androidOk ?? false,
                }
              : null,
      camera: s.cameraEntity !== null,
    };
  }

  private lastEventAt(action: DoorAction): number | null {
    const row = this.deps.db
      .select({ ts: auditLog.ts })
      .from(auditLog)
      .where(inArray(auditLog.action, [action]))
      .orderBy(desc(auditLog.ts), desc(auditLog.id))
      .limit(1)
      .get();
    return row?.ts ?? null;
  }

  events(): DoorEvent[] {
    const rows = this.deps.db
      .select()
      .from(auditLog)
      .where(inArray(auditLog.action, [...ACTIONS]))
      .orderBy(desc(auditLog.ts), desc(auditLog.id))
      .limit(DOOR_EVENTS_MAX)
      .all();
    return rows.map((r) => {
      const d = detailsSchema.safeParse(parseJson(r.detailsJson));
      const det = d.success ? d.data : {};
      return {
        id: r.id,
        at: new Date(r.ts).toISOString(),
        kind: r.action.slice('door.'.length) as DoorEvent['kind'],
        source: det.source ?? null,
        device: det.device ?? null,
        reason: det.reason ?? null,
        imageId: det.imageId ?? null,
      };
    });
  }

  private audit(action: DoorAction, actor: string, details: Record<string, unknown>): void {
    writeAudit(this.deps.db, this.deps.now(), { actor, action, target: 'door', details });
  }

  // ---- open ----------------------------------------------------------------------------

  /**
   * Opens the door through the HA opener or the SwitchBot Bot. The caller has checked step-up (phone) or
   * permission, window and code (wall). One open per DOOR_OPEN_INTERVAL_MS, plus the
   * door opener limit of the HA module (3 per minute).
   */
  async open(
    source: 'phone' | 'wall' | 'guest',
    device: { id: string; name: string } | null,
    extra: { imageId?: string | null } = {},
  ): Promise<number> {
    const s = this.settings();
    const actor =
      source === 'guest' && device ? `guest:${device.id}` : device ? `wall:${device.id}` : 'admin';
    const base = { source, device: device?.name ?? null, ...extra };
    if (!this.hasOpener(s)) {
      throw new HttpError(409, 'conflict', undefined, 'Kein Türöffner eingestellt');
    }
    const now = this.deps.now();
    if (now < this.openBlockedUntil) {
      this.audit('door.open_failed', actor, { ...base, reason: 'Zu schnell hintereinander' });
      const wait = Math.max(1, Math.ceil((this.openBlockedUntil - now) / 1000));
      throw new HttpError(429, 'rate_limited', wait, 'Die Tür wurde gerade erst geöffnet');
    }
    const previous = this.openBlockedUntil;
    this.openBlockedUntil = now + DOOR_OPEN_INTERVAL_MS;
    try {
      if (s.openerEntity !== null) {
        await this.deps.ha.pressOpener(s.openerEntity);
      } else if (s.openerBot !== null) {
        const bot = this.bot?.get(s.openerBot) ?? null;
        if (bot === null) {
          throw new HttpError(502, 'switchbot_error', undefined, 'SwitchBot Bot nicht erreichbar');
        }
        await bot.press(actor);
      } else if (s.openerAndroid !== null) {
        await this.android.press();
      }
    } catch (err) {
      // The door did not open (HA down, timeout, refused): the slot is given back.
      this.openBlockedUntil = previous;
      const reason =
        err instanceof HttpError && err.userMessage ? err.userMessage : 'Öffnen fehlgeschlagen';
      this.audit('door.open_failed', actor, { ...base, reason: reason.slice(0, 120) });
      throw err;
    }
    const at = this.deps.now();
    this.lastOpenAt = at;
    this.audit('door.open', actor, base);
    return at;
  }

  // ---- guest link (M39 Teil 2) ---------------------------------------------------------

  /**
   * Open from a guest door link. The caller (InviteService) checked the link, its
   * single-use window and the rate limits; this is the same open path as the phone and
   * the wall (one open per DOOR_OPEN_INTERVAL_MS, HA opener limit). A snapshot of the
   * camera goes into the history entry, and every opening sends a push to the admin.
   * `stillValid` is checked synchronously right before the press; null means the link
   * ended meanwhile (revoked, module off, window or expiry over) and nothing was pressed.
   */
  async guestOpen(
    guest: { id: string; name: string },
    stillValid: () => boolean,
    /** The SwitchBot lock fixed on the link at creation (null: front door only). */
    lockKey: string | null = null,
  ): Promise<{ at: number; imageId: string | null } | null> {
    const hasOpener = this.hasOpener();
    // Only the lock the link was made for, and only while it is still the guest lock.
    const current = lockKey !== null ? (this.guestLock?.() ?? null) : null;
    const lock = current !== null && current.key === lockKey ? current : null;
    if (!hasOpener && lock === null) {
      throw new HttpError(409, 'conflict', undefined, 'Kein Türöffner eingestellt');
    }
    const actor = `guest:${guest.id}`;
    const base = { source: 'guest', device: guest.name };
    // A press inside the interval is refused here, before the snapshot, and never reaches
    // the opener.
    const now = this.deps.now();
    if (now < this.openBlockedUntil) {
      this.audit('door.open_failed', actor, { ...base, reason: 'Zu schnell hintereinander' });
      const wait = Math.max(1, Math.ceil((this.openBlockedUntil - now) / 1000));
      throw new HttpError(429, 'rate_limited', wait, 'Die Tür wurde gerade erst geöffnet');
    }
    const imageId = await this.snapshot(now);
    // The snapshot took time: revoked, module off or window over in between means no open.
    if (!stillValid()) {
      this.audit('door.open_failed', actor, { ...base, imageId, reason: 'Link nicht mehr gültig' });
      return null;
    }
    let at: number;
    if (hasOpener) {
      at = await this.open('guest', guest, { imageId });
    } else {
      // Only the SwitchBot lock: the same one-open-per-interval rule as the opener.
      this.openBlockedUntil = this.deps.now() + DOOR_OPEN_INTERVAL_MS;
      at = this.deps.now();
    }
    if (lock !== null) {
      try {
        // Its own history entry and push (SwitchBot module, by `guest`).
        await lock.unlock(guest);
      } catch (err) {
        if (!hasOpener) {
          this.openBlockedUntil = 0;
          throw err;
        }
        // The front door is open, the apartment lock refused: the door entry stays.
        this.deps.log.info('guest lock unlock failed');
      }
      if (!hasOpener) this.audit('door.open', actor, { ...base, imageId });
    }
    const time = clockTime(at);
    this.track(
      this.deps.push.sendUrgent({
        title: 'Gast-Link: Tür geöffnet',
        body: `${guest.name} · ${time}`,
        level: 'warn',
        url: '/door',
        tag: 'door:guest',
        ...(imageId !== null ? { image: `/api/door/images/${imageId}` } : {}),
      }),
    );
    return { at, imageId };
  }

  /**
   * SwitchBot: the lock a guest door link also unlocks (null: none). Set by app.ts after
   * the SwitchBot module is set up; that module checks its own switch and settings.
   */
  setGuestLock(fn: GuestLockSource | null): void {
    this.guestLock = fn;
  }

  /** `source:id` of the current SwitchBot guest lock (stored on a new guest link), or null. */
  guestLockKey(): string | null {
    return this.guestLock?.()?.key ?? null;
  }

  /** A guest door link can do something: an HA opener or a SwitchBot guest lock. */
  canGuestOpen(): boolean {
    return this.hasOpener() || (this.guestLock?.() ?? null) !== null;
  }

  /** What a guest door link opens, for the link list ("Haustür", "Haustür und Wohnungstür"). */
  guestTarget(): string {
    const lock = this.guestLock?.() ?? null;
    const opener = this.hasOpener();
    if (lock === null) return 'Haustür';
    return (opener ? `Haustür und ${lock.label}` : lock.label).slice(0, 80);
  }

  /** Snapshot of the configured camera, stored like a ring image; null without camera. */
  private async snapshot(at: number): Promise<string | null> {
    const cam = this.settings().cameraEntity;
    if (cam === null) return null;
    try {
      const img = await this.deps.ha.cameraImage(cam, {
        timeoutMs: DOOR_SNAPSHOT_TIMEOUT_MS,
        maxBytes: DOOR_IMAGE_MAX_BYTES,
      });
      return await this.images.write(at, img.data);
    } catch (err) {
      const kind = err instanceof HaCameraError ? err.kind : 'store';
      this.deps.log.info({ kind }, 'door snapshot failed');
      return null;
    }
  }

  // ---- wall ----------------------------------------------------------------------------

  private wallAllowed(deviceId: string): boolean {
    return (
      this.settings().wallOpenDevices.includes(deviceId) && this.deps.wallDevice(deviceId) !== null
    );
  }

  /**
   * Removes a wall device from the open permission (relinked device). Writes
   * `door.wall_revoked` to the audit log when it had the permission.
   */
  revokeWall(deviceId: string, reason: 'relink'): boolean {
    const s = this.settings();
    if (!s.wallOpenDevices.includes(deviceId)) return false;
    writeSetting(
      this.deps.db,
      DOOR_SETTINGS_KEY,
      { ...s, wallOpenDevices: s.wallOpenDevices.filter((id) => id !== deviceId) },
      this.deps.now(),
    );
    this.cache = null;
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'door.wall_revoked',
      target: deviceId,
      details: { device: this.deps.wallDevice(deviceId)?.name ?? null, reason },
    });
    return true;
  }

  /**
   * The ring tile for a wall device (deviceId) or an admin session (null). The
   * snapshot is only for allowed devices: the others see "Es klingelt" without image.
   */
  wallState(deviceId: string | null): WallDoorState {
    const r = this.activeRing();
    const s = this.settings();
    const allowed = deviceId !== null && this.wallAllowed(deviceId);
    return {
      ring: r
        ? {
            at: new Date(r.at).toISOString(),
            until: new Date(r.at + DOOR_RING_WINDOW_MS).toISOString(),
            image: r.imageId !== null && (deviceId === null || allowed),
          }
        : null,
      canOpen: allowed && this.hasOpener(s),
    };
  }

  /** Snapshot of the current ring (ring window; for a wall device only if allowed). */
  async wallImage(deviceId: string | null): Promise<{ data: Buffer; type: DoorImageType } | null> {
    if (deviceId !== null && !this.wallAllowed(deviceId)) return null;
    const r = this.activeRing();
    if (!r || r.imageId === null) return null;
    return this.images.read(r.imageId);
  }

  /**
   * Open from a wall device: attempt limit, permission, ring window, then the TOTP
   * code (consumed, so it cannot be replayed). Every refusal is in the history.
   */
  async wallOpen(deviceId: string, code: string): Promise<number> {
    const dev = this.deps.wallDevice(deviceId);
    const device = { id: deviceId, name: dev?.name ?? 'Wandgerät' };
    const actor = `wall:${deviceId}`;
    const fail = (reason: string): void =>
      this.audit('door.open_failed', actor, { source: 'wall', device: device.name, reason });
    const all = this.wallFailuresAll.check('all');
    if (all.blocked) {
      throw new HttpError(429, 'rate_limited', all.retryAfter, 'Öffnen an der Wand gesperrt');
    }
    const blocked = this.wallFailures.check(deviceId);
    if (blocked.blocked) {
      throw new HttpError(429, 'rate_limited', blocked.retryAfter, 'Zu viele falsche Codes');
    }
    const wait = this.wallAttempts.hit(deviceId);
    if (wait !== null) throw new HttpError(429, 'rate_limited', wait, 'Zu viele Versuche');
    if (!this.wallAllowed(deviceId)) {
      fail('Gerät nicht freigeschaltet');
      throw new HttpError(403, 'forbidden', undefined, 'Dieses Gerät darf die Tür nicht öffnen');
    }
    if (this.activeRing() === null) {
      fail('Kein Klingeln in der letzten Minute');
      throw new HttpError(409, 'conflict', undefined, 'Öffnen nur bis 60 s nach dem Klingeln');
    }
    if (!this.deps.consumeTotp(code)) {
      this.wallFailures.fail(deviceId);
      this.wallFailuresAll.fail('all');
      fail('Falscher Code');
      if (this.wallFailuresAll.check('all').blocked) this.onWallLockout();
      throw new HttpError(403, 'invalid_credentials', undefined, 'Falscher Code');
    }
    this.wallFailures.reset(deviceId);
    return this.open('wall', device);
  }

  /** Too many wrong codes on all wall devices: every wall open is blocked, the admin is told. */
  private onWallLockout(): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'door.wall_locked',
      target: 'door',
      details: { minutes: DOOR_WALL_GLOBAL_WINDOW_MS / 60_000 },
    });
    this.track(
      this.deps.push.sendUrgent({
        title: 'Tür: zu viele falsche Codes',
        body: `Öffnen an Wandgeräten ist für ${DOOR_WALL_GLOBAL_WINDOW_MS / 60_000} Min gesperrt.`,
        level: 'crit',
        url: '/door',
        tag: 'door:wall-locked',
      }),
    );
  }

  // ---- images --------------------------------------------------------------------------

  readImage(id: string): Promise<{ data: Buffer; type: DoorImageType } | null> {
    return this.images.read(id);
  }

  /** A fresh image of the configured camera (never another entity), not stored. */
  async cameraNow(): Promise<{ data: Buffer; type: DoorImageType }> {
    const cam = this.settings().cameraEntity;
    if (cam === null) throw new HttpError(404, 'not_found', undefined, 'Keine Kamera eingestellt');
    const wait = this.cameraLimiter.hit('camera');
    if (wait !== null) throw new HttpError(429, 'rate_limited', wait);
    try {
      return await this.deps.ha.cameraImage(cam, {
        timeoutMs: DOOR_CAMERA_TIMEOUT_MS,
        maxBytes: DOOR_IMAGE_MAX_BYTES,
      });
    } catch (err) {
      if (!(err instanceof HaCameraError)) throw err;
      throw new HttpError(502, 'ha_error', undefined, 'Kamerabild nicht verfügbar');
    }
  }

  /** Deletes snapshots older than the retention (scheduler, hourly). */
  async prune(): Promise<number> {
    const days = this.settings().retentionDays;
    return this.images.prune(this.deps.now() - days * 24 * 60 * 60_000);
  }
}

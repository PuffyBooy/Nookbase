import { eq, desc, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  SWITCHBOT_COMMANDS,
  SWITCHBOT_EVENTS_MAX,
  SWITCHBOT_LOCK_POLL_MS,
  SWITCHBOT_OWN_UNLOCK_GRACE_MS,
  SWITCHBOT_POLL_MS,
  SWITCHBOT_UNLOCK_INTERVAL_MS,
  switchbotCommandSchema,
  switchbotDeviceRefSchema,
  switchbotErrorSchema,
  switchbotHaLockSchema,
  type PushPayload,
  type SwitchbotCommand,
  type SwitchbotDevice,
  type SwitchbotDeviceRef,
  type SwitchbotError,
  type SwitchbotEvent,
  type SwitchbotLockState,
  type SwitchbotSettings,
  type SwitchbotSettingsUpdate,
  type SwitchbotSource,
  type SwitchbotState,
} from '@hz/shared';
import type { FeatureContext } from '../features.js';
import { DecryptError } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import { auditLog, settings as settingsTable } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { clockTime } from '../format.js';
import type { HaService } from '../homeassistant/service.js';
import { HttpError } from '../http/errors.js';
import type { SwitchbotClient } from './client.js';
import { SwitchbotApiError, switchbotErrorOf, type SwitchbotCredentials } from './client.js';
import {
  EMPTY_STATUS,
  haLockState,
  kindOf,
  parseDeviceList,
  parseStatus,
  rawCommand,
  type CloudDevice,
  type CloudStatus,
} from './devices.js';

export const SWITCHBOT_SETTINGS_KEY = 'switchbot.settings';
export const SWITCHBOT_CREDS_KEY = 'switchbot.credentials';
const CREDS_AAD = 'settings.switchbot.credentials';
export const SWITCHBOT_STATUS_KEY = 'switchbot.status';
export const SWITCHBOT_POLL_JOB = 'switchbot.poll';

const storedSchema = z.object({
  haLocks: z.array(switchbotHaLockSchema).max(10).catch([]),
  guestLock: switchbotDeviceRefSchema.nullable().catch(null),
});
type Stored = z.infer<typeof storedSchema>;

const statusSchema = z.object({
  lastOkAt: z.number().int().nullable().catch(null),
  lastError: switchbotErrorSchema.nullable().catch(null),
});

const credsSchema = z.object({ token: z.string().min(1), secret: z.string().min(1) });

const ACTIONS = [
  'switchbot.unlock',
  'switchbot.lock',
  'switchbot.unlock_failed',
  'switchbot.command',
  'switchbot.command_failed',
  'switchbot.unlocked_outside',
  'switchbot.jammed',
] as const;
type Action = (typeof ACTIONS)[number];

const detailsSchema = z.object({
  device: z.string().max(100).nullable().optional().catch(null),
  command: switchbotCommandSchema.nullable().optional().catch(null),
  reason: z.string().max(120).nullable().optional().catch(null),
});

type HaPart = Pick<
  HaService,
  'ready' | 'entityState' | 'entityInfo' | 'onEntityState' | 'lockAction'
>;

export interface SwitchbotServiceDeps {
  client: SwitchbotClient;
  push: { sendUrgent(payload: PushPayload): Promise<number> };
  ha: HaPart | null;
}

interface CloudEntry {
  dev: CloudDevice;
  status: CloudStatus;
  updatedAt: number | null;
}

function parseJson(text: string | null): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

const sameRef = (
  a: SwitchbotDeviceRef | null,
  b: { source: SwitchbotSource; id: string },
): boolean => a !== null && a.source === b.source && a.id === b.id;

/**
 * SwitchBot module (api/switchbot.ts). Talks to the cloud API with the admin's token
 * and secret and to HA lock entities; polls only while the module is on. Unlocking is
 * only reachable through `command` (route checks step-up and confirm) and
 * `guestUnlock` (InviteService checked the guest door link). Every unlock pushes.
 */
export class SwitchbotService {
  private enabled = false;
  private cache: Stored | null = null;
  private readonly cloud = new Map<string, CloudEntry>();
  private listAt: number | null = null;
  private lastPollAt: number | null = null;
  private lastError: SwitchbotError | null = null;
  /** Last seen lock state per device key (outside unlock detection). */
  private readonly lockSeen = new Map<string, SwitchbotLockState>();
  /** Time of the last unlock the hub did itself, per device key. */
  private readonly ownUnlock = new Map<string, number>();
  private readonly unlockBlockedUntil = new Map<string, number>();
  private polling: Promise<void> | null = null;
  private readonly background = new Set<Promise<unknown>>();
  private removeJob: (() => void) | null = null;
  private readonly unsubscribe: (() => void)[] = [];
  /** Cloud id of the Bot the door module uses as its opener (DoorService), or null. */
  private doorBotId: () => string | null = () => null;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly deps: SwitchbotServiceDeps,
  ) {
    if (deps.ha) {
      this.unsubscribe.push(deps.ha.onEntityState((id, state) => this.onHaState(id, state)));
    }
  }

  // ---- lifecycle ----------------------------------------------------------------------

  start(): void {
    this.enabled = true;
    this.seedHa();
    if (this.removeJob) return;
    this.removeJob = this.ctx.scheduler.every(
      SWITCHBOT_POLL_JOB,
      SWITCHBOT_LOCK_POLL_MS,
      () => {
        // In the background: a slow cloud never holds up other jobs.
        this.track(this.poll());
      },
      { immediate: true },
    );
  }

  stop(): void {
    this.removeJob?.();
    this.removeJob = null;
  }

  /** Module off: stop polling and forget the cached device data. */
  disable(): void {
    this.enabled = false;
    this.stop();
    this.cloud.clear();
    this.lockSeen.clear();
    this.listAt = null;
  }

  shutdown(): void {
    this.stop();
    for (const off of this.unsubscribe.splice(0)) off();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  private track(p: Promise<unknown>): void {
    this.background.add(p);
    void p.finally(() => this.background.delete(p));
  }

  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  // ---- settings -----------------------------------------------------------------------

  private stored(): Stored {
    if (this.cache) return this.cache;
    const p = storedSchema.safeParse(readSetting(this.ctx.db, SWITCHBOT_SETTINGS_KEY) ?? {});
    this.cache = p.success ? p.data : { haLocks: [], guestLock: null };
    return this.cache;
  }

  private creds(): SwitchbotCredentials | null {
    const enc = readSetting(this.ctx.db, SWITCHBOT_CREDS_KEY);
    if (typeof enc !== 'string') return null;
    try {
      const p = credsSchema.safeParse(JSON.parse(this.ctx.box.decrypt(enc, CREDS_AAD)));
      return p.success ? p.data : null;
    } catch (err) {
      if (err instanceof DecryptError || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  private status(): z.infer<typeof statusSchema> {
    const p = statusSchema.safeParse(readSetting(this.ctx.db, SWITCHBOT_STATUS_KEY) ?? {});
    return p.success ? p.data : { lastOkAt: null, lastError: null };
  }

  settings(): SwitchbotSettings {
    const s = this.stored();
    const st = this.status();
    return {
      tokenSet: typeof readSetting(this.ctx.db, SWITCHBOT_CREDS_KEY) === 'string',
      lastOkAt: st.lastOkAt === null ? null : new Date(st.lastOkAt).toISOString(),
      lastError: st.lastError,
      haLocks: s.haLocks,
      guestLock: s.guestLock,
    };
  }

  /** The route checked step-up. Returns what changed (never a value) for the audit. */
  updateSettings(body: SwitchbotSettingsUpdate): Record<string, boolean> {
    const prev = this.stored();
    const now = this.ctx.now();
    const next: Stored = {
      haLocks: body.haLocks === undefined ? prev.haLocks : [...new Set(body.haLocks)],
      guestLock: body.guestLock === undefined ? prev.guestLock : body.guestLock,
    };
    // A guest lock must be a lock the hub knows (cloud list or one of the HA locks).
    if (next.guestLock !== null && !this.isKnownLock(next.guestLock, next.haLocks)) {
      throw new HttpError(400, 'invalid_input', undefined, 'Unbekanntes Schloss');
    }
    writeSetting(this.ctx.db, SWITCHBOT_SETTINGS_KEY, next, now);
    this.cache = null;
    const credsChanged = body.token !== undefined && body.secret !== undefined;
    if (credsChanged) {
      const payload = JSON.stringify({ token: body.token, secret: body.secret });
      writeSetting(this.ctx.db, SWITCHBOT_CREDS_KEY, this.ctx.box.encrypt(payload, CREDS_AAD), now);
      this.forgetCloud();
      if (this.enabled) this.track(this.poll(true));
    }
    this.seedHa();
    return {
      credentials: credsChanged,
      haLocks: body.haLocks !== undefined,
      guestLock: body.guestLock !== undefined,
    };
  }

  clearCredentials(): void {
    for (const k of [SWITCHBOT_CREDS_KEY, SWITCHBOT_STATUS_KEY]) {
      this.ctx.db.delete(settingsTable).where(eq(settingsTable.key, k)).run();
    }
    const s = this.stored();
    if (s.guestLock?.source === 'cloud') {
      writeSetting(this.ctx.db, SWITCHBOT_SETTINGS_KEY, { ...s, guestLock: null }, this.ctx.now());
      this.cache = null;
    }
    this.forgetCloud();
  }

  private forgetCloud(): void {
    this.cloud.clear();
    this.listAt = null;
    this.lastError = null;
    for (const k of [...this.lockSeen.keys()]) if (k.startsWith('cloud:')) this.lockSeen.delete(k);
  }

  private isKnownLock(ref: SwitchbotDeviceRef, haLocks: readonly string[]): boolean {
    if (ref.source === 'ha') return haLocks.includes(ref.id);
    const e = this.cloud.get(ref.id);
    return e !== undefined && kindOf(e.dev.type) === 'lock';
  }

  private markResult(error: SwitchbotError | null): void {
    const prev = this.status();
    const now = this.ctx.now();
    this.lastError = error;
    writeSetting(
      this.ctx.db,
      SWITCHBOT_STATUS_KEY,
      { lastOkAt: error === null ? now : prev.lastOkAt, lastError: error },
      now,
    );
  }

  // ---- poll ---------------------------------------------------------------------------

  /** One poll (shared while one runs). `force`: device list and every status now. */
  poll(force = false): Promise<void> {
    if (this.polling) return this.polling;
    const p = this.pollOnce(force).finally(() => {
      this.polling = null;
    });
    this.polling = p;
    return p;
  }

  private async pollOnce(force: boolean): Promise<void> {
    if (!this.enabled) return;
    const c = this.creds();
    if (c === null) return;
    const now = this.ctx.now();
    try {
      if (force || this.listAt === null || now - this.listAt >= SWITCHBOT_POLL_MS) {
        const list = parseDeviceList(await this.deps.client.devices(c));
        if (!this.enabled) return;
        const keep = new Set(list.map((d) => d.id));
        for (const id of [...this.cloud.keys()]) if (!keep.has(id)) this.cloud.delete(id);
        for (const d of list) {
          const old = this.cloud.get(d.id);
          this.cloud.set(
            d.id,
            old ? { ...old, dev: d } : { dev: d, status: { ...EMPTY_STATUS }, updatedAt: null },
          );
        }
        this.listAt = now;
      }
      for (const e of this.cloud.values()) {
        const kind = kindOf(e.dev.type);
        if (!e.dev.cloud || kind === 'other') continue;
        const due =
          force ||
          kind === 'lock' ||
          e.updatedAt === null ||
          now - e.updatedAt >= SWITCHBOT_POLL_MS - 1_000;
        if (!due) continue;
        try {
          const st = parseStatus(kind, await this.deps.client.status(c, e.dev.id));
          // Switched off while waiting: keep nothing, report nothing.
          if (!this.enabled) return;
          e.status = st;
          e.updatedAt = this.ctx.now();
          if (st.lock) this.seeLock(`cloud:${e.dev.id}`, e.dev.name, st.lock.state);
        } catch (err) {
          const code = switchbotErrorOf(err);
          // Account-wide failures end the poll; a single offline device does not.
          if (
            code === 'unauthorized' ||
            code === 'rate_limited' ||
            code === 'unreachable' ||
            code === 'timeout'
          ) {
            throw err;
          }
          e.status = { ...e.status, online: false };
        }
      }
      if (!this.enabled) return;
      this.lastPollAt = this.ctx.now();
      this.markResult(null);
    } catch (err) {
      const code = switchbotErrorOf(err);
      if (code === 'unauthorized') this.ctx.log.warn('switchbot credentials rejected');
      this.markResult(code);
    }
  }

  // ---- lock watching -------------------------------------------------------------------

  private seedHa(): void {
    const ha = this.deps.ha;
    for (const k of [...this.lockSeen.keys()]) if (k.startsWith('ha:')) this.lockSeen.delete(k);
    if (!ha || !this.enabled) return;
    for (const id of this.stored().haLocks) {
      this.lockSeen.set(`ha:${id}`, haLockState(ha.entityState(id)));
    }
  }

  private onHaState(entityId: string, state: string | null): void {
    if (!this.enabled || !this.stored().haLocks.includes(entityId)) return;
    const name = this.deps.ha?.entityInfo(entityId)?.label ?? entityId;
    this.seeLock(`ha:${entityId}`, name, haLockState(state));
  }

  /**
   * A lock turned unlocked (or jammed) without the hub doing it: history entry and an
   * urgent push. The first state seen after start is only remembered.
   */
  private seeLock(key: string, name: string, next: SwitchbotLockState): void {
    if (next === 'moving' || next === 'unknown') return;
    const had = this.lockSeen.has(key);
    const prev = this.lockSeen.get(key);
    this.lockSeen.set(key, next);
    if (!had || prev === next) return;
    if (next === 'unlocked') {
      const own = this.ownUnlock.get(key);
      if (own !== undefined && this.ctx.now() - own <= SWITCHBOT_OWN_UNLOCK_GRACE_MS) return;
      this.audit('switchbot.unlocked_outside', 'system', { device: name });
      this.pushUnlock(name, 'am Schloss, in der App oder per Schlüssel');
    } else if (next === 'jammed') {
      this.audit('switchbot.jammed', 'system', { device: name });
      this.track(
        this.deps.push.sendUrgent({
          title: 'Schloss blockiert',
          body: `${name} · ${clockTime(this.ctx.now())}`,
          level: 'crit',
          url: '/switchbot',
          tag: `switchbot:jammed:${key}`.slice(0, 200),
        }),
      );
    }
  }

  private pushUnlock(name: string, how: string): void {
    this.track(
      this.deps.push.sendUrgent({
        title: `Aufgesperrt: ${name}`.slice(0, 200),
        body: `${clockTime(this.ctx.now())} · ${how}`.slice(0, 1000),
        level: 'warn',
        url: '/switchbot',
        tag: 'switchbot:unlock',
      }),
    );
  }

  // ---- views --------------------------------------------------------------------------

  private haDevices(): SwitchbotDevice[] {
    const ha = this.deps.ha;
    const guest = this.stored().guestLock;
    return this.stored().haLocks.map((id) => {
      const info = ha?.ready ? ha.entityInfo(id) : null;
      const state = ha?.ready ? ha.entityState(id) : null;
      return {
        source: 'ha' as const,
        id,
        name: (info?.label ?? id).slice(0, 100),
        type: 'Home Assistant',
        kind: 'lock' as const,
        online: info?.available ?? false,
        battery: null,
        lock: { state: haLockState(state), door: null },
        power: null,
        position: null,
        temperature: null,
        humidity: null,
        co2: null,
        contact: null,
        motion: null,
        watts: null,
        commands: [...SWITCHBOT_COMMANDS.lock],
        guestLock: sameRef(guest, { source: 'ha', id }),
        updatedAt: null,
      };
    });
  }

  private cloudView(e: CloudEntry): SwitchbotDevice {
    const kind = kindOf(e.dev.type);
    return {
      source: 'cloud',
      id: e.dev.id,
      name: e.dev.name,
      type: e.dev.type,
      kind,
      ...e.status,
      online: e.dev.cloud && e.status.online,
      // The door opener Bot is pressed only through the door (step-up), never from here.
      commands: e.dev.cloud && !this.isDoorBot(e.dev.id) ? [...SWITCHBOT_COMMANDS[kind]] : [],
      guestLock: sameRef(this.stored().guestLock, { source: 'cloud', id: e.dev.id }),
      updatedAt: e.updatedAt === null ? null : new Date(e.updatedAt).toISOString(),
    };
  }

  state(): SwitchbotState {
    const tokenSet = typeof readSetting(this.ctx.db, SWITCHBOT_CREDS_KEY) === 'string';
    const error = tokenSet ? (this.lastError ?? this.status().lastError) : null;
    const cloud = [...this.cloud.values()]
      .map((e) => this.cloudView(e))
      .sort(
        (a, b) =>
          Number(b.kind === 'lock') - Number(a.kind === 'lock') ||
          a.name.localeCompare(b.name, 'de'),
      );
    const haLocks = this.stored().haLocks;
    return {
      cloud: !tokenSet ? 'not_configured' : error !== null ? 'error' : 'ok',
      error,
      haOff: haLocks.length > 0 && !(this.deps.ha?.ready ?? false),
      devices: [...this.haDevices(), ...cloud],
      lastPollAt: this.lastPollAt === null ? null : new Date(this.lastPollAt).toISOString(),
    };
  }

  private device(source: SwitchbotSource, id: string): SwitchbotDevice | null {
    if (source === 'ha') return this.haDevices().find((d) => d.id === id) ?? null;
    const e = this.cloud.get(id);
    return e ? this.cloudView(e) : null;
  }

  // ---- commands -----------------------------------------------------------------------

  /**
   * Runs one allowlisted command. The route checked the session and, for `unlock`,
   * step-up and confirm. `by` goes into the history.
   */
  async command(
    source: SwitchbotSource,
    id: string,
    cmd: SwitchbotCommand,
    by: { actor: string; who: 'admin' | 'guest'; label?: string; door?: true } = {
      actor: 'admin',
      who: 'admin',
    },
  ): Promise<{ at: number; device: SwitchbotDevice }> {
    if (!this.enabled) throw new HttpError(404, 'module_disabled');
    const dev = this.device(source, id);
    if (!dev) throw new HttpError(404, 'not_found');
    const doorBot = source === 'cloud' && this.isDoorBot(id);
    // The door opener Bot: only `press`, only from the door service (which checked
    // step-up, wall permission or the guest link). Everything else is refused.
    if (doorBot !== (by.door === true)) {
      throw new HttpError(
        403,
        'forbidden',
        undefined,
        doorBot ? 'Dieser Bot ist der Türöffner: nur über die Tür' : 'Kein Türöffner',
      );
    }
    const allowed = doorBot
      ? cmd === 'press' && dev.kind === 'bot' && (this.cloud.get(id)?.dev.cloud ?? false)
      : SWITCHBOT_COMMANDS[dev.kind].includes(cmd) && dev.commands.includes(cmd);
    if (!allowed) {
      throw new HttpError(400, 'invalid_input', undefined, 'Befehl für dieses Gerät nicht erlaubt');
    }
    const key = `${source}:${id}`;
    const isLockCmd = cmd === 'lock' || cmd === 'unlock';
    const details = {
      device: dev.name,
      command: cmd,
      by: by.who,
      ...(by.label ? { guest: by.label } : {}),
    };
    const failAction: Action =
      cmd === 'unlock' ? 'switchbot.unlock_failed' : 'switchbot.command_failed';
    if (cmd === 'unlock') {
      const now = this.ctx.now();
      const until = this.unlockBlockedUntil.get(key) ?? 0;
      if (now < until) {
        this.audit(failAction, by.actor, { ...details, reason: 'Zu schnell hintereinander' });
        const wait = Math.max(1, Math.ceil((until - now) / 1000));
        throw new HttpError(429, 'rate_limited', wait, 'Gerade erst aufgesperrt');
      }
      this.unlockBlockedUntil.set(key, now + SWITCHBOT_UNLOCK_INTERVAL_MS);
      // Set before the call: the state change may arrive (HA event) before it returns.
      this.ownUnlock.set(key, now);
    }
    try {
      if (source === 'ha') {
        const ha = this.deps.ha;
        if (!ha?.ready)
          throw new HttpError(502, 'ha_error', undefined, 'Home Assistant nicht erreichbar');
        await ha.lockAction(id, cmd === 'unlock' ? 'unlock' : 'lock');
      } else {
        const c = this.creds();
        if (c === null) throw new SwitchbotApiError('not_configured');
        const raw = rawCommand(dev.kind, cmd);
        if (raw === null) throw new SwitchbotApiError('not_supported');
        await this.deps.client.command(c, id, raw);
        this.applyOptimistic(id, cmd);
      }
    } catch (err) {
      if (cmd === 'unlock') {
        this.unlockBlockedUntil.delete(key);
        this.ownUnlock.delete(key);
      }
      const reason =
        err instanceof HttpError
          ? (err.userMessage ?? 'Fehlgeschlagen')
          : SWITCHBOT_ERROR_REASON[switchbotErrorOf(err)];
      this.audit(failAction, by.actor, { ...details, reason: reason.slice(0, 120) });
      if (err instanceof HttpError) throw err;
      const code = switchbotErrorOf(err);
      if (code === 'rate_limited') throw new HttpError(429, 'rate_limited', 60, reason);
      throw new HttpError(502, 'switchbot_error', undefined, reason);
    }
    const at = this.ctx.now();
    if (isLockCmd) {
      this.lockSeen.set(key, cmd === 'unlock' ? 'unlocked' : 'locked');
      this.audit(cmd === 'unlock' ? 'switchbot.unlock' : 'switchbot.lock', by.actor, details);
    } else {
      this.audit('switchbot.command', by.actor, details);
    }
    if (cmd === 'unlock') {
      this.pushUnlock(
        dev.name,
        by.who === 'guest' ? `Gast-Link „${by.label ?? 'Gast'}“` : 'in der Zentrale',
      );
    }
    return { at, device: this.device(source, id) ?? dev };
  }

  private applyOptimistic(id: string, cmd: SwitchbotCommand): void {
    const e = this.cloud.get(id);
    if (!e) return;
    const s = e.status;
    if (cmd === 'lock' || cmd === 'unlock') {
      e.status = {
        ...s,
        lock: { state: cmd === 'lock' ? 'locked' : 'unlocked', door: s.lock?.door ?? null },
      };
    } else if (cmd === 'turnOn' || cmd === 'turnOff') {
      e.status = { ...s, power: cmd === 'turnOn' ? 'on' : 'off' };
    } else if (cmd === 'open' || cmd === 'close') {
      e.status = { ...s, position: cmd === 'open' ? 0 : 100 };
    }
  }

  // ---- guest door link ----------------------------------------------------------------

  /**
   * The lock a guest door link also unlocks, or null (module off, none chosen, unknown).
   * Used by the door service; InviteService has checked the link before `unlock` runs.
   */
  guestLock(): {
    key: string;
    label: string;
    unlock(guest: { id: string; name: string }): Promise<void>;
  } | null {
    if (!this.enabled) return null;
    const ref = this.stored().guestLock;
    if (ref === null) return null;
    const dev = this.device(ref.source, ref.id);
    if (!dev || dev.kind !== 'lock') return null;
    return {
      key: `${ref.source}:${ref.id}`,
      label: dev.name,
      unlock: async (guest) => {
        // The module may have been switched off or the guest lock changed meanwhile.
        const now = this.stored().guestLock;
        if (!this.enabled || now === null || now.source !== ref.source || now.id !== ref.id) {
          throw new HttpError(404, 'not_found');
        }
        await this.command(ref.source, ref.id, 'unlock', {
          actor: `guest:${guest.id}`,
          who: 'guest',
          label: guest.name,
        });
      },
    };
  }

  // ---- door opener Bot ----------------------------------------------------------------

  /** Set by app.ts: the Bot the door settings name as opener (`openerBot`). */
  setDoorBot(fn: () => string | null): void {
    this.doorBotId = fn;
  }

  private isDoorBot(id: string): boolean {
    return this.doorBotId() === id;
  }

  /**
   * A cloud Bot the door can use as opener, or null (module off, unknown, not a Bot).
   * `press` is only for the door service; it has checked step-up, the wall rules or
   * the guest link, and its own one-open-per-interval rule.
   */
  doorBot(id: string): {
    label: string;
    available: boolean;
    press(actor: string): Promise<void>;
  } | null {
    if (!this.enabled) return null;
    const e = this.cloud.get(id);
    if (!e || kindOf(e.dev.type) !== 'bot' || !e.dev.cloud) return null;
    const view = this.cloudView(e);
    return {
      label: view.name,
      available: view.online,
      press: async (actor) => {
        if (!this.isDoorBot(id)) throw new HttpError(404, 'not_found');
        await this.command('cloud', id, 'press', {
          actor,
          who: actor.startsWith('guest:') ? 'guest' : 'admin',
          door: true,
        });
      },
    };
  }

  /** The device list knows this cloud Bot (door settings check it before saving). */
  isCloudBot(id: string): boolean {
    const e = this.cloud.get(id);
    return this.enabled && e !== undefined && kindOf(e.dev.type) === 'bot' && e.dev.cloud;
  }

  // ---- history ------------------------------------------------------------------------

  private audit(action: Action, actor: string, details: Record<string, unknown>): void {
    writeAudit(this.ctx.db, this.ctx.now(), { actor, action, target: 'switchbot', details });
  }

  events(): SwitchbotEvent[] {
    const rows = this.ctx.db
      .select()
      .from(auditLog)
      .where(inArray(auditLog.action, [...ACTIONS]))
      .orderBy(desc(auditLog.ts), desc(auditLog.id))
      .limit(SWITCHBOT_EVENTS_MAX)
      .all();
    return rows.map((r) => {
      const d = detailsSchema.safeParse(parseJson(r.detailsJson));
      const det = d.success ? d.data : {};
      const by: SwitchbotEvent['by'] =
        r.actor === 'system' ? 'outside' : r.actor.startsWith('guest:') ? 'guest' : 'admin';
      return {
        id: r.id,
        at: new Date(r.ts).toISOString(),
        kind: r.action.slice('switchbot.'.length) as SwitchbotEvent['kind'],
        device: det.device ?? null,
        by,
        command: det.command ?? null,
        reason: det.reason ?? null,
      };
    });
  }
}

const SWITCHBOT_ERROR_REASON: Record<SwitchbotError, string> = {
  not_configured: 'SwitchBot nicht eingerichtet',
  unauthorized: 'Token oder Secret abgelehnt',
  rate_limited: 'Tageslimit der SwitchBot-API erreicht',
  unreachable: 'SwitchBot-Cloud nicht erreichbar',
  timeout: 'SwitchBot antwortet nicht',
  bad_response: 'Unerwartete Antwort von SwitchBot',
  device_offline: 'Gerät offline',
  hub_offline: 'Hub offline',
  not_supported: 'Befehl wird nicht unterstützt',
};

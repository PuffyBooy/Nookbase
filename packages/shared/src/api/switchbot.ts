import { z } from 'zod';

/**
 * SwitchBot (module `switchbot`, off by default, step-up to switch on). Smart Lock /
 * Lock Pro / Lock Ultra plus the other SwitchBot devices (Bot, Curtain, Blind Tilt,
 * Plug Mini, bulbs, Meter, Hub 2, contact and motion sensors).
 *
 * Two ways in, both optional:
 * - SwitchBot Cloud API v1.1 (`https://api.switch-bot.com`, fixed host): token and
 *   secret from the SwitchBot app (Profil > Einstellungen > App-Version 10x tippen >
 *   Entwickleroptionen). Every request is signed with HMAC-SHA256 (token + t + nonce).
 *   Token and secret are AES-256-GCM encrypted in `settings`, the API only says
 *   `tokenSet`. The hub never registers a webhook (it is never public); it polls
 *   locks every SWITCHBOT_LOCK_POLL_MS and the rest every SWITCHBOT_POLL_MS, well
 *   below the 10 000 requests per day of the API.
 * - Home Assistant (module `homeassistant`): `lock.*` entities of the SwitchBot
 *   integration (Bluetooth, local) chosen in `haLocks`. They run through the existing
 *   HA connection with `lock.lock` / `lock.unlock` only.
 *
 * Security (same rules as the door, M31):
 * - Unlock: admin session, step-up (TOTP within 15 min) and `confirm: true`; at most
 *   one unlock per SWITCHBOT_UNLOCK_INTERVAL_MS. Every unlock (also one done outside the
 *   hub: app, keypad, fingerprint, key, seen by the poll or the HA state) sends an
 *   urgent push to the admin and lands in the history (`audit_log`, `switchbot.*`).
 * - Lock: admin session, no step-up.
 * - Friends, share links, AI, voice and automations have no SwitchBot action. The only
 *   exception is the guest door link (M39, `invites.ts`, TOTP, one use plus 5 min,
 *   at most 24 h, revocable): if the admin picked a `guestLock` (step-up), a press on
 *   that link also unlocks this lock, with push and history like every unlock.
 * - Commands are a fixed allowlist per device kind (SWITCHBOT_COMMANDS), never a
 *   free command string; IR remotes ("infraredRemoteList") are not shown.
 * - Errors are fixed codes (SWITCHBOT_ERRORS), never the remote body.
 *
 * Routes (admin session, 404 module_disabled when off):
 * GET    /api/switchbot                                 -> SwitchbotState
 * POST   /api/switchbot/refresh                         -> SwitchbotState (rate limited)
 * GET    /api/switchbot/settings                        -> SwitchbotSettings
 * PUT    /api/switchbot/settings                        SwitchbotSettingsUpdate -> SwitchbotSettings (step-up)
 * DELETE /api/switchbot/settings/credentials            -> SwitchbotSettings (step-up, forgets token and secret)
 * POST   /api/switchbot/devices/:source/:id/command     SwitchbotCommandRequest -> SwitchbotCommandResult
 *                                                       (unlock: step-up + confirm)
 * GET    /api/switchbot/events                          -> { events: SwitchbotEvent[] }
 */

export const SWITCHBOT_API_ORIGIN = 'https://api.switch-bot.com';
/** Lock state poll (cloud). 1 440 requests per lock and day. */
export const SWITCHBOT_LOCK_POLL_MS = 60_000;
/** Other devices and the device list. */
export const SWITCHBOT_POLL_MS = 10 * 60_000;
/** At most one unlock per lock in this time. */
export const SWITCHBOT_UNLOCK_INTERVAL_MS = 10_000;
/** An unlock the hub did itself is not reported again as "outside" for this long. */
export const SWITCHBOT_OWN_UNLOCK_GRACE_MS = 3 * 60_000;
export const SWITCHBOT_EVENTS_MAX = 50;
export const SWITCHBOT_MAX_DEVICES = 100;
export const SWITCHBOT_MAX_HA_LOCKS = 10;

export const SWITCHBOT_ERRORS = [
  'not_configured',
  'unauthorized',
  'rate_limited',
  'unreachable',
  'timeout',
  'bad_response',
  'device_offline',
  'hub_offline',
  'not_supported',
] as const;
export const switchbotErrorSchema = z.enum(SWITCHBOT_ERRORS);
export type SwitchbotError = z.infer<typeof switchbotErrorSchema>;

export const SWITCHBOT_ERROR_TEXT: Record<SwitchbotError, string> = {
  not_configured: 'Nicht eingerichtet',
  unauthorized: 'Token oder Secret abgelehnt',
  rate_limited: 'Tageslimit der SwitchBot-API erreicht',
  unreachable: 'SwitchBot-Cloud nicht erreichbar',
  timeout: 'Zeitüberschreitung',
  bad_response: 'Unerwartete Antwort',
  device_offline: 'Gerät offline',
  hub_offline: 'Hub offline',
  not_supported: 'Befehl wird nicht unterstützt',
};

export const SWITCHBOT_SOURCES = ['cloud', 'ha'] as const;
export const switchbotSourceSchema = z.enum(SWITCHBOT_SOURCES);
export type SwitchbotSource = z.infer<typeof switchbotSourceSchema>;

/** Cloud device id (BLE MAC like `C271111EC0AB`, hub-less ids with dashes). */
export const switchbotCloudIdSchema = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
/** A lock entity of the HA SwitchBot integration. */
export const switchbotHaLockSchema = z
  .string()
  .max(80)
  .regex(/^lock\.[a-z0-9_]{1,64}$/);

export const switchbotDeviceRefSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('cloud'), id: switchbotCloudIdSchema }),
  z.strictObject({ source: z.literal('ha'), id: switchbotHaLockSchema }),
]);
export type SwitchbotDeviceRef = z.infer<typeof switchbotDeviceRefSchema>;

export const switchbotDeviceParamsSchema = z.strictObject({
  source: switchbotSourceSchema,
  id: z.string().max(80),
});

export const SWITCHBOT_KINDS = [
  'lock',
  'bot',
  'curtain',
  'blind',
  'plug',
  'light',
  'sensor',
  'hub',
  'other',
] as const;
export const switchbotKindSchema = z.enum(SWITCHBOT_KINDS);
export type SwitchbotKind = z.infer<typeof switchbotKindSchema>;

export const SWITCHBOT_COMMAND_IDS = [
  'lock',
  'unlock',
  'press',
  'turnOn',
  'turnOff',
  'open',
  'close',
  'pause',
] as const;
export const switchbotCommandSchema = z.enum(SWITCHBOT_COMMAND_IDS);
export type SwitchbotCommand = z.infer<typeof switchbotCommandSchema>;

/** The fixed allowlist per kind. Nothing else ever reaches a device. */
export const SWITCHBOT_COMMANDS: Record<SwitchbotKind, readonly SwitchbotCommand[]> = {
  lock: ['lock', 'unlock'],
  bot: ['press', 'turnOn', 'turnOff'],
  curtain: ['open', 'close', 'pause'],
  blind: ['open', 'close'],
  plug: ['turnOn', 'turnOff'],
  light: ['turnOn', 'turnOff'],
  sensor: [],
  hub: [],
  other: [],
};

export const SWITCHBOT_COMMAND_LABEL: Record<SwitchbotCommand, string> = {
  lock: 'Zusperren',
  unlock: 'Aufsperren',
  press: 'Drücken',
  turnOn: 'Ein',
  turnOff: 'Aus',
  open: 'Öffnen',
  close: 'Schließen',
  pause: 'Stopp',
};

export const SWITCHBOT_LOCK_STATES = ['locked', 'unlocked', 'jammed', 'moving', 'unknown'] as const;
export const switchbotLockStateSchema = z.enum(SWITCHBOT_LOCK_STATES);
export type SwitchbotLockState = z.infer<typeof switchbotLockStateSchema>;

export const switchbotDeviceSchema = z.strictObject({
  source: switchbotSourceSchema,
  id: z.string().max(80),
  name: z.string().max(100),
  /** SwitchBot device type ("Smart Lock Pro") or "Home Assistant". */
  type: z.string().max(60),
  kind: switchbotKindSchema,
  online: z.boolean(),
  battery: z.number().int().min(0).max(100).nullable(),
  lock: z
    .strictObject({
      state: switchbotLockStateSchema,
      door: z.enum(['open', 'closed']).nullable(),
    })
    .nullable(),
  power: z.enum(['on', 'off']).nullable(),
  /** Curtain / blind: 0 = open, 100 = closed (SwitchBot's slidePosition). */
  position: z.number().int().min(0).max(100).nullable(),
  temperature: z.number().min(-60).max(120).nullable(),
  humidity: z.number().int().min(0).max(100).nullable(),
  co2: z.number().int().min(0).max(20_000).nullable(),
  contact: z.enum(['open', 'closed']).nullable(),
  motion: z.boolean().nullable(),
  watts: z.number().min(0).max(100_000).nullable(),
  commands: z.array(switchbotCommandSchema).max(SWITCHBOT_COMMAND_IDS.length),
  /** This lock is also unlocked by the guest door link. */
  guestLock: z.boolean(),
  updatedAt: z.iso.datetime().nullable(),
});
export type SwitchbotDevice = z.infer<typeof switchbotDeviceSchema>;

// GET /api/switchbot, POST /api/switchbot/refresh -> SwitchbotState
export const switchbotStateSchema = z.strictObject({
  /** Cloud: no token yet. HA locks still show up. */
  cloud: z.enum(['not_configured', 'ok', 'error']),
  error: switchbotErrorSchema.nullable(),
  /** HA locks configured but Home Assistant off or not connected. */
  haOff: z.boolean(),
  devices: z.array(switchbotDeviceSchema).max(SWITCHBOT_MAX_DEVICES + SWITCHBOT_MAX_HA_LOCKS),
  lastPollAt: z.iso.datetime().nullable(),
});
export type SwitchbotState = z.infer<typeof switchbotStateSchema>;

// GET /api/switchbot/settings -> SwitchbotSettings
export const switchbotSettingsSchema = z.strictObject({
  tokenSet: z.boolean(),
  lastOkAt: z.iso.datetime().nullable(),
  lastError: switchbotErrorSchema.nullable(),
  haLocks: z.array(switchbotHaLockSchema).max(SWITCHBOT_MAX_HA_LOCKS),
  guestLock: switchbotDeviceRefSchema.nullable(),
});
export type SwitchbotSettings = z.infer<typeof switchbotSettingsSchema>;

const tokenSchema = z
  .string()
  .min(16)
  .max(512)
  .regex(/^[\x21-\x7e]+$/, 'Token ohne Leerzeichen einfügen');
const secretSchema = z
  .string()
  .min(8)
  .max(256)
  .regex(/^[\x21-\x7e]+$/, 'Secret ohne Leerzeichen einfügen');

// PUT /api/switchbot/settings (step-up). Token and secret only together.
export const switchbotSettingsUpdateSchema = z
  .strictObject({
    token: tokenSchema.optional(),
    secret: secretSchema.optional(),
    haLocks: z.array(switchbotHaLockSchema).max(SWITCHBOT_MAX_HA_LOCKS).optional(),
    guestLock: switchbotDeviceRefSchema.nullable().optional(),
  })
  .refine((b) => (b.token === undefined) === (b.secret === undefined), {
    message: 'Token und Secret zusammen eintragen',
    path: ['secret'],
  })
  .refine((b) => Object.keys(b).length >= 1, { message: 'Nichts zu ändern' });
export type SwitchbotSettingsUpdate = z.infer<typeof switchbotSettingsUpdateSchema>;

// POST /api/switchbot/devices/:source/:id/command
export const switchbotCommandRequestSchema = z
  .strictObject({
    command: switchbotCommandSchema,
    confirm: z.literal(true).optional(),
  })
  .refine((b) => b.command !== 'unlock' || b.confirm === true, {
    message: 'Aufsperren bestätigen',
    path: ['confirm'],
  });
export type SwitchbotCommandRequest = z.infer<typeof switchbotCommandRequestSchema>;

export const switchbotCommandResultSchema = z.strictObject({
  ok: z.literal(true),
  at: z.iso.datetime(),
  device: switchbotDeviceSchema,
});
export type SwitchbotCommandResult = z.infer<typeof switchbotCommandResultSchema>;

// ---- history ----------------------------------------------------------------------------

export const SWITCHBOT_EVENT_KINDS = [
  'unlock',
  'lock',
  'unlock_failed',
  'command',
  'command_failed',
  'unlocked_outside',
  'jammed',
] as const;
export const switchbotEventKindSchema = z.enum(SWITCHBOT_EVENT_KINDS);

export const switchbotEventSchema = z.strictObject({
  id: z.number().int(),
  at: z.iso.datetime(),
  kind: switchbotEventKindSchema,
  device: z.string().max(100).nullable(),
  /** Who: the admin (`admin`), a guest door link (`guest`) or outside the hub. */
  by: z.enum(['admin', 'guest', 'outside']),
  command: switchbotCommandSchema.nullable(),
  reason: z.string().max(120).nullable(),
});
export type SwitchbotEvent = z.infer<typeof switchbotEventSchema>;

export const switchbotEventsResponseSchema = z.strictObject({
  events: z.array(switchbotEventSchema).max(SWITCHBOT_EVENTS_MAX),
});

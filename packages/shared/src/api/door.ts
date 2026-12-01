import { z } from 'zod';
import { switchbotCloudIdSchema } from './switchbot.js';

/**
 * M31 Tür und Gegensprechanlage (docs/M31-TUER-PLAN.md), module `door` (default
 * off, enabling needs step-up). Rides on the Home Assistant connection (module
 * `homeassistant`): BTicino Classe 100X through the HA integration "BTicino
 * Intercom", fallback a Shelly on the door contact. The core never talks to the
 * BTicino cloud and stores no BTicino credentials.
 *
 * - Ring: a state change of `ringEntity` (`event.*`: every new state is a press;
 *   `binary_sensor.*`: off -> on). Within 2 s: snapshot from `cameraEntity`
 *   (stored locally under `<HZ_DATA_DIR>/door/`, `retentionDays`), a push with
 *   the image (`PushPayload.image`), the wall tile for DOOR_RING_WINDOW_MS, an
 *   Echo announcement through an `input_text.*` helper (an HA automation reads
 *   it out) and, if chosen, a Discord message without image.
 * - Open: `POST /api/door/open { confirm: true }` with step-up (TOTP within
 *   15 min), rate limited. On a wall device only within the ring window, only on a
 *   device the admin allowed (step-up), and only with a fresh TOTP code in the
 *   request. Never automatic, never by voice (M18), automation (M20), AI (M24) or
 *   a friend link (M26): none of them has a door action.
 * - Arrival: `arrivalEntity` (person / device_tracker) turning `home` sends a push
 *   "Tür öffnen?" that leads to /door. It never opens anything.
 * - History: every ring, open and failure in `audit_log` (`door.*`), the last 50
 *   with images on the page "Tür".
 *
 * Older intercoms without any cloud API (BTicino Classe 100X with firmware 1.x and
 * the "Door Entry" app: BTicino removed the third-party API and offers no move to
 * Netatmo) open through a SwitchBot Bot that presses a mechanical door key
 * (`openerBot`, module `switchbot`, cloud). It is an opener like the HA one: same
 * step-up, same interval, same history, and the SwitchBot page cannot press it
 * (that would skip step-up). Ring for such a device: a Shelly input in HA
 * (`binary_sensor.*`).
 *
 * Later (M39, not built yet): a guest door link (TOTP protected, one use plus a
 * 5 min re-press window, at most 24 h, push on every open, revocable, through
 * Funnel, rate limited). It will get its own route outside `/api/door` and its own
 * audit source `guest`; nothing here needs to change for it (see DOOR_SOURCES).
 */

/** The wall shows the ring tile (and the open button) this long after a ring. */
export const DOOR_RING_WINDOW_MS = 60_000;
/** Rings closer together than this are one ring. */
export const DOOR_RING_COOLDOWN_MS = 15_000;
/** Arrival pushes at most this often. */
export const DOOR_ARRIVAL_COOLDOWN_MS = 10 * 60_000;
/** Opening: at most one open per this many ms (a second press in short order is slowed). */
export const DOOR_OPEN_INTERVAL_MS = 10_000;
/** Snapshot at most this big (bytes). */
export const DOOR_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Fresh camera images (GET /api/door/camera) per minute. */
export const DOOR_CAMERA_PER_MIN = 20;

/** Ring source: event entity (BTicino Intercom) or binary sensor (Shelly input). */
export const doorRingEntitySchema = z
  .string()
  .max(80)
  .regex(/^(?:event|binary_sensor)\.[a-z0-9_]{1,64}$/);
/** Door opener: same domains and fixed services as the HA button kind (ha.ts). */
export const doorOpenerEntitySchema = z
  .string()
  .max(80)
  .regex(/^(?:button|lock|switch|script)\.[a-z0-9_]{1,64}$/);
export const doorCameraEntitySchema = z
  .string()
  .max(80)
  .regex(/^camera\.[a-z0-9_]{1,64}$/);
/** Echo/Alexa announcement through an HA helper (an HA automation reads it out). */
export const doorAnnounceEntitySchema = z
  .string()
  .max(80)
  .regex(/^input_text\.[a-z0-9_]{1,64}$/);
/** HA Companion app location. */
export const doorArrivalEntitySchema = z
  .string()
  .max(80)
  .regex(/^(?:person|device_tracker)\.[a-z0-9_]{1,64}$/);

/** SwitchBot Bot (cloud device id) that presses the door key. */
export const doorOpenerBotSchema = switchbotCloudIdSchema;

const wallDeviceIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

// GET /api/door/settings, PUT /api/door/settings (full replace) -> doorSettingsSchema
// Step-up when openerEntity, openerBot or cameraEntity changes or a wall device is added to
// wallOpenDevices (doorSettingsNeedStepUp).
export const doorSettingsSchema = z.strictObject({
  ringEntity: doorRingEntitySchema.nullable(),
  openerEntity: doorOpenerEntitySchema.nullable(),
  /**
   * SwitchBot Bot instead of an HA opener (never both; core answers 400). Optional in a
   * request (older clients do not send it), always present in a response.
   */
  openerBot: doorOpenerBotSchema.nullable().default(null),
  cameraEntity: doorCameraEntitySchema.nullable(),
  announceEntity: doorAnnounceEntitySchema.nullable(),
  arrivalEntity: doorArrivalEntitySchema.nullable(),
  /** Snapshots are deleted after this many days. */
  retentionDays: z.number().int().min(1).max(30),
  /** The quiet hours of the push settings do not hold back a ring (default true). */
  ringIgnoresQuietHours: z.boolean(),
  /** Also "Es klingelt" to Discord (never the image). */
  discord: z.boolean(),
  /** Wall devices that may open within the ring window (with a TOTP code). */
  wallOpenDevices: z.array(wallDeviceIdSchema).max(20),
});
export type DoorSettings = z.infer<typeof doorSettingsSchema>;

export const DOOR_SETTINGS_DEFAULTS: DoorSettings = {
  ringEntity: null,
  openerEntity: null,
  openerBot: null,
  cameraEntity: null,
  announceEntity: null,
  arrivalEntity: null,
  retentionDays: 7,
  ringIgnoresQuietHours: true,
  discord: false,
  wallOpenDevices: [],
};

/** A new opener or camera, or a wall device that may newly open, needs step-up. */
export function doorSettingsNeedStepUp(prev: DoorSettings, next: DoorSettings): boolean {
  if (next.openerEntity !== prev.openerEntity) return true;
  if (next.openerBot !== prev.openerBot) return true;
  if (next.cameraEntity !== prev.cameraEntity) return true;
  return next.wallOpenDevices.some((id) => !prev.wallOpenDevices.includes(id));
}

// ---- state ---------------------------------------------------------------------------

export const doorStatusSchema = z.enum([
  /** Home Assistant module off or not connected (and no SwitchBot opener). */
  'ha_off',
  /** No opener and no ring entity chosen yet. */
  'not_configured',
  'ready',
]);

/** Snapshot ids name the image file: `<ms>-<16 random>` (no path parts). */
export const doorImageIdSchema = z.string().regex(/^\d{13}-[A-Za-z0-9_-]{16}$/);
export const doorImageParamsSchema = z.strictObject({ id: doorImageIdSchema });

export const doorRingSchema = z.strictObject({
  at: z.iso.datetime(),
  /** Snapshot of this ring, null without camera or when the camera failed. */
  imageId: doorImageIdSchema.nullable(),
  /** End of the wall window (at + DOOR_RING_WINDOW_MS). */
  until: z.iso.datetime(),
});

// GET /api/door -> doorStateSchema
export const doorStateSchema = z.strictObject({
  status: doorStatusSchema,
  /** The last ring while it is inside the ring window, else null. */
  ring: doorRingSchema.nullable(),
  lastRingAt: z.iso.datetime().nullable(),
  lastOpenAt: z.iso.datetime().nullable(),
  opener: z
    .strictObject({
      /** `ha`: HA entity; `switchbot`: SwitchBot Bot (cloud id). */
      kind: z.enum(['ha', 'switchbot']),
      entityId: z.union([doorOpenerEntitySchema, doorOpenerBotSchema]),
      label: z.string().max(200),
      available: z.boolean(),
    })
    .nullable(),
  camera: z.boolean(),
});
export type DoorState = z.infer<typeof doorStateSchema>;

/**
 * Who opened. `guest` is reserved for the M39 guest link; voice, automation, AI
 * and friend links have no source because they can never open.
 */
export const DOOR_SOURCES = ['phone', 'wall', 'guest'] as const;
export const doorSourceSchema = z.enum(DOOR_SOURCES);

export const doorEventKindSchema = z.enum([
  'ring',
  'open',
  /** Refused (wrong code, no permission, outside the window) or HA failed. */
  'open_failed',
  'arrival',
]);

export const doorEventSchema = z.strictObject({
  id: z.number().int(),
  at: z.iso.datetime(),
  kind: doorEventKindSchema,
  source: doorSourceSchema.nullable(),
  /** Wall device name for source `wall`. */
  device: z.string().max(60).nullable(),
  /** Short German reason for open_failed ("Falscher Code"). */
  reason: z.string().max(120).nullable(),
  imageId: doorImageIdSchema.nullable(),
});
export type DoorEvent = z.infer<typeof doorEventSchema>;

// GET /api/door/events -> last 50, newest first
export const DOOR_EVENTS_MAX = 50;
export const doorEventsResponseSchema = z.strictObject({
  events: z.array(doorEventSchema).max(DOOR_EVENTS_MAX),
});

// POST /api/door/open { confirm: true } (step-up) -> { ok, openedAt }
export const doorOpenRequestSchema = z.strictObject({ confirm: z.literal(true) });
export const doorOpenResponseSchema = z.strictObject({
  ok: z.literal(true),
  openedAt: z.iso.datetime(),
});

// GET /api/door/images/:id -> image/jpeg|png|webp (admin session only, never in the gateway)
// GET /api/door/camera -> fresh image from cameraEntity (admin session, not stored)

// ---- wall device ------------------------------------------------------------------------
// Cookie `hz_wall` (path /api/wall). GET /api/wall/door and GET /api/wall/door/image
// accept the device cookie (or an admin session); POST /api/wall/door/open only
// the device cookie of an allowed device.

export const wallDoorStateSchema = z.strictObject({
  /** The current ring (inside the window), else null. */
  ring: z
    .strictObject({
      at: z.iso.datetime(),
      until: z.iso.datetime(),
      image: z.boolean(),
    })
    .nullable(),
  /** This device may open (wall permission and an opener configured). */
  canOpen: z.boolean(),
});
export type WallDoorState = z.infer<typeof wallDoorStateSchema>;

/** The tablet sends a fresh TOTP code with every open (it never has a step-up session). */
export const wallDoorOpenRequestSchema = z.strictObject({
  confirm: z.literal(true),
  code: z.string().regex(/^\d{6}$/),
});

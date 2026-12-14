import {
  doorAndroidCheckSchema,
  doorAndroidInstallSchema,
  doorAndroidOkSchema,
  doorAndroidPickSchema,
  doorAndroidScreenSchema,
  doorAndroidStatusSchema,
  doorAnnounceEntitySchema,
  doorArrivalEntitySchema,
  doorCameraEntitySchema,
  doorEventsResponseSchema,
  doorOpenResponseSchema,
  doorOpenerEntitySchema,
  doorRingEntitySchema,
  doorSettingsSchema,
  doorStateSchema,
  wallDoorStateSchema,
  type DoorAndroidInput,
  type DoorAndroidStatus,
  type DoorEvent,
  type DoorSettings,
  type DoorState,
  type WallDoorState,
} from '@hz/shared';
import { api } from './api.js';
import { tr } from '../i18n/dict.js';
import { doorDict } from '../pages/door/i18n.js';

/** M31 Tür und Gegensprechanlage (module door, api/door.ts). */

export const doorKey = ['door', 'state'] as const;
export const doorEventsKey = ['door', 'events'] as const;
export const doorSettingsKey = ['door', 'settings'] as const;
export const wallDoorKey = ['wall', 'door'] as const;

export function fetchDoor(signal?: AbortSignal): Promise<DoorState> {
  return api('/api/door', { schema: doorStateSchema, signal });
}

export async function fetchDoorEvents(signal?: AbortSignal): Promise<DoorEvent[]> {
  return (await api('/api/door/events', { schema: doorEventsResponseSchema, signal })).events;
}

export function fetchDoorSettings(signal?: AbortSignal): Promise<DoorSettings> {
  return api('/api/door/settings', { schema: doorSettingsSchema, signal });
}

/** Opener, camera or a new wall permission: step-up (api() asks and retries). */
export function saveDoorSettings(body: DoorSettings): Promise<DoorSettings> {
  return api('/api/door/settings', { method: 'PUT', body, schema: doorSettingsSchema });
}

/** Always with step-up (api() asks for the code and retries once). */
export async function openDoor(): Promise<string> {
  const r = await api('/api/door/open', {
    method: 'POST',
    body: { confirm: true },
    schema: doorOpenResponseSchema,
  });
  return r.openedAt;
}

export function doorImageUrl(id: string): string {
  return `/api/door/images/${encodeURIComponent(id)}`;
}

/** A fresh image of the camera; `n` busts the browser cache (the core sends no-store anyway). */
export function doorCameraUrl(n: number): string {
  return `/api/door/camera?n=${n}`;
}

// ---- virtual Android (setup screen) ------------------------------------------------------

export const doorAndroidKey = ['door', 'android'] as const;

export function fetchDoorAndroid(signal?: AbortSignal): Promise<DoorAndroidStatus> {
  return api('/api/door/android', { schema: doorAndroidStatusSchema, signal });
}

/** Screenshot as a data URL plus its size (step-up: api() asks for the code). */
export async function fetchAndroidScreen(
  signal?: AbortSignal,
): Promise<{ src: string; width: number; height: number }> {
  const r = await api('/api/door/android/screen', { schema: doorAndroidScreenSchema, signal });
  return { src: `data:image/png;base64,${r.image}`, width: r.width, height: r.height };
}

export async function androidInput(input: DoorAndroidInput): Promise<void> {
  await api('/api/door/android/input', {
    method: 'POST',
    body: input,
    schema: doorAndroidOkSchema,
  });
}

export async function androidLaunch(): Promise<void> {
  await api('/api/door/android/launch', {
    method: 'POST',
    body: { confirm: true },
    schema: doorAndroidOkSchema,
  });
}

export async function androidCheck(): Promise<boolean> {
  return (
    await api('/api/door/android/check', {
      method: 'POST',
      body: { confirm: true },
      schema: doorAndroidCheckSchema,
    })
  ).found;
}

export async function androidPick(x: number, y: number): Promise<string | null> {
  return (
    await api('/api/door/android/pick', {
      method: 'POST',
      body: { x, y },
      schema: doorAndroidPickSchema,
    })
  ).button;
}

export async function androidInstall(
  file: File,
): Promise<{ package: string | null; adopted: boolean }> {
  const r = await api('/api/door/android/apk', {
    method: 'POST',
    raw: { data: file, contentType: 'application/octet-stream' },
    schema: doorAndroidInstallSchema,
  });
  return { package: r.package, adopted: r.adopted };
}

// ---- wall device ---------------------------------------------------------------------

/** 404 module_disabled: the wall shows no door tile and stops asking. */
export function fetchWallDoor(signal?: AbortSignal): Promise<WallDoorState> {
  return api('/api/wall/door', {
    schema: wallDoorStateSchema,
    signal,
    quiet401: true,
    stepUp: false,
  });
}

/** Opening from the tablet: a fresh code every time (it never has a step-up session). */
export async function openDoorFromWall(code: string): Promise<void> {
  await api('/api/wall/door/open', {
    method: 'POST',
    body: { confirm: true, code },
    schema: doorOpenResponseSchema,
    quiet401: true,
    stepUp: false,
  });
}

export function wallDoorImageUrl(at: string): string {
  return `/api/wall/door/image?at=${encodeURIComponent(at)}`;
}

// ---- texts and checks ------------------------------------------------------------------

const t = tr(doorDict);

/** Error texts are getters: they follow the current language. */
export const DOOR_ENTITY_CHECKS = {
  ringEntity: {
    schema: doorRingEntitySchema,
    get error() {
      return t('errRing');
    },
  },
  openerEntity: {
    schema: doorOpenerEntitySchema,
    get error() {
      return t('errOpener');
    },
  },
  cameraEntity: {
    schema: doorCameraEntitySchema,
    get error() {
      return t('errCamera');
    },
  },
  announceEntity: {
    schema: doorAnnounceEntitySchema,
    get error() {
      return t('errAnnounce');
    },
  },
  arrivalEntity: {
    schema: doorArrivalEntitySchema,
    get error() {
      return t('errArrival');
    },
  },
} as const;

export type DoorEntityField = keyof typeof DOOR_ENTITY_CHECKS;

/** Error text for an entity field, or null (empty is fine: off). */
export function doorEntityError(field: DoorEntityField, value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  return DOOR_ENTITY_CHECKS[field].schema.safeParse(v).success
    ? null
    : DOOR_ENTITY_CHECKS[field].error;
}

/** "Geklingelt", "Geöffnet (Handy)", "Öffnen abgelehnt (Wand: Tablet Flur)". */
export function doorEventTitle(e: DoorEvent): string {
  const where =
    e.source === 'wall'
      ? e.device
        ? t('srcWallDevice', { device: e.device })
        : t('srcWall')
      : e.source === 'phone'
        ? t('srcPhone')
        : e.source === 'guest'
          ? t('srcGuest')
          : null;
  switch (e.kind) {
    case 'ring':
      return t('evRing');
    case 'arrival':
      return t('evArrival');
    case 'open':
      return where ? t('evOpenWhere', { where }) : t('evOpen');
    case 'open_failed':
      return where ? t('evOpenFailedWhere', { where }) : t('evOpenFailed');
  }
}

export function doorEventStatus(e: DoorEvent): 'ok' | 'warn' | 'crit' | 'off' {
  switch (e.kind) {
    case 'ring':
      return 'warn';
    case 'open':
      return 'ok';
    case 'open_failed':
      return 'crit';
    case 'arrival':
      return 'off';
  }
}

/** Seconds left in the ring window, at least 0. */
export function secondsLeft(until: string, now: Date): number {
  return Math.max(0, Math.ceil((Date.parse(until) - now.getTime()) / 1000));
}

import {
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
  type DoorEvent,
  type DoorSettings,
  type DoorState,
  type WallDoorState,
} from '@hz/shared';
import { api } from './api.js';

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

export const DOOR_ENTITY_CHECKS = {
  ringEntity: {
    schema: doorRingEntitySchema,
    error: 'Nur event.… oder binary_sensor.…, z. B. event.klingel.',
  },
  openerEntity: {
    schema: doorOpenerEntitySchema,
    error: 'Nur lock.…, button.…, switch.… oder script.…',
  },
  cameraEntity: { schema: doorCameraEntitySchema, error: 'Nur camera.…' },
  announceEntity: {
    schema: doorAnnounceEntitySchema,
    error: 'Nur input_text.…, z. B. input_text.tuer_ansage.',
  },
  arrivalEntity: {
    schema: doorArrivalEntitySchema,
    error: 'Nur person.… oder device_tracker.…',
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
      ? `Wand${e.device ? `: ${e.device}` : ''}`
      : e.source === 'phone'
        ? 'Handy'
        : e.source === 'guest'
          ? 'Gast'
          : null;
  switch (e.kind) {
    case 'ring':
      return 'Geklingelt';
    case 'arrival':
      return 'Angekommen, „Tür öffnen?“ gesendet';
    case 'open':
      return where ? `Geöffnet (${where})` : 'Geöffnet';
    case 'open_failed':
      return where ? `Öffnen abgelehnt (${where})` : 'Öffnen abgelehnt';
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

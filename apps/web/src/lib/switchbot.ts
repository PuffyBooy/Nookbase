import {
  SWITCHBOT_COMMAND_LABEL,
  SWITCHBOT_ERROR_TEXT,
  switchbotCommandResultSchema,
  switchbotEventsResponseSchema,
  switchbotHaLockSchema,
  switchbotSettingsSchema,
  switchbotStateSchema,
  type SwitchbotCommand,
  type SwitchbotDevice,
  type SwitchbotDeviceRef,
  type SwitchbotError,
  type SwitchbotEvent,
  type SwitchbotSettings,
  type SwitchbotSettingsUpdate,
  type SwitchbotState,
} from '@hz/shared';
import { api } from './api.js';
import { formatNumber, formatTemp } from './format.js';

/** SwitchBot (module switchbot, api/switchbot.ts). */

export const switchbotKey = ['switchbot', 'state'] as const;
export const switchbotEventsKey = ['switchbot', 'events'] as const;
export const switchbotSettingsKey = ['switchbot', 'settings'] as const;

export function fetchSwitchbot(signal?: AbortSignal): Promise<SwitchbotState> {
  return api('/api/switchbot', { schema: switchbotStateSchema, signal });
}

export function refreshSwitchbot(): Promise<SwitchbotState> {
  return api('/api/switchbot/refresh', { method: 'POST', schema: switchbotStateSchema });
}

export async function fetchSwitchbotEvents(signal?: AbortSignal): Promise<SwitchbotEvent[]> {
  return (await api('/api/switchbot/events', { schema: switchbotEventsResponseSchema, signal }))
    .events;
}

export function fetchSwitchbotSettings(signal?: AbortSignal): Promise<SwitchbotSettings> {
  return api('/api/switchbot/settings', { schema: switchbotSettingsSchema, signal });
}

/** Always step-up (api() asks for the code and retries once). */
export function saveSwitchbotSettings(body: SwitchbotSettingsUpdate): Promise<SwitchbotSettings> {
  return api('/api/switchbot/settings', { method: 'PUT', body, schema: switchbotSettingsSchema });
}

export function clearSwitchbotCredentials(): Promise<SwitchbotSettings> {
  return api('/api/switchbot/settings/credentials', {
    method: 'DELETE',
    schema: switchbotSettingsSchema,
  });
}

/** Unlock goes with confirm and step-up (api() asks for the code); the rest without. */
export async function sendSwitchbotCommand(
  d: Pick<SwitchbotDevice, 'source' | 'id'>,
  command: SwitchbotCommand,
): Promise<SwitchbotDevice> {
  const r = await api(`/api/switchbot/devices/${d.source}/${encodeURIComponent(d.id)}/command`, {
    method: 'POST',
    body: command === 'unlock' ? { command, confirm: true } : { command },
    schema: switchbotCommandResultSchema,
  });
  return r.device;
}

// ---- texts ------------------------------------------------------------------------------

export function switchbotErrorText(e: SwitchbotError | null): string {
  return e === null ? '' : SWITCHBOT_ERROR_TEXT[e];
}

export function commandLabel(c: SwitchbotCommand): string {
  return SWITCHBOT_COMMAND_LABEL[c];
}

export function lockLabel(d: SwitchbotDevice): string {
  if (!d.online) return 'offline';
  switch (d.lock?.state) {
    case 'locked':
      return 'zugesperrt';
    case 'unlocked':
      return 'offen';
    case 'jammed':
      return 'blockiert';
    case 'moving':
      return 'bewegt sich';
    default:
      return 'unbekannt';
  }
}

/** Status dot of a device: locked ok, unlocked warn, jammed crit, offline off. */
export function deviceStatus(d: SwitchbotDevice): 'ok' | 'warn' | 'crit' | 'off' {
  if (!d.online) return 'off';
  if (d.lock) {
    if (d.lock.state === 'locked') return 'ok';
    if (d.lock.state === 'jammed') return 'crit';
    return 'warn';
  }
  if (d.battery !== null && d.battery <= 15) return 'warn';
  return 'ok';
}

/** One line with the readings ("21,4 °C · 47 % · CO₂ 812 ppm · Akku 87 %"). */
export function deviceSummary(d: SwitchbotDevice): string {
  const parts: string[] = [];
  if (d.lock) {
    parts.push(lockLabel(d));
    if (d.lock.door) parts.push(d.lock.door === 'open' ? 'Tür offen' : 'Tür zu');
  }
  if (d.power) parts.push(d.power === 'on' ? 'ein' : 'aus');
  if (d.position !== null) {
    parts.push(d.position <= 5 ? 'offen' : d.position >= 95 ? 'geschlossen' : `${d.position} % zu`);
  }
  if (d.temperature !== null) parts.push(formatTemp(d.temperature));
  if (d.humidity !== null) parts.push(`${d.humidity} % Luftfeuchte`);
  if (d.co2 !== null) parts.push(`CO₂ ${formatNumber(d.co2, 0)} ppm`);
  if (d.contact) parts.push(d.contact === 'open' ? 'offen' : 'geschlossen');
  if (d.motion !== null) parts.push(d.motion ? 'Bewegung' : 'keine Bewegung');
  if (d.watts !== null) parts.push(`${formatNumber(d.watts, 1)} W`);
  if (d.battery !== null) parts.push(`Akku ${d.battery} %`);
  if (!d.online && !d.lock) parts.unshift('offline');
  return parts.join(' · ');
}

export function eventTitle(e: SwitchbotEvent): string {
  const who = e.by === 'guest' ? ' (Gast-Link)' : e.by === 'outside' ? '' : '';
  const dev = e.device ?? 'Gerät';
  switch (e.kind) {
    case 'unlock':
      return `${dev} aufgesperrt${who}`;
    case 'lock':
      return `${dev} zugesperrt${who}`;
    case 'unlock_failed':
      return `${dev}: Aufsperren fehlgeschlagen${who}`;
    case 'command':
      return `${dev}: ${e.command ? commandLabel(e.command) : 'Befehl'}`;
    case 'command_failed':
      return `${dev}: ${e.command ? commandLabel(e.command) : 'Befehl'} fehlgeschlagen`;
    case 'unlocked_outside':
      return `${dev} aufgesperrt (am Schloss oder in der App)`;
    case 'jammed':
      return `${dev} blockiert`;
  }
}

export function eventStatus(e: SwitchbotEvent): 'ok' | 'warn' | 'crit' | 'off' {
  switch (e.kind) {
    case 'unlock':
    case 'unlocked_outside':
      return 'warn';
    case 'unlock_failed':
    case 'command_failed':
    case 'jammed':
      return 'crit';
    case 'lock':
      return 'ok';
    case 'command':
      return 'off';
  }
}

export function refKey(r: SwitchbotDeviceRef | Pick<SwitchbotDevice, 'source' | 'id'>): string {
  return `${r.source}:${r.id}`;
}

/** "lock.wohnungstuer, lock.keller" -> checked list, or an error text. */
export function parseHaLocks(text: string): { locks: string[]; error: string | null } {
  const locks = [
    ...new Set(
      text
        .split(/[\s,]+/)
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
  if (locks.length > 10) return { locks, error: 'Höchstens 10 Schlösser.' };
  const bad = locks.find((l) => !switchbotHaLockSchema.safeParse(l).success);
  return bad
    ? { locks, error: `Nur lock.… Entitäten, z. B. lock.wohnungstuer („${bad.slice(0, 40)}“).` }
    : { locks, error: null };
}

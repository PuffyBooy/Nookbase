import {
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
import { tr } from '../i18n/dict.js';
import { switchbotDict } from '../pages/switchbot/i18n.js';

const t = tr(switchbotDict);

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
  return e === null ? '' : t(`err_${e}`);
}

export function commandLabel(c: SwitchbotCommand): string {
  return t(`cmd_${c}`);
}

export function lockLabel(d: SwitchbotDevice): string {
  if (!d.online) return t('offline');
  switch (d.lock?.state) {
    case 'locked':
      return t('lockLocked');
    case 'unlocked':
      return t('lockUnlocked');
    case 'jammed':
      return t('lockJammed');
    case 'moving':
      return t('lockMoving');
    default:
      return t('lockUnknown');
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
    if (d.lock.door) parts.push(t(d.lock.door === 'open' ? 'doorOpen' : 'doorClosed'));
  }
  if (d.power) parts.push(t(d.power === 'on' ? 'on' : 'off'));
  if (d.position !== null) {
    parts.push(
      d.position <= 5
        ? t('posOpen')
        : d.position >= 95
          ? t('posClosed')
          : t('posPart', { n: d.position }),
    );
  }
  if (d.temperature !== null) parts.push(formatTemp(d.temperature));
  if (d.humidity !== null) parts.push(t('humidity', { n: d.humidity }));
  if (d.co2 !== null) parts.push(t('co2', { n: formatNumber(d.co2, 0) }));
  if (d.contact) parts.push(t(d.contact === 'open' ? 'contactOpen' : 'contactClosed'));
  if (d.motion !== null) parts.push(t(d.motion ? 'motion' : 'noMotion'));
  if (d.watts !== null) parts.push(`${formatNumber(d.watts, 1)} W`);
  if (d.battery !== null) parts.push(t('battery', { n: d.battery }));
  if (!d.online && !d.lock) parts.unshift(t('offline'));
  return parts.join(' · ');
}

export function eventTitle(e: SwitchbotEvent): string {
  const who = e.by === 'guest' ? t('byGuest') : '';
  const dev = e.device ?? t('device');
  const cmd = e.command ? commandLabel(e.command) : t('command');
  switch (e.kind) {
    case 'unlock':
      return t('evUnlock', { dev, who });
    case 'lock':
      return t('evLock', { dev, who });
    case 'unlock_failed':
      return t('evUnlockFailed', { dev, who });
    case 'command':
      return t('evCommand', { dev, cmd });
    case 'command_failed':
      return t('evCommandFailed', { dev, cmd });
    case 'unlocked_outside':
      return t('evOutside', { dev });
    case 'jammed':
      return t('evJammed', { dev });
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
  if (locks.length > 10) return { locks, error: t('errHaMax') };
  const bad = locks.find((l) => !switchbotHaLockSchema.safeParse(l).success);
  return bad ? { locks, error: t('errHaOnly', { bad: bad.slice(0, 40) }) } : { locks, error: null };
}

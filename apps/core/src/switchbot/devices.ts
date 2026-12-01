import { z } from 'zod';
import {
  SWITCHBOT_COMMANDS,
  SWITCHBOT_MAX_DEVICES,
  type SwitchbotCommand,
  type SwitchbotDevice,
  type SwitchbotKind,
  type SwitchbotLockState,
} from '@hz/shared';
import type { SwitchbotRawCommand } from './client.js';

/** One physical device of the cloud list (IR remotes are left out). */
export interface CloudDevice {
  id: string;
  name: string;
  type: string;
  cloud: boolean;
}

const entrySchema = z.object({
  deviceId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  deviceName: z.string().max(200).catch(''),
  deviceType: z.string().max(60).catch(''),
  enableCloudService: z.boolean().catch(true),
});
const listSchema = z.object({ deviceList: z.array(z.unknown()).catch([]) });

/** Parses GET /v1.1/devices; entries with a bad id are dropped, the list is capped. */
export function parseDeviceList(body: unknown): CloudDevice[] {
  const p = listSchema.safeParse(body);
  if (!p.success) return [];
  const out: CloudDevice[] = [];
  for (const raw of p.data.deviceList) {
    const d = entrySchema.safeParse(raw);
    if (!d.success) continue;
    out.push({
      id: d.data.deviceId,
      name: (d.data.deviceName.trim() || d.data.deviceType || d.data.deviceId).slice(0, 100),
      type: (d.data.deviceType || 'Unbekannt').slice(0, 60),
      cloud: d.data.enableCloudService,
    });
    if (out.length >= SWITCHBOT_MAX_DEVICES) break;
  }
  return out;
}

/** SwitchBot deviceType to a kind (unknown types are `other`, without commands). */
export function kindOf(type: string): SwitchbotKind {
  const t = type.toLowerCase();
  if (t.startsWith('smart lock')) return 'lock';
  if (t === 'bot') return 'bot';
  if (t.startsWith('curtain') || t.startsWith('roller shade')) return 'curtain';
  if (t.startsWith('blind tilt')) return 'blind';
  if (t.startsWith('plug') || t === 'relay switch 1pm' || t === 'relay switch 1') return 'plug';
  if (t.includes('bulb') || t.includes('light')) return 'light';
  if (
    t.startsWith('meter') ||
    t === 'woiosensor' ||
    t.startsWith('contact sensor') ||
    t.startsWith('motion sensor') ||
    t.startsWith('water detector') ||
    t === 'hub 2'
  ) {
    return 'sensor';
  }
  if (t.startsWith('hub')) return 'hub';
  return 'other';
}

/** Shared command -> the string the cloud expects for this kind, or null (not allowed). */
export function rawCommand(kind: SwitchbotKind, cmd: SwitchbotCommand): SwitchbotRawCommand | null {
  if (!SWITCHBOT_COMMANDS[kind].includes(cmd)) return null;
  switch (cmd) {
    case 'lock':
    case 'unlock':
    case 'press':
    case 'turnOn':
    case 'turnOff':
    case 'pause':
      return cmd;
    // Curtain: turnOn opens, turnOff closes. Blind Tilt has its own commands.
    case 'open':
      return kind === 'blind' ? 'fullyOpen' : 'turnOn';
    case 'close':
      return kind === 'blind' ? 'closeDown' : 'turnOff';
  }
}

const num = z.number().finite();
const statusSchema = z.object({
  battery: num.int().min(0).max(100).optional().catch(undefined),
  lockState: z.string().max(30).optional().catch(undefined),
  doorState: z.string().max(30).optional().catch(undefined),
  power: z.string().max(10).optional().catch(undefined),
  slidePosition: num.int().min(0).max(100).optional().catch(undefined),
  temperature: num.min(-60).max(120).optional().catch(undefined),
  humidity: num.int().min(0).max(100).optional().catch(undefined),
  CO2: num.int().min(0).max(20_000).optional().catch(undefined),
  openState: z.string().max(30).optional().catch(undefined),
  moveDetected: z.boolean().optional().catch(undefined),
  weight: num.min(0).max(100_000).optional().catch(undefined),
  onlineStatus: z.string().max(20).optional().catch(undefined),
});

export type CloudStatus = Pick<
  SwitchbotDevice,
  | 'battery'
  | 'lock'
  | 'power'
  | 'position'
  | 'temperature'
  | 'humidity'
  | 'co2'
  | 'contact'
  | 'motion'
  | 'watts'
> & { online: boolean };

export const EMPTY_STATUS: CloudStatus = {
  online: false,
  battery: null,
  lock: null,
  power: null,
  position: null,
  temperature: null,
  humidity: null,
  co2: null,
  contact: null,
  motion: null,
  watts: null,
};

export function lockStateOf(raw: string | undefined | null): SwitchbotLockState {
  switch ((raw ?? '').toLowerCase()) {
    case 'locked':
      return 'locked';
    // Lock Pro / Ultra report "unlatch" after pulling the latch.
    case 'unlocked':
    case 'unlatch':
    case 'open':
      return 'unlocked';
    case 'jammed':
      return 'jammed';
    case 'locking':
    case 'unlocking':
    case 'opening':
      return 'moving';
    default:
      return 'unknown';
  }
}

/** GET /v1.1/devices/:id/status to the view fields (anything unknown stays null). */
export function parseStatus(kind: SwitchbotKind, body: unknown): CloudStatus {
  const p = statusSchema.safeParse(body ?? {});
  if (!p.success) return { ...EMPTY_STATUS };
  const s = p.data;
  const door = (s.doorState ?? '').toLowerCase();
  const contact = (s.openState ?? '').toLowerCase();
  const power = (s.power ?? '').toLowerCase();
  return {
    online: (s.onlineStatus ?? 'online').toLowerCase() !== 'offline',
    battery: s.battery ?? null,
    lock:
      kind === 'lock'
        ? {
            state: lockStateOf(s.lockState),
            door:
              door === 'opened' || door === 'open'
                ? 'open'
                : door === 'closed' || door === 'close'
                  ? 'closed'
                  : null,
          }
        : null,
    power: power === 'on' ? 'on' : power === 'off' ? 'off' : null,
    position: s.slidePosition ?? null,
    temperature: s.temperature ?? null,
    humidity: s.humidity ?? null,
    co2: s.CO2 ?? null,
    contact:
      contact === 'open' || contact === 'timeoutnotclose'
        ? 'open'
        : contact === 'close' || contact === 'closed'
          ? 'closed'
          : null,
    motion: s.moveDetected ?? null,
    watts: s.weight ?? null,
  };
}

/** HA lock entity state to a lock state. */
export function haLockState(state: string | null): SwitchbotLockState {
  return lockStateOf(state);
}

import type { SwitchbotTransport, SwitchbotTransportRequest } from '../src/switchbot/client.js';
import { switchbotSign } from '../src/switchbot/client.js';
import type { DoorSettings, Modules } from '@hz/shared';
import { stepUp } from './agent-helpers.js';
import { closeDoor, withDoor, type DoorSetup } from './door-helpers.js';

/** Sentinels: must never show up in responses, errors, logs or the audit log. */
// Built from parts so secret scanners do not flag the test sentinels.
export const SB_TOKEN = ['sentinel', 'sb', 'aaaaaaaaaaaaaaaa'].join('-');
export const SB_SECRET = ['sentinel', 'sb', 'bbbbbbbb'].join('-');
/** Something a hostile or broken cloud might put in a body. */
export const REMOTE_SENTINEL = 'REMOTE-BODY-SENTINEL-7781';

export const LOCK = 'C271111EC0AB';
export const BOT = 'C271111EC0AC';
export const PLUG = 'C271111EC0AD';
export const METER = 'C271111EC0AE';
export const HA_LOCK = 'lock.wohnungstuer_sb';

/**
 * A fake SwitchBot cloud: checks every signature, records requests, applies lock and
 * power commands to its status map. `fail` makes the next requests answer with it.
 */
export class FakeCloud {
  readonly requests: SwitchbotTransportRequest[] = [];
  badSignatures = 0;
  fail: { status: number; body: string } | null = null;
  readonly devices: Record<string, unknown>[] = [
    {
      deviceId: LOCK,
      deviceName: 'Wohnungstür',
      deviceType: 'Smart Lock Pro',
      enableCloudService: true,
      hubDeviceId: 'X',
    },
    { deviceId: BOT, deviceName: 'Kaffee', deviceType: 'Bot', enableCloudService: true },
    { deviceId: PLUG, deviceName: 'Lampe', deviceType: 'Plug Mini (EU)', enableCloudService: true },
    { deviceId: METER, deviceName: 'Bad', deviceType: 'Meter', enableCloudService: true },
    // Bad id: dropped.
    { deviceId: '../../etc', deviceName: 'Böse', deviceType: 'Bot' },
  ];
  readonly status: Record<string, Record<string, unknown>> = {
    [LOCK]: { lockState: 'locked', doorState: 'closed', battery: 90 },
    [BOT]: { power: 'off', battery: 50 },
    [PLUG]: { power: 'on', weight: 12.5 },
    [METER]: { temperature: 22.5, humidity: 51, battery: 80 },
  };

  commands(): { id: string; command: string }[] {
    return this.requests
      .filter((r) => r.method === 'POST')
      .map((r) => ({
        id: /devices\/([^/]+)\/commands/.exec(r.path)?.[1] ?? '',
        command: (JSON.parse(r.body ?? '{}') as { command: string }).command,
      }));
  }

  readonly transport: SwitchbotTransport = async (req) => {
    this.requests.push(req);
    const h = req.headers;
    if (
      h.authorization !== SB_TOKEN ||
      h.sign !== switchbotSign(SB_TOKEN, SB_SECRET, h.t ?? '', h.nonce ?? '')
    ) {
      this.badSignatures++;
      return { status: 401, body: `{"message":"Unauthorized ${REMOTE_SENTINEL}"}` };
    }
    if (this.fail) return this.fail;
    const ok = (body: unknown) => ({
      status: 200,
      body: JSON.stringify({ statusCode: 100, message: 'success', body }),
    });
    if (req.path === '/v1.1/devices') {
      return ok({
        deviceList: this.devices,
        infraredRemoteList: [{ deviceId: '02-1', deviceName: 'TV', remoteType: 'TV' }],
      });
    }
    const m = /^\/v1\.1\/devices\/([^/]+)\/(status|commands)$/.exec(req.path);
    const st = m ? this.status[decodeURIComponent(m[1] ?? '')] : undefined;
    if (!m || !st) return ok({});
    if (m[2] === 'status') return ok({ deviceId: m[1], ...st });
    const cmd = (JSON.parse(req.body ?? '{}') as { command?: string }).command;
    if (cmd === 'lock') st.lockState = 'locked';
    if (cmd === 'unlock') st.lockState = 'unlocked';
    if (cmd === 'turnOn') st.power = 'on';
    if (cmd === 'turnOff') st.power = 'off';
    return ok({});
  };
}

export interface SbSetup extends DoorSetup {
  cloud: FakeCloud;
}

/**
 * Door setup (fake HA with a lock that has OPEN, mock push, one phone) plus module
 * switchbot on and a fake SwitchBot cloud. `creds: true` stores token and secret.
 */
export async function withSwitchbot(
  opts: {
    modules?: Partial<Modules>;
    creds?: boolean;
    door?: DoorSettings;
    captureLogs?: boolean;
  } = {},
): Promise<SbSetup> {
  const cloud = new FakeCloud();
  const d = await withDoor({
    modules: { switchbot: true, ...opts.modules },
    features: { switchbot: { transport: cloud.transport, nonce: () => 'nonce-1' } },
    ...(opts.door ? { settings: opts.door } : {}),
    ...(opts.captureLogs ? { captureLogs: true } : {}),
  });
  const s: SbSetup = { ...d, cloud };
  if (opts.creds !== false) {
    await stepUp(s.t, s.secret, s.cookie);
    const res = await s.req('PUT', '/api/switchbot/settings', {
      token: SB_TOKEN,
      secret: SB_SECRET,
    });
    if (res.statusCode !== 200) throw new Error(`switchbot settings ${res.statusCode} ${res.body}`);
    await sb(s).poll(true);
  }
  return s;
}

export const sb = (s: DoorSetup) => s.t.app.hzCore.features.switchbot.service;

export const closeSwitchbot = (s: SbSetup | undefined): Promise<void> => closeDoor(s);

export function command(s: DoorSetup, source: string, id: string, payload: unknown) {
  return s.req('POST', `/api/switchbot/devices/${source}/${id}/command`, payload);
}

import type { SwitchbotTransport } from './client.js';

/**
 * HZ_DEMO=1 only (screenshots, e2e): an in-memory SwitchBot cloud with a few devices.
 * Never used in production; the real transport talks to api.switch-bot.com.
 */
export function demoSwitchbotTransport(): SwitchbotTransport {
  const devices = [
    { deviceId: 'D0A1B2C3D401', deviceName: 'Wohnungstür', deviceType: 'Smart Lock Pro' },
    { deviceId: 'D0A1B2C3D402', deviceName: 'Kaffeemaschine', deviceType: 'Bot' },
    { deviceId: 'D0A1B2C3D403', deviceName: 'Vorhang Wohnzimmer', deviceType: 'Curtain3' },
    { deviceId: 'D0A1B2C3D404', deviceName: 'Schlafzimmer', deviceType: 'Meter Pro(CO2)' },
    { deviceId: 'D0A1B2C3D405', deviceName: 'Stehlampe', deviceType: 'Plug Mini (EU)' },
    { deviceId: 'D0A1B2C3D406', deviceName: 'Balkontür', deviceType: 'Contact Sensor' },
    { deviceId: 'D0A1B2C3D407', deviceName: 'Hub Flur', deviceType: 'Hub 2' },
  ];
  const status: Record<string, Record<string, unknown>> = {
    D0A1B2C3D401: { lockState: 'locked', doorState: 'closed', battery: 87 },
    D0A1B2C3D402: { power: 'off', battery: 64 },
    D0A1B2C3D403: { slidePosition: 0, moving: false, battery: 92 },
    D0A1B2C3D404: { temperature: 21.4, humidity: 47, CO2: 812, battery: 100 },
    D0A1B2C3D405: { power: 'on', weight: 38.5 },
    D0A1B2C3D406: { openState: 'close', moveDetected: false, battery: 78 },
    D0A1B2C3D407: { temperature: 22.1, humidity: 44 },
  };
  const ok = (body: unknown): { status: number; body: string } => ({
    status: 200,
    body: JSON.stringify({ statusCode: 100, message: 'success', body }),
  });
  return async (req) => {
    if (req.path === '/v1.1/devices') return ok({ deviceList: devices, infraredRemoteList: [] });
    const m = /^\/v1\.1\/devices\/([A-Za-z0-9-]+)\/(status|commands)$/.exec(req.path);
    const s = m ? status[m[1] ?? ''] : undefined;
    if (!m || !s) return ok({});
    if (m[2] === 'status') return ok({ ...s });
    const cmd = (JSON.parse(req.body ?? '{}') as { command?: string }).command;
    if (cmd === 'lock') s.lockState = 'locked';
    if (cmd === 'unlock') s.lockState = 'unlocked';
    if (cmd === 'turnOn') {
      if ('slidePosition' in s) s.slidePosition = 0;
      else s.power = 'on';
    }
    if (cmd === 'turnOff') {
      if ('slidePosition' in s) s.slidePosition = 100;
      else s.power = 'off';
    }
    return ok({});
  };
}

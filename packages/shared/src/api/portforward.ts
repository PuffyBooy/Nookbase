import { z } from 'zod';

/**
 * M32 Automatische Portfreigabe (docs/M32-PORTFREIGABE-PLAN.md). The hub opens port
 * mappings on the FRITZ!Box (TR-064, the M14 connection) for game servers only:
 * open while a game runs (or sleeps), closed on stop, delete, move and by the
 * reconcile on core start. Routes below /api/portforward belong to the module
 * `fritzbox`; every route needs the admin session, approvals need step-up.
 */

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

export const portForwardProtoSchema = z.enum(['tcp', 'udp']);
export type PortForwardProto = z.infer<typeof portForwardProtoSchema>;

/** Ports below this are never forwarded (SSH, HTTP(S), DNS …). */
export const PORTFORWARD_MIN_PORT = 1024;

/**
 * Hard deny list: ports of the hub itself (core, share gateway, dev servers),
 * Tailscale and the FRITZ!Box's own TR-064. Checked right before every
 * AddPortMapping, whatever the game says. The core also denies its configured
 * HZ_PORT.
 */
export const PORTFORWARD_DENY: readonly {
  port: number;
  proto: PortForwardProto | 'both';
  what: string;
}[] = [
  { port: 8080, proto: 'both', what: 'Core der Zentrale' },
  { port: 8090, proto: 'both', what: 'Share-Gateway' },
  { port: 41641, proto: 'both', what: 'Tailscale' },
  { port: 3478, proto: 'both', what: 'STUN (Tailscale)' },
  { port: 49000, proto: 'both', what: 'FRITZ!Box TR-064' },
  { port: 49443, proto: 'both', what: 'FRITZ!Box TR-064 (TLS)' },
  { port: 5173, proto: 'both', what: 'Web-Entwicklung' },
  { port: 4173, proto: 'both', what: 'Web-Vorschau' },
];

/** Why a port must never be forwarded, or null. `extra`: further denied ports (HZ_PORT). */
export function portForwardDenied(
  port: number,
  proto: PortForwardProto,
  extra: readonly number[] = [],
): string | null {
  if (!Number.isInteger(port) || port < PORTFORWARD_MIN_PORT || port > 65535) {
    return 'Systemport';
  }
  if (extra.includes(port)) return 'Core der Zentrale';
  const hit = PORTFORWARD_DENY.find(
    (d) => d.port === port && (d.proto === 'both' || d.proto === proto),
  );
  return hit ? hit.what : null;
}

/** Lease of a mapping in seconds; renewed after PORTFORWARD_RENEW_S. */
export const PORTFORWARD_LEASE_S = 3600;
export const PORTFORWARD_RENEW_S = 20 * 60;
/** At most this many entries are read from the box. */
export const PORTFORWARD_MAX_ENTRIES = 256;

const octet = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_RE = new RegExp(`^${octet}\\.${octet}\\.${octet}\\.${octet}$`);

/** Private IPv4 of a LAN host (10/8, 172.16/12, 192.168/16), not network or broadcast. */
export function isPrivateLanIpv4(ip: string): boolean {
  if (!IPV4_RE.test(ip)) return false;
  const [a, b, , d] = ip.split('.').map(Number) as [number, number, number, number];
  if (d === 0 || d === 255) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export const lanIpSchema = z
  .string()
  .max(15)
  .refine(isPrivateLanIpv4, { message: 'Private IPv4-Adresse im Heimnetz, z. B. 192.168.178.20' });

/** One entry of the box's port mapping table. */
export const portForwardMappingSchema = z.strictObject({
  proto: portForwardProtoSchema,
  externalPort: z.number().int().min(1).max(65535),
  internalPort: z.number().int().min(1).max(65535),
  internalClient: z.string().max(45),
  enabled: z.boolean(),
  description: z.string().max(80),
  /** Seconds; 0 = permanent; null = unknown. */
  leaseS: z.number().int().min(0).nullable(),
  /** `zentrale`: created by the hub (can be closed here); `unknown`: read only. */
  owner: z.enum(['zentrale', 'unknown']),
  gameId: idSchema.nullable(),
  gameName: z.string().max(64).nullable(),
});
export type PortForwardMapping = z.infer<typeof portForwardMappingSchema>;

export const PORTFORWARD_GAME_STATES = [
  'open',
  'closed',
  'off',
  'needs_approval',
  'not_eligible',
  'conflict',
  'error',
] as const;

export const portForwardGameSchema = z.strictObject({
  gameId: idSchema,
  name: z.string().max(64),
  serverId: idSchema,
  serverName: z.string().max(64),
  ports: z.array(z.strictObject({ port: z.number().int(), proto: portForwardProtoSchema })),
  /** Forwarding is switched on for this game. */
  enabled: z.boolean(),
  /** The admin confirmed this server and these ports (step-up). */
  approved: z.boolean(),
  state: z.enum(PORTFORWARD_GAME_STATES),
  /** German reason for not_eligible / needs_approval / conflict / error. */
  reason: z.string().max(200).nullable(),
});
export type PortForwardGame = z.infer<typeof portForwardGameSchema>;

export const portForwardServerSchema = z.strictObject({
  serverId: idSchema,
  name: z.string().max(64),
  /** M12 network is `home`: only those can be targets. */
  home: z.boolean(),
  lanIp: z.string().max(15).nullable(),
  /** IP of a FRITZ!Box device with the server's name, if any. */
  suggestion: z.string().max(15).nullable(),
});
export type PortForwardServer = z.infer<typeof portForwardServerSchema>;

export const portForwardCheckSchema = z.strictObject({
  at: z.iso.datetime(),
  /** Box reachable and the mapping table readable. */
  readable: z.boolean(),
  servers: z.array(
    z.strictObject({
      serverId: idSchema,
      name: z.string().max(64),
      result: z.enum(['ok', 'refused', 'conflict', 'no_ip', 'no_game', 'error']),
      text: z.string().max(200),
    }),
  ),
  text: z.string().max(200),
});
export type PortForwardCheck = z.infer<typeof portForwardCheckSchema>;

// GET /api/portforward
export const portForwardViewSchema = z.strictObject({
  enabled: z.boolean(),
  /** FRITZ!Box module on and configured. */
  fritzReady: z.boolean(),
  /** Last reconcile error (fixed German text), null when fine. */
  error: z.string().max(200).nullable(),
  servers: z.array(portForwardServerSchema),
  games: z.array(portForwardGameSchema),
  mappings: z.array(portForwardMappingSchema).max(PORTFORWARD_MAX_ENTRIES),
  /** Mappings could not be read (box unreachable): `mappings` shows what the hub knows. */
  mappingsFromStore: z.boolean(),
  check: portForwardCheckSchema.nullable(),
});
export type PortForwardView = z.infer<typeof portForwardViewSchema>;

// PUT /api/portforward/settings { enabled } (switching on: step-up) -> view
export const portForwardSettingsRequestSchema = z.strictObject({ enabled: z.boolean() });

// PUT /api/portforward/servers/:id { lanIp } (step-up) -> view
export const portForwardServerParamsSchema = z.strictObject({ id: idSchema });
export const portForwardServerRequestSchema = z.strictObject({ lanIp: lanIpSchema.nullable() });

// PUT /api/portforward/games/:id { enabled } (first approval of server + ports: step-up) -> view
export const portForwardGameParamsSchema = z.strictObject({ id: idSchema });
export const portForwardGameRequestSchema = z.strictObject({ enabled: z.boolean() });

// DELETE /api/portforward/mappings/:proto/:port -> view (only mappings of the hub; switches the game off)
export const portForwardMappingParamsSchema = z.strictObject({
  proto: portForwardProtoSchema,
  port: z.coerce.number().int().min(1).max(65535),
});

// POST /api/portforward/check {} (step-up) -> check
export const portForwardCheckRequestSchema = z.strictObject({});

import { z } from 'zod';

/**
 * Optional modules (decision 2026-11-26). The hub must work for anyone without
 * GitHub or Home Assistant. A disabled module: its API routes answer
 * 404 { error: 'module_disabled' }, its pollers/connections/jobs stop, its live
 * topics send nothing, it is left out of overview data (wall tiles, weekly
 * report), and for `games` the share links (tailnet page and gateway API) stop.
 *
 * Fresh install: games on, storage on, github off, homeassistant off. An existing install keeps
 * GitHub/HA on if they were configured (migration 10).
 */
export const MODULES = [
  'github',
  'homeassistant',
  'games',
  'proxmox',
  'dnsfilter',
  'fritzbox',
  'uptimekuma',
  'storage',
  'logsearch',
  'vulnscan',
  'fail2ban',
  'discordbot',
  'voice',
  'tasks',
  'selfheal',
  'speedtest',
  'domains',
  'apps',
  'cloud',
  'printer',
  'ai',
  'finance',
  // M33: cloud providers next to Azure (need `cloud`).
  'cloudhetzner',
  'clouddigitalocean',
  'cloudvultr',
  'cloudoracle',
  'door',
  'projects',
  // M40: public upload-only links through the share gateway.
  'filerequest',
  // SwitchBot Smart Lock and devices (api/switchbot.ts).
  'switchbot',
] as const;
export const moduleIdSchema = z.enum(MODULES);
export type ModuleId = z.infer<typeof moduleIdSchema>;

export const modulesSchema = z.strictObject({
  github: z.boolean(),
  homeassistant: z.boolean(),
  games: z.boolean(),
  /** M14 Anbindungen (packages/shared/src/api/integrations.ts), all off by default. */
  proxmox: z.boolean(),
  dnsfilter: z.boolean(),
  fritzbox: z.boolean(),
  uptimekuma: z.boolean(),
  /** M13: NAS und Speicher (RAID, volumes, disks, SMART). Read only, on by default. */
  storage: z.boolean(),
  /** Operations modules (api/ops.ts), all off by default. */
  logsearch: z.boolean(),
  vulnscan: z.boolean(),
  fail2ban: z.boolean(),
  discordbot: z.boolean(),
  voice: z.boolean(),
  /** M20: Geplante Aufgaben pro Server (api/tasks.ts). */
  tasks: z.boolean(),
  /** M20: Selbstheilung hängender Container (api/selfheal.ts). */
  selfheal: z.boolean(),
  /** M20: Speedtest-Verlauf (api/speedtest.ts). */
  speedtest: z.boolean(),
  /** M20: Domains, DNS und Zertifikate (api/domains.ts). */
  domains: z.boolean(),
  /** M21: App-Store und Stack-Vorlagen (api/apps.ts). */
  apps: z.boolean(),
  /** M22 Cloud-Server (api/cloud.ts): orders VMs at a cloud provider (Azure), off by default. */
  cloud: z.boolean(),
  /** M30: 3D-Drucker Bambu Lab (api/printer.ts), off by default. */
  printer: z.boolean(),
  /** M24 KI (api/ai.ts): sends a redacted snapshot to an AI provider, off by default. */
  ai: z.boolean(),
  /** M43 Finanzen (api/finance.ts): reads Firefly III and Ghostfolio, savings goals. Off by default. */
  finance: z.boolean(),
  /** M33 Cloud-Ausbau (api/cloud-providers.ts): one module per provider, off by default, needs `cloud`. */
  cloudhetzner: z.boolean(),
  clouddigitalocean: z.boolean(),
  cloudvultr: z.boolean(),
  cloudoracle: z.boolean(),
  /** M31 Tür und Gegensprechanlage (api/door.ts): needs Home Assistant. Off by default. */
  door: z.boolean(),
  /** M28 Projekte hosten (api/projects.ts): builds and runs repos on servers. Off by default. */
  projects: z.boolean(),
  /** M40 Datei-Sammel-Links (api/file-requests.ts): public upload links. Off by default. */
  filerequest: z.boolean(),
  /** SwitchBot (api/switchbot.ts): Smart Lock and devices over the cloud API or HA. Off by default. */
  switchbot: z.boolean(),
});
export type Modules = z.infer<typeof modulesSchema>;

export const MODULE_DEFAULTS: Modules = {
  github: false,
  homeassistant: false,
  games: true,
  proxmox: false,
  dnsfilter: false,
  fritzbox: false,
  uptimekuma: false,
  storage: true,
  logsearch: false,
  vulnscan: false,
  fail2ban: false,
  discordbot: false,
  voice: false,
  tasks: false,
  selfheal: false,
  speedtest: false,
  domains: false,
  apps: false,
  cloud: false,
  printer: false,
  ai: false,
  finance: false,
  cloudhetzner: false,
  clouddigitalocean: false,
  cloudvultr: false,
  cloudoracle: false,
  door: false,
  projects: false,
  filerequest: false,
  switchbot: false,
};

/** Enabling these needs step-up (they hold tokens with access to outside systems). */
export const MODULES_ENABLE_STEP_UP: readonly ModuleId[] = [
  'github',
  'homeassistant',
  'proxmox',
  'dnsfilter',
  'fritzbox',
  'uptimekuma',
  // Control from outside the hub (Discord, Home Assistant / Alexa).
  'discordbot',
  'voice',
  // M20: tasks can run shell commands; domains holds DNS tokens.
  'tasks',
  'domains',
  // Orders VMs that cost money with the admin's cloud credentials.
  'cloud',
  // Holds the printer access code; controls a device that heats up.
  'printer',
  // M24: sends data to an outside AI provider with the admin's key.
  'ai',
  // Bank data (account balances, transactions) of the admin.
  'finance',
  // M33: order machines that cost money with the admin's provider keys.
  'cloudhetzner',
  'clouddigitalocean',
  'cloudvultr',
  'cloudoracle',
  // Opens the front door (through Home Assistant).
  'door',
  // Builds and runs code from repositories on the servers.
  'projects',
  // Opens a public upload surface (through the share gateway).
  'filerequest',
  // Unlocks the apartment door (SwitchBot token and secret).
  'switchbot',
];

// GET /api/settings/modules -> Modules
export const modulesResponseSchema = modulesSchema;
// PUT /api/settings/modules { github?, homeassistant?, games?, storage? } -> Modules
// (step-up when switching github or homeassistant on)
export const modulesUpdateRequestSchema = modulesSchema
  .partial()
  .refine((m) => Object.keys(m).length >= 1, { message: 'at least one module' });

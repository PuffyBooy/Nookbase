import { z } from 'zod';

/**
 * Pictures for the stores (design round 2). The core loads official game art from Steam
 * and app logos from the dashboard-icons project when they are first shown and keeps them
 * in its data folder. Nothing of it is in the repository. Admins can switch it off;
 * the web app then shows the generated covers.
 */
export const MEDIA_KINDS = ['game', 'app'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** Game: cover (wide store picture), hero (large background), shot-0 … shot-3. App: icon. */
export const MEDIA_VARIANTS = [
  'cover',
  'hero',
  'shot-0',
  'shot-1',
  'shot-2',
  'shot-3',
  'icon',
] as const;
export type MediaVariant = (typeof MEDIA_VARIANTS)[number];

export const mediaParamsSchema = z.strictObject({
  kind: z.enum(MEDIA_KINDS),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  variant: z.enum(MEDIA_VARIANTS),
});
export type MediaParams = z.infer<typeof mediaParamsSchema>;

/** Steam app ids of the game templates. Games outside Steam (Minecraft) keep the generated cover. */
export const STEAM_APP_IDS: Readonly<Record<string, number>> = {
  valheim: 892970,
  terraria: 105600,
  factorio: 427520,
  satisfactory: 526870,
  palworld: 1623730,
  enshrouded: 1203620,
  'v-rising': 1604030,
  rust: 252490,
  'ark-se': 346110,
  cs2: 730,
  'project-zomboid': 108600,
};

/** Icon names in dashboard-icons where they differ from the app template id. */
export const APP_ICON_NAMES: Readonly<Record<string, string>> = {
  'firefly-iii': 'firefly-iii',
  'paperless-ngx': 'paperless-ngx',
  'joplin-server': 'joplin',
  'calibre-web': 'calibre-web',
  'speedtest-tracker': 'speedtest-tracker',
  'wg-easy': 'wireguard',
  'open-webui': 'open-webui',
  'stirling-pdf': 'stirling-pdf',
  'uptime-kuma': 'uptime-kuma',
  seerr: 'overseerr',
  registry: 'docker',
  whisper: 'openai',
};

/** The only hosts the core loads pictures from (exact names or a suffix with a dot). */
export const MEDIA_HOSTS = [
  'store.steampowered.com',
  '.steamstatic.com',
  'cdn.jsdelivr.net',
] as const;

export const MEDIA_MAX_BYTES = 4 * 1024 * 1024;

export const mediaSettingsSchema = z.strictObject({
  /** Load pictures from Steam and dashboard-icons. */
  online: z.boolean(),
});
export type MediaSettings = z.infer<typeof mediaSettingsSchema>;

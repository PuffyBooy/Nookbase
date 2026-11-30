import { z } from 'zod';
import { appIdSchema } from '../agent-automation.js';
import { appBackupScheduleSchema, appStatusSchema, installedAppIdSchema } from './apps.js';
import { integrationSecretSchema } from './integrations.js';
import { serverIdSchema } from './servers.js';

/**
 * M34 "Alles per Klick installieren" (docs/M34-ALLES-PER-KLICK-PLAN.md).
 *
 * A recipe installs one built-in App-Store template through the normal install
 * path (same checks, compose.write + compose.up), switches its daily app backup
 * (M29) on and then connects it to the matching integration of the Zentrale:
 * Home Assistant (M8), the DNS filter (M14, Pi-hole or AdGuard Home), Uptime
 * Kuma (M14) or, guided only, an ntfy alert channel. The connect target is only
 * the installed app's own address (`http://<Tailscale IP of its server>:<web
 * port>`), requested through the M14 client (no redirects, nothing link-local).
 *
 * Routes (module `apps`, admin session; every write needs step-up):
 *   GET  /api/apps/oneclick                       -> oneClickResponseSchema
 *   POST /api/apps/oneclick/:kind      (step-up)  oneClickInstallRequestSchema -> 202 oneClickInstallSchema
 *   POST /api/apps/oneclick/installs/:id/connect (step-up) oneClickConnectRequestSchema -> oneClickInstallSchema
 *   GET  /api/apps/oneclick/installs/:id/secrets (step-up) -> oneClickSecretsResponseSchema
 *
 * No migration: one `settings` row per install (`oneclick.<app id>`), generated
 * passwords AES-256-GCM encrypted. No AI.
 */

export const ONECLICK_KINDS = ['homeassistant', 'pihole', 'adguard', 'uptimekuma', 'ntfy'] as const;
export const oneClickKindSchema = z.enum(ONECLICK_KINDS);
export type OneClickKind = z.infer<typeof oneClickKindSchema>;
export const oneClickKindParamsSchema = z.strictObject({ kind: oneClickKindSchema });
export const oneClickInstallIdParamsSchema = z.strictObject({ id: installedAppIdSchema });

/** The built-in template of each recipe (never a custom or imported one). */
export const ONECLICK_TEMPLATES: Record<OneClickKind, string> = {
  homeassistant: 'home-assistant',
  pihole: 'pihole',
  adguard: 'adguard-home',
  uptimekuma: 'uptime-kuma',
  ntfy: 'ntfy',
};

/**
 * auto: the Zentrale connects by itself. guided: the app has no API for that
 * (Uptime Kuma creates API keys only through its internal socket.io; ntfy users
 * only by a command in the container), so the admin does one short step.
 */
export const oneClickModeSchema = z.enum(['auto', 'guided']);
export type OneClickMode = z.infer<typeof oneClickModeSchema>;
export const ONECLICK_MODE: Record<OneClickKind, OneClickMode> = {
  homeassistant: 'auto',
  pihole: 'auto',
  adguard: 'auto',
  uptimekuma: 'guided',
  ntfy: 'guided',
};

/** What the recipe connects to (module id, or the ntfy alert channel). */
export const oneClickTargetSchema = z.enum(['homeassistant', 'dnsfilter', 'uptimekuma', 'ntfy']);
export type OneClickTarget = z.infer<typeof oneClickTargetSchema>;
export const ONECLICK_TARGET: Record<OneClickKind, OneClickTarget> = {
  homeassistant: 'homeassistant',
  pihole: 'dnsfilter',
  adguard: 'dnsfilter',
  uptimekuma: 'uptimekuma',
  ntfy: 'ntfy',
};

/**
 * installing: the App-Store install runs. starting: the app runs, the Zentrale
 * waits until it answers (at most ONECLICK_READY_TIMEOUT_MS). connecting: account,
 * token and integration are being set up. connected: done. guided: waits for the
 * admin's step (Kuma API key, ntfy user). manual: the app was set up before (by
 * hand); nothing was overwritten, the admin connects it in the settings. error:
 * see `error`, "Erneut verbinden" starts over from `starting`.
 */
export const oneClickPhaseSchema = z.enum([
  'installing',
  'starting',
  'connecting',
  'connected',
  'guided',
  'manual',
  'error',
]);
export type OneClickPhase = z.infer<typeof oneClickPhaseSchema>;

/** Waiting for a started app to answer, then error "App antwortet nicht". */
export const ONECLICK_READY_TIMEOUT_MS = 15 * 60_000;

/** Fixed error texts: nothing from the remote side ever reaches the admin or the log. */
export const ONECLICK_ERRORS = [
  'Installation fehlgeschlagen',
  'App antwortet nicht',
  'App wurde entfernt',
  'Nicht erreichbar',
  'Zeitüberschreitung',
  'Unerwartete Antwort',
  'Anmeldung abgelehnt',
  'Konto konnte nicht angelegt werden',
  'Token konnte nicht erzeugt werden',
  'Server hat keine Tailscale-IP',
  'Verbindung fehlgeschlagen',
] as const;
export const oneClickErrorSchema = z.enum(ONECLICK_ERRORS);
export type OneClickError = z.infer<typeof oneClickErrorSchema>;

/** Passwords the admin types: printable, no spaces, no `$`, quotes or backslash (.env). */
export const oneClickPasswordSchema = z
  .string()
  .min(12)
  .max(128)
  .regex(/^[A-Za-z0-9!#%&()*+,\-./:;<=>?@[\]^_{|}~]+$/, {
    message: 'Ohne Leerzeichen, $, Anführungszeichen und Backslash',
  });

/** Home Assistant owner account (HA onboarding). */
export const haOwnerSchema = z.strictObject({
  /** Display name ("Anna Muster"). */
  name: z.string().trim().min(1).max(60),
  /** Login name, lower case. */
  username: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[a-z0-9._-]+$/, { message: 'Kleinbuchstaben, Ziffern, Punkt, Strich' }),
  /** Omitted: the Zentrale generates one (readable later with step-up). */
  password: oneClickPasswordSchema.optional(),
});
export type HaOwner = z.infer<typeof haOwnerSchema>;

// POST /api/apps/oneclick/:kind (step-up) -> 202 oneClickInstallSchema
export const oneClickInstallRequestSchema = z.strictObject({
  serverId: serverIdSchema,
  /** Tailnet only, or also the home network (needed for DNS via the FRITZ!Box). Never localhost. */
  bind: z.enum(['tailnet', 'all']).default('tailnet'),
  /** App folder; default the template id (or <id>-2 … when taken). */
  appId: appIdSchema.optional(),
  /** Web port; default the template's. */
  webPort: z.number().int().min(1024).max(65535).optional(),
  /** Admin password of Pi-hole / AdGuard Home; omitted: generated. */
  password: oneClickPasswordSchema.optional(),
  /** Home Assistant only (required there). */
  owner: haOwnerSchema.optional(),
  /** Pi-hole / AdGuard Home use port 53 (template exception, shown before). */
  acceptExceptions: z.boolean().default(false),
  /** Replace an integration that is already connected to another address. */
  replaceExisting: z.boolean().default(false),
});
export type OneClickInstallRequest = z.input<typeof oneClickInstallRequestSchema>;

// POST /api/apps/oneclick/installs/:id/connect (step-up)
// Uptime Kuma: the API key the admin created in Kuma. Others: try again.
export const oneClickConnectRequestSchema = z.strictObject({
  apiKey: integrationSecretSchema.optional(),
});
export type OneClickConnectRequest = z.infer<typeof oneClickConnectRequestSchema>;

export const oneClickRecipeSchema = z.strictObject({
  kind: oneClickKindSchema,
  templateId: z.string().max(40),
  name: z.string().max(40),
  description: z.string().max(300),
  mode: oneClickModeSchema,
  target: oneClickTargetSchema,
  /** The built-in template is there (repo copy loaded). */
  available: z.boolean(),
  /** Default web port of the template. */
  webPort: z.number().int().nullable(),
  /** The template has exceptions (port 53): install asks to accept them. */
  exceptions: z.boolean(),
  /** Another address is connected to the target integration now (install needs replaceExisting). */
  targetInUse: z.boolean(),
});
export type OneClickRecipe = z.infer<typeof oneClickRecipeSchema>;

export const oneClickInstallSchema = z.strictObject({
  /** Database id of the installed app. */
  id: installedAppIdSchema,
  kind: oneClickKindSchema,
  appId: z.string().max(64),
  appName: z.string().max(60),
  serverId: z.string().max(64),
  serverName: z.string().max(64),
  appStatus: appStatusSchema,
  phase: oneClickPhaseSchema,
  error: oneClickErrorSchema.nullable(),
  /** Link of the app's web UI (Tailnet), null when unknown. */
  url: z.string().max(200).nullable(),
  /** Installed with "Heimnetz" (bind all): the FRITZ!Box DNS hint applies. */
  homeNetwork: z.boolean(),
  /** A password can be shown with step-up. */
  hasSecrets: z.boolean(),
  backup: appBackupScheduleSchema.extend({
    lastBackupAt: z.number().int().nullable(),
    lastError: z.string().max(300).nullable(),
  }),
  connectedAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type OneClickInstall = z.infer<typeof oneClickInstallSchema>;

export const oneClickResponseSchema = z.strictObject({
  recipes: z.array(oneClickRecipeSchema).max(ONECLICK_KINDS.length),
  installs: z.array(oneClickInstallSchema).max(200),
});
export type OneClickResponse = z.infer<typeof oneClickResponseSchema>;

// GET /api/apps/oneclick/installs/:id/secrets (step-up, audited)
export const oneClickSecretsResponseSchema = z.strictObject({
  username: z.string().max(40).nullable(),
  password: z.string().max(128).nullable(),
});
export type OneClickSecretsResponse = z.infer<typeof oneClickSecretsResponseSchema>;

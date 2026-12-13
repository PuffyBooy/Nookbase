import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_LANGUAGE,
  languageSchema,
  MODULES,
  type Language,
  type ModuleId,
} from '@hz/shared';
import { DEFAULT_TIME_ZONE, isValidTimeZone } from './timezone.js';

const boolFlag = z
  .enum(['0', '1', 'true', 'false'])
  .default('0')
  .transform((v) => v === '1' || v === 'true');

/** `.env.example` ships `HZ_VAPID_PUBLIC=` etc. empty: treat empty as unset. */
const optionalEnv = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * `github=1,homeassistant=0,games=1` (written by deploy/install.sh). Only module ids
 * from MODULES and the values 0/1 are accepted; an empty string means unset.
 */
const initialModules = z
  .string()
  .max(500)
  .transform((v, ctx) => {
    const out: Partial<Record<ModuleId, boolean>> = {};
    for (const part of v.split(',').map((p) => p.trim())) {
      if (part === '') continue;
      const m = /^([a-z]+)=([01])$/.exec(part);
      const id = m?.[1] as ModuleId | undefined;
      if (!m || id === undefined || !MODULES.includes(id)) {
        ctx.addIssue({
          code: 'custom',
          message: `HZ_INITIAL_MODULES: erwartet z. B. github=1,homeassistant=0 (${MODULES.join(', ')})`,
        });
        return z.NEVER;
      }
      out[id] = m[2] === '1';
    }
    return out;
  });

const secretKey = z
  .string({ error: 'HZ_SECRET_KEY fehlt' })
  .min(1, 'HZ_SECRET_KEY fehlt')
  .refine(
    (v) => base64.test(v) && Buffer.from(v, 'base64').length === 32,
    'HZ_SECRET_KEY muss 32 Byte als Base64 sein (openssl rand -base64 32)',
  );

export const configSchema = z.object({
  HZ_SECRET_KEY: secretKey,
  HZ_DATA_DIR: z.string().min(1).default('./data'),
  // 127.0.0.1 outside Docker. 0.0.0.0 only inside the core container, whose port is
  // published on 127.0.0.1 only (deploy/docker-compose.core.yml). See docs/NETWORK.md.
  HZ_HOST: z.ipv4().default('127.0.0.1'),
  HZ_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HZ_BASE_URL: z.url().optional(),
  HZ_WEB_DIR: z.string().min(1).optional(),
  HZ_DEMO: boolFlag,
  // Agent image shown in the enrollment one-liner (same variable and default as
  // deploy/docker-compose.agent.yml).
  HZ_AGENT_IMAGE: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._/:@-]{0,254}$/, 'HZ_AGENT_IMAGE: ungültiger Image-Name')
    .default('ghcr.io/puffybooy/homelab-agent:latest'),
  // Game templates (templates/games/<id>/). Default: the repo's templates dir; the
  // Docker image sets it to the copy shipped in the image.
  HZ_GAME_TEMPLATES_DIR: optionalEnv(z.string().min(1).max(4096)),
  // Built mini UI of the share page (apps/share). Default: apps/share/dist/ui of the repo.
  HZ_SHARE_UI_DIR: optionalEnv(z.string().min(1).max(4096)),
  // Fixed setup token, only for automated tests (e2e). Rejected unless NODE_ENV=test.
  HZ_SETUP_TOKEN: z
    .string()
    .regex(/^[A-Za-z0-9_-]{22,128}$/, 'HZ_SETUP_TOKEN: 22-128 Zeichen [A-Za-z0-9_-]')
    .optional(),
  // Optional fixed VAPID key pair for Web Push (base64url, as from
  // `npx web-push generate-vapid-keys`). Without it the core generates one on
  // first start and stores it encrypted in the database.
  HZ_VAPID_PUBLIC: optionalEnv(
    z.string().regex(/^[A-Za-z0-9_-]{80,100}$/, 'HZ_VAPID_PUBLIC: ungültiger Schlüssel'),
  ),
  HZ_VAPID_PRIVATE: optionalEnv(
    z.string().regex(/^[A-Za-z0-9_-]{40,50}$/, 'HZ_VAPID_PRIVATE: ungültiger Schlüssel'),
  ),
  // Contact for push services (VAPID "sub"): mailto: or https URL.
  HZ_VAPID_SUBJECT: optionalEnv(
    z
      .string()
      .max(200)
      .regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/, 'HZ_VAPID_SUBJECT: mailto: oder https://'),
  ),
  // IANA time zone of all wall-clock logic (quiet hours, reports, wall night, export
  // file name, energy month). Number formats stay de-AT.
  HZ_TIMEZONE: optionalEnv(
    z.string().refine(isValidTimeZone, 'HZ_TIMEZONE: unbekannte Zeitzone (z. B. Europe/Vienna)'),
  ),
  // Module switches of the install wizard (deploy/install.sh). Applied on every start
  // until the admin account exists; after the first setup only Einstellungen -> Module
  // decides.
  HZ_INITIAL_MODULES: optionalEnv(initialModules),
  // M42: UI language of a new installation until the admin picks one (en or de).
  HZ_DEFAULT_LANGUAGE: optionalEnv(languageSchema),
  // M42: 0 skips the first-start wizard of a new installation (automated installs).
  HZ_SETUP_WIZARD: z
    .enum(['0', '1', 'true', 'false'])
    .default('1')
    .transform((v) => v === '1' || v === 'true'),
  // M22: Azure endpoints for tests and e2e (a fake Azure). Used only with HZ_DEMO=1 and
  // only when the value is exactly http://127.0.0.1:<port> (cloud/azure.ts), else ignored.
  HZ_AZURE_LOGIN_URL: optionalEnv(z.string().max(100)),
  HZ_AZURE_MANAGEMENT_URL: optionalEnv(z.string().max(100)),
  HZ_AZURE_PRICES_URL: optionalEnv(z.string().max(100)),
  /** Tailscale API base for tests/e2e: only with HZ_DEMO=1 and http://127.0.0.1:<port>. */
  HZ_TAILSCALE_API_URL: optionalEnv(z.string().max(100)),
  // M40: target root of the Datei-Sammel-Links (default <HZ_DATA_DIR>/file-requests),
  // e.g. a bind mount of an M41 NAS share.
  HZ_FILE_REQUEST_DIR: optionalEnv(z.string().min(1).max(4096)),
  // M40: clamd for the virus scan, host:port on loopback, a private IPv4 or *.ts.net.
  HZ_CLAMAV_ADDR: optionalEnv(
    z
      .string()
      .max(200)
      .refine(clamavAddrOk, 'HZ_CLAMAV_ADDR: host:port (Loopback, private IPv4 oder *.ts.net)'),
  ),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('production'),
});

export interface Config {
  secretKey: Buffer;
  dataDir: string;
  host: string;
  port: number;
  baseUrl: string | undefined;
  webDir: string | undefined;
  demo: boolean;
  agentImage: string;
  /** templates/games directory; undefined = the repo default (app.ts). */
  gameTemplatesDir: string | undefined;
  /** Share page UI directory; undefined = the repo default (app.ts). */
  shareUiDir: string | undefined;
  env: 'development' | 'production' | 'test';
  /** Only set with NODE_ENV=test. */
  setupToken: string | undefined;
  /** Fixed VAPID keys from the environment (both or none). */
  vapid: { publicKey: string; privateKey: string } | undefined;
  vapidSubject: string | undefined;
  /** IANA zone, validated with Intl (default Europe/Vienna). */
  timeZone: string;
  /** Wizard module choice, applied only before the first setup. */
  initialModules: Partial<Record<ModuleId, boolean>> | undefined;
  /** M42: HZ_DEFAULT_LANGUAGE, else en. */
  defaultLanguage: Language;
  /** M42: HZ_SETUP_WIZARD (default on). */
  setupWizard: boolean;
  /** Raw Azure endpoint overrides; cloud/azure.ts decides whether they apply. */
  azureOverrides: { login?: string; management?: string; prices?: string };
  tailscaleApiOverride?: string;
  /** M40: target root of file requests; undefined = <dataDir>/file-requests. */
  fileRequestDir?: string | undefined;
  /** M40: clamd address, or undefined (then every upload waits for the admin). */
  clamav?: { host: string; port: number } | undefined;
}

export function isLoopback(host: string): boolean {
  return host.startsWith('127.');
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Ungültige Konfiguration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Parses and validates the environment. Issue messages only name the variable
 * and the rule, never the received value, so secrets never end up in logs.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(resolveSecretKeyFile(env));
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    );
  }
  const c = parsed.data;
  if (c.HZ_SETUP_TOKEN !== undefined && c.NODE_ENV !== 'test') {
    throw new ConfigError(['HZ_SETUP_TOKEN: nur mit NODE_ENV=test erlaubt']);
  }
  if ((c.HZ_VAPID_PUBLIC === undefined) !== (c.HZ_VAPID_PRIVATE === undefined)) {
    throw new ConfigError(['HZ_VAPID_PUBLIC und HZ_VAPID_PRIVATE nur gemeinsam setzen']);
  }
  return {
    secretKey: Buffer.from(c.HZ_SECRET_KEY, 'base64'),
    dataDir: c.HZ_DATA_DIR,
    host: c.HZ_HOST,
    port: c.HZ_PORT,
    baseUrl: c.HZ_BASE_URL,
    webDir: c.HZ_WEB_DIR,
    demo: c.HZ_DEMO,
    agentImage: c.HZ_AGENT_IMAGE,
    gameTemplatesDir: c.HZ_GAME_TEMPLATES_DIR,
    shareUiDir: c.HZ_SHARE_UI_DIR,
    env: c.NODE_ENV,
    setupToken: c.HZ_SETUP_TOKEN,
    vapid:
      c.HZ_VAPID_PUBLIC !== undefined && c.HZ_VAPID_PRIVATE !== undefined
        ? { publicKey: c.HZ_VAPID_PUBLIC, privateKey: c.HZ_VAPID_PRIVATE }
        : undefined,
    vapidSubject: c.HZ_VAPID_SUBJECT,
    timeZone: c.HZ_TIMEZONE ?? DEFAULT_TIME_ZONE,
    initialModules: c.HZ_INITIAL_MODULES,
    defaultLanguage: c.HZ_DEFAULT_LANGUAGE ?? DEFAULT_LANGUAGE,
    setupWizard: c.HZ_SETUP_WIZARD,
    azureOverrides: {
      ...(c.HZ_AZURE_LOGIN_URL !== undefined ? { login: c.HZ_AZURE_LOGIN_URL } : {}),
      ...(c.HZ_AZURE_MANAGEMENT_URL !== undefined ? { management: c.HZ_AZURE_MANAGEMENT_URL } : {}),
      ...(c.HZ_AZURE_PRICES_URL !== undefined ? { prices: c.HZ_AZURE_PRICES_URL } : {}),
    },
    ...(c.HZ_TAILSCALE_API_URL !== undefined
      ? { tailscaleApiOverride: c.HZ_TAILSCALE_API_URL }
      : {}),
    fileRequestDir: c.HZ_FILE_REQUEST_DIR,
    clamav: c.HZ_CLAMAV_ADDR === undefined ? undefined : parseClamavAddr(c.HZ_CLAMAV_ADDR),
  };
}

/**
 * HZ_SECRET_KEY_FILE (app-store templates: Unraid, CasaOS, Umbrel): read the key from
 * a file. If the file is missing on a fresh install (no database yet), generate 32
 * random bytes and write them there (0600, never overwritten). With an existing
 * database and no key file the core refuses to start: a new key would make every
 * stored secret unreadable. Errors name the variable, never the value or the path.
 */
export function resolveSecretKeyFile(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = env.HZ_SECRET_KEY_FILE;
  if (file === undefined || file === '') return env;
  if (env.HZ_SECRET_KEY !== undefined && env.HZ_SECRET_KEY !== '') {
    throw new ConfigError(['HZ_SECRET_KEY und HZ_SECRET_KEY_FILE nicht gemeinsam setzen']);
  }
  if (!file.startsWith('/') || file.includes('\0')) {
    throw new ConfigError(['HZ_SECRET_KEY_FILE: absoluter Pfad erwartet']);
  }
  const readKey = (): string | undefined => {
    try {
      return readFileSync(file, 'utf8').trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new ConfigError(['HZ_SECRET_KEY_FILE: Datei nicht lesbar']);
    }
  };
  const existing = readKey();
  if (existing !== undefined) return { ...env, HZ_SECRET_KEY: existing };
  const dataDir =
    env.HZ_DATA_DIR !== undefined && env.HZ_DATA_DIR !== '' ? env.HZ_DATA_DIR : './data';
  if (existsSync(join(dataDir, 'hz.sqlite'))) {
    throw new ConfigError([
      'HZ_SECRET_KEY_FILE: Datei fehlt, aber es gibt schon Daten. Alten Schlüssel wiederherstellen, ein neuer würde gespeicherte Secrets unlesbar machen',
    ]);
  }
  const key = randomBytes(32).toString('base64');
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // 'wx' creates atomically and never replaces a file that appeared meanwhile.
    writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = readKey();
      if (raced !== undefined) return { ...env, HZ_SECRET_KEY: raced };
    }
    throw new ConfigError(['HZ_SECRET_KEY_FILE: Datei konnte nicht angelegt werden']);
  }
  return { ...env, HZ_SECRET_KEY: key };
}

/** `host:port` of clamd: loopback, a private IPv4 (RFC 1918) or a MagicDNS name. */
export function parseClamavAddr(v: string): { host: string; port: number } | undefined {
  const m = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(v);
  if (!m?.[1] || !m[2]) return undefined;
  const host = m[1].toLowerCase();
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return undefined;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([v4[1], v4[2], v4[3], v4[4]].some((x) => Number(x) > 255)) return undefined;
    const ok =
      a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
    return ok ? { host, port } : undefined;
  }
  if (host === 'localhost' || host.endsWith('.ts.net')) return { host, port };
  return undefined;
}

function clamavAddrOk(v: string): boolean {
  return parseClamavAddr(v) !== undefined;
}

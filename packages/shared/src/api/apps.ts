import { z } from 'zod';
import { APP_HTTPS_PORT_MAX, APP_HTTPS_PORT_MIN } from '../agent-apps.js';
import { appIdSchema } from '../agent-automation.js';
import { serverIdSchema } from './servers.js';

/**
 * M21 "App-Store und Stack-Vorlagen" (ROADMAP M21, SPEC 18.5). Module `apps`
 * (off by default).
 *
 * A stack template = metadata (appTemplateMetaSchema) + compose.yml with `${KEY}`
 * placeholders. Built-in templates live in templates/apps/<id>/{template.json,
 * compose.yml} (shipped with the core image); the admin can add own templates
 * (source `custom`) in the UI. The core renders a template with validated
 * parameters and installs it with compose.write + compose.up into
 * /opt/homelab/apps/<appId>/ (compose.yml, .env with mode 0600, data/ for volumes).
 *
 * Placeholders the core always sets: APP_ID, APP_DIR (= /opt/homelab/apps/<appId>),
 * BIND (bind address, see appBindSchema), TZ (HZ_TIMEZONE), PUID/PGID (1000).
 * Parameter values go into .env, never inline into compose.yml; compose.yml
 * references them as ${KEY}. Values are checked against the parameter type and
 * may not contain newlines, `$` or NUL.
 *
 * Compose safety (checked for built-in and custom templates after rendering, in
 * the core; COMPOSE_FORBIDDEN lists the rules; violations -> 400 `invalid_input`
 * with the first problems in `message`; the full list comes from the preview route): no privileged, no cap_add, no devices, no network_mode/pid/ipc/
 * userns_mode `host`, no security_opt, no build, no docker.sock, bind mounts only
 * relative below the app folder (./data/...), named volumes only without driver
 * options, every published port with host IP `${BIND}`, no `container_name`
 * outside `${APP_ID}` / `${APP_ID}-*`, at most 10 services, labels hz.role forbidden.
 * Every service gets the label `homelab.app=<appId>` added by the core.
 *
 * Install checks: module on, template arch fits the server, minRamMb fits the free RAM
 * minus the M10 reserve, host ports free on that server (inventory listeners, other
 * apps, game servers), appId unique per server. Install, update and remove are
 * audit-logged; remove needs step-up and the app name typed again.
 *
 * Routes (admin session):
 * GET    /api/apps/templates                 -> AppTemplatesResponse
 * GET    /api/apps/templates/:id             -> AppTemplateDetail
 * POST   /api/apps/templates                 AppTemplateCustomRequest -> AppTemplateDetail (201)
 * PUT    /api/apps/templates/:id             AppTemplateCustomRequest -> AppTemplateDetail (custom only)
 * DELETE /api/apps/templates/:id             -> 204 (custom only; 409 in_use)
 * POST   /api/apps/templates/:id/preview     AppInstallRequest -> AppPreviewResponse
 * GET    /api/apps                           -> AppsResponse
 * POST   /api/apps                           AppInstallRequest -> 202 InstalledApp (installing)
 * POST   /api/apps/:id/start|stop|restart|update  -> 202 InstalledApp
 * PUT    /api/apps/:id/params    (step-up)   AppParamsUpdateRequest -> 202 InstalledApp
 * GET    /api/apps/:id/secrets   (step-up)   -> AppSecretsResponse
 * DELETE /api/apps/:id           (step-up)   AppRemoveRequest -> 202
 *
 * `:id` of an installed app is its database id (not the folder name).
 */

/** Import configurations per app the hub keeps track of (and writes). */
export const APP_IMPORT_CONFIG_MAX = 10;
export const APP_IMPORT_CONFIG_MAX_BYTES = 64 * 1024;

export const appTemplateIdSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/);
export const appTemplateIdParamsSchema = z.strictObject({ id: appTemplateIdSchema });
export const installedAppIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const installedAppIdParamsSchema = z.strictObject({ id: installedAppIdSchema });

/**
 * PEM armour of a PKCS#8 private key. Built from parts so secret scanners
 * (gitleaks) do not read the source as a key.
 */
export const PEM_KEY_BEGIN = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
export const PEM_KEY_END = ['-----END', 'PRIVATE', 'KEY-----'].join(' ');

/** Longest secret value (pasted PEM key or API token). */
export const APP_SECRET_MAX_LENGTH = 8192;

export const APP_CATEGORIES = [
  'medien',
  'dateien',
  'sicherheit',
  'entwicklung',
  'smarthome',
  'netzwerk',
  'werkzeuge',
  'finanzen',
  // M29
  'automatik',
  'produktivitaet',
  'kommunikation',
  'ueberwachung',
  'wissen',
  'ki',
] as const;
export const appCategorySchema = z.enum(APP_CATEGORIES);
export type AppCategory = z.infer<typeof appCategorySchema>;
export const APP_CATEGORY_LABELS: Record<AppCategory, string> = {
  medien: 'Medien',
  dateien: 'Dateien und Fotos',
  sicherheit: 'Passwörter und Sicherheit',
  entwicklung: 'Entwicklung',
  smarthome: 'Smart Home',
  netzwerk: 'Netzwerk',
  werkzeuge: 'Werkzeuge',
  finanzen: 'Finanzen',
  automatik: 'Medien-Automatik',
  produktivitaet: 'Produktivität',
  kommunikation: 'Kommunikation',
  ueberwachung: 'Überwachung',
  wissen: 'Lesen und Wissen',
  ki: 'KI',
};

/** Placeholders the core sets itself; templates may not declare them as params. */
export const APP_RESERVED_KEYS = ['APP_ID', 'APP_DIR', 'BIND', 'TZ', 'PUID', 'PGID'] as const;

/**
 * Keys Compose reads from .env itself (COMPOSE_FILE, DOCKER_HOST, …) or that the
 * agent's environment sets and that would win over .env during interpolation.
 */
export const APP_HOST_ENV_PREFIXES = ['COMPOSE_', 'DOCKER_', 'BUILDKIT_', 'HZ_', 'NODE_'] as const;
export const APP_HOST_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'PWD',
  'HOSTNAME',
  'LANG',
] as const;

export const appParamKeySchema = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,39}$/)
  .refine((k) => !(APP_RESERVED_KEYS as readonly string[]).includes(k), {
    message: 'reserved key',
  })
  .refine(
    (k) =>
      !APP_HOST_ENV_PREFIXES.some((p) => k.startsWith(p)) &&
      !(APP_HOST_ENV_KEYS as readonly string[]).includes(k),
    { message: 'key of the host environment' },
  );

const textLabel = z.string().min(1).max(80);

export const appParamSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('string'),
    key: appParamKeySchema,
    label: textLabel,
    default: z.string().max(200).optional(),
    required: z.boolean().default(true),
    /** Anchored regex the value must match (checked in core and web). */
    pattern: z.string().max(200).optional(),
  }),
  /**
   * A secret. `generate: true` -> the core generates 24 random URL-safe chars when
   * empty (or `length` chars when set). `length`: the value must have exactly this
   * many characters (e.g. Firefly III APP_KEY, 32). Stored encrypted (AAD `apps.secrets`), shown only via GET .../secrets.
   */
  z.strictObject({
    type: z.literal('password'),
    key: appParamKeySchema,
    label: textLabel,
    generate: z.boolean().default(true),
    minLength: z.number().int().min(8).max(64).default(12),
    length: z.number().int().min(8).max(64).optional(),
    /** Longest allowed value (default 200), e.g. 4096 for a pasted API token. */
    maxLength: z.number().int().min(8).max(APP_SECRET_MAX_LENGTH).optional(),
    /**
     * Pasted private key (PKCS#8 PEM, "BEGIN PRIVATE KEY"): textarea in the web. The
     * core writes only its base64 body as one line to .env (the app must accept
     * that). Never generated.
     */
    multiline: z.boolean().optional(),
    /** Only A-Z a-z 0-9 - _ (values used in URLs or shell commands of the template). */
    charset: z.literal('base64url').optional(),
    /** With generate false: may stay empty (written as ''). */
    optional: z.boolean().optional(),
  }),
  /** A host port, published as ${BIND}:${KEY}:<container port>. */
  z.strictObject({
    type: z.literal('port'),
    key: appParamKeySchema,
    label: textLabel,
    /** Below 1024 only with a `low_port` exception of a built-in template (M29). */
    default: z.number().int().min(1).max(65535),
    protocol: z.enum(['tcp', 'udp']).default('tcp'),
    /** This port serves the app's web UI (link "Öffnen"). At most one per template. */
    web: z.boolean().default(false),
    /**
     * M36: always `default`, never changeable (install or later), e.g. Ollama
     * 11434: the core calls exactly this port.
     */
    fixed: z.boolean().optional(),
    /**
     * M43 (2026-12-01): a port the compose file publishes on 127.0.0.1 only, which
     * the hub can share as HTTPS on the tailnet by button (`tailscale serve
     * --https=<port>` on the server, agent action app.https). Built-in templates
     * only. `path` + `pathLabel`: an address shown ready to copy (e.g. the redirect
     * URL a bank service needs).
     */
    https: z
      .strictObject({
        port: z.number().int().min(APP_HTTPS_PORT_MIN).max(APP_HTTPS_PORT_MAX),
        path: z
          .string()
          .regex(/^\/[a-z0-9-]{1,40}$/)
          .optional(),
        pathLabel: textLabel.optional(),
      })
      .optional(),
  }),
  z
    .strictObject({
      type: z.literal('number'),
      key: appParamKeySchema,
      label: textLabel,
      default: z.number().int(),
      min: z.number().int(),
      max: z.number().int(),
    })
    .refine((p) => p.min <= p.default && p.default <= p.max, {
      message: 'min <= default <= max',
    }),
  z.strictObject({
    type: z.literal('select'),
    key: appParamKeySchema,
    label: textLabel,
    options: z
      .array(
        z.strictObject({ value: z.string().regex(/^[A-Za-z0-9._:-]{1,60}$/), label: textLabel }),
      )
      .min(1)
      .max(20),
    default: z.string().max(60),
  }),
  z.strictObject({
    type: z.literal('bool'),
    key: appParamKeySchema,
    label: textLabel,
    default: z.boolean(),
  }),
]);
export type AppParam = z.infer<typeof appParamSchema>;

export const appArchSchema = z.enum(['amd64', 'arm64']);
export type AppArch = z.infer<typeof appArchSchema>;

/**
 * M29 exceptions: a built-in template (templates/apps/<id>/template.json of the
 * repo) may lift exactly these rules of the compose check, each one listed with a
 * German reason. Installing (and updating) such an app needs step-up and an
 * explicit `acceptExceptions`. Custom and imported templates never carry
 * exceptions. Docker socket and `privileged` can never be an exception.
 */
export const APP_EXCEPTION_CAPS = ['NET_ADMIN', 'NET_RAW', 'NET_BIND_SERVICE', 'SYS_NICE'] as const;
export const APP_EXCEPTION_DEVICES = [
  '/dev/dri',
  '/dev/net/tun',
  '/dev/ttyUSB0',
  '/dev/ttyACM0',
  '/dev/bus/usb',
  '/dev/apex_0',
] as const;
/** Namespaced (per container) sysctls only. */
export const APP_EXCEPTION_SYSCTLS = [
  'net.ipv4.ip_forward',
  'net.ipv4.conf.all.src_valid_mark',
  'net.ipv6.conf.all.forwarding',
  'net.ipv6.conf.default.forwarding',
  'net.ipv6.conf.all.disable_ipv6',
] as const;
/** Host ports below 1024 a template may publish (DNS, HTTP, HTTPS). */
export const APP_EXCEPTION_LOW_PORTS = [53, 80, 443] as const;

const exceptionReason = z.string().min(1).max(200);
export const appExceptionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('cap_add'),
    value: z.enum(APP_EXCEPTION_CAPS),
    reason: exceptionReason,
  }),
  z.strictObject({
    kind: z.literal('device'),
    value: z.enum(APP_EXCEPTION_DEVICES),
    reason: exceptionReason,
  }),
  z.strictObject({
    kind: z.literal('sysctl'),
    value: z.enum(APP_EXCEPTION_SYSCTLS),
    reason: exceptionReason,
  }),
  z.strictObject({
    kind: z.literal('low_port'),
    value: z.union([z.literal(53), z.literal(80), z.literal(443)]),
    reason: exceptionReason,
  }),
]);
export type AppException = z.infer<typeof appExceptionSchema>;

/** German one-line title of an exception (UI, preview). */
export function appExceptionTitle(e: AppException): string {
  switch (e.kind) {
    case 'cap_add':
      return `Zusatzrecht ${e.value}`;
    case 'device':
      return `Gerät ${e.value}`;
    case 'sysctl':
      return `Kernel-Einstellung ${e.value}`;
    case 'low_port':
      return `Port ${e.value} (unter 1024)`;
  }
}

const exceptionKey = (e: AppException): string => `${e.kind}:${e.value}`;

/** Search keyword: lower case, letters (also umlauts), digits, space, `.+-`. */
export const appKeywordSchema = z.string().regex(/^[\p{Ll}\p{N}][\p{Ll}\p{N} .+-]{0,39}$/u);

/** templates/apps/<id>/template.json (built-in) and the meta part of a custom template. */
export const appTemplateMetaSchema = z
  .strictObject({
    id: appTemplateIdSchema,
    name: z.string().min(1).max(40),
    description: z.string().min(1).max(300),
    category: appCategorySchema,
    /** App version the pinned images belong to ("10.10.3"). */
    version: z.string().max(40),
    website: z
      .url({ protocol: /^https$/ })
      .max(200)
      .optional(),
    arch: z.array(appArchSchema).min(1).max(2),
    minRamMb: z.number().int().min(16).max(65_536),
    params: z.array(appParamSchema).max(30),
    /** German hints shown before install ("Braucht HTTPS: ..."), short. */
    hints: z.array(z.string().max(300)).max(6).default([]),
    /**
     * M36: the only bind addresses this template may be installed with (e.g.
     * Ollama has no login: tailnet only). Missing = all of appBindSchema.
     */
    binds: z
      .array(z.enum(['tailnet', 'localhost', 'all']))
      .min(1)
      .max(3)
      .optional(),
    /**
     * 2026-12-01: the app reads saved import configurations (JSON) from
     * <app>/data/import; the hub uploads them by button (POST
     * /api/apps/:id/import-configs). Built-in templates only. `firefly-importer`:
     * Firefly III Data Importer, the date range is always set to a relative one.
     */
    importConfigs: z.literal('firefly-importer').optional(),
    /** M29 search words, German and English ("passwort", "password"). */
    keywords: z.array(appKeywordSchema).max(24).default([]),
    /** M29 "Erste Schritte" checklist after the install (German). */
    steps: z.array(z.string().min(1).max(200)).max(8).default([]),
    /** M29 "Passt gut zu": other template ids. */
    related: z.array(appTemplateIdSchema).max(8).default([]),
    /** M29 exceptions of the compose check (built-in templates only, see above). */
    exceptions: z.array(appExceptionSchema).max(8).default([]),
    /** M29 day the template was added to the store (sort "neu"). */
    added: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    /** M29 release notes of the app (opened in a new tab, never embedded). */
    changelog: z
      .url({ protocol: /^https$/ })
      .max(200)
      .optional(),
  })
  .refine((t) => new Set(t.params.map((p) => p.key)).size === t.params.length, {
    message: 'duplicate param key',
  })
  .refine((t) => new Set(t.exceptions.map(exceptionKey)).size === t.exceptions.length, {
    message: 'duplicate exception',
  })
  .refine(
    (t) =>
      t.params.every(
        (p) =>
          p.type !== 'port' ||
          p.default >= 1024 ||
          t.exceptions.some((e) => e.kind === 'low_port' && e.value === p.default),
      ),
    { message: 'port below 1024 without low_port exception' },
  )
  .refine((t) => !t.related.includes(t.id), { message: 'related to itself' })
  .refine((t) => t.params.filter((p) => p.type === 'port' && p.web).length <= 1, {
    message: 'at most one web port',
  })
  .refine(
    (t) => {
      const ports = t.params.flatMap((p) => (p.type === 'port' && p.https ? [p.https.port] : []));
      return new Set(ports).size === ports.length;
    },
    { message: 'duplicate https port' },
  );
export type AppTemplateMeta = z.infer<typeof appTemplateMetaSchema>;

/** M29: `catalog` = imported from a foreign catalog (CasaOS/Umbrel, see apps-catalog.ts). */
export const appTemplateSourceSchema = z.enum(['builtin', 'custom', 'catalog']);
export type AppTemplateSource = z.infer<typeof appTemplateSourceSchema>;

export const appTemplateSummarySchema = z.strictObject({
  id: appTemplateIdSchema,
  source: appTemplateSourceSchema,
  name: z.string().max(40),
  description: z.string().max(300),
  category: appCategorySchema,
  version: z.string().max(40),
  arch: z.array(appArchSchema),
  minRamMb: z.number().int(),
  /** Number of installations of this template. */
  installed: z.number().int().nonnegative(),
  /** M29 search words. */
  keywords: z.array(z.string().max(40)).max(24),
  related: z.array(appTemplateIdSchema).max(8),
  exceptions: z.array(appExceptionSchema).max(8),
  /** M29 YYYY-MM-DD the template was added (null: unknown). */
  added: z.string().max(10).nullable(),
  /** M29 fixed order of the repo (sort "beliebt"), lower first. */
  rank: z.number().int().nonnegative(),
  /** M29 catalog id for source `catalog` (casaos, umbrel). */
  catalog: z.string().max(20).nullable(),
  /** M29 why the template cannot be installed (imported apps that fail the check). */
  blocked: z.string().max(300).nullable(),
});
export type AppTemplateSummary = z.infer<typeof appTemplateSummarySchema>;

export const appTemplatesResponseSchema = z.strictObject({
  templates: z.array(appTemplateSummarySchema),
});

export const APP_COMPOSE_MAX_BYTES = 64 * 1024;

export const appTemplateDetailSchema = z.strictObject({
  source: appTemplateSourceSchema,
  meta: appTemplateMetaSchema,
  /** compose.yml with placeholders. */
  compose: z.string().max(APP_COMPOSE_MAX_BYTES),
  /** M29: origin of an imported template (source `catalog`). */
  origin: z
    .strictObject({
      catalog: z.string().max(20),
      name: z.string().max(60),
      license: z.string().max(40),
      commit: z.string().regex(/^[0-9a-f]{40}$/),
      /** Folder of the app in the catalog. */
      path: z.string().max(120),
    })
    .optional(),
  /** M29: problems that keep an imported template from being installed (German). */
  problems: z.array(z.string().max(300)).max(40).optional(),
});
export type AppTemplateDetail = z.infer<typeof appTemplateDetailSchema>;

/** Own template. id must not collide with a built-in one (409 exists). */
export const appTemplateCustomRequestSchema = z.strictObject({
  meta: appTemplateMetaSchema,
  compose: z.string().min(1).max(APP_COMPOSE_MAX_BYTES),
});
export type AppTemplateCustomRequest = z.input<typeof appTemplateCustomRequestSchema>;

/**
 * Where published ports listen:
 * - tailnet: the server's Tailscale IP (default; only the tailnet reaches the app),
 * - localhost: 127.0.0.1 (for a reverse proxy on the same server),
 * - all: 0.0.0.0 (LAN / internet). Shows a warning; the ports are added to the
 *   server's allowed ports (M11) so the port audit does not alert.
 */
export const appBindSchema = z.enum(['tailnet', 'localhost', 'all']);
export type AppBind = z.infer<typeof appBindSchema>;

/**
 * Wire format of a value. Strings up to APP_SECRET_MAX_LENGTH; line breaks only for
 * `multiline` passwords (the core checks every value against its parameter).
 */
export const appParamValueSchema = z.union([
  z
    .string()
    .max(APP_SECRET_MAX_LENGTH)
    .refine((v) => !/[\0$]/.test(v), { message: 'invalid characters' }),
  z.number().int(),
  z.boolean(),
]);

export const appInstallRequestSchema = z.strictObject({
  templateId: appTemplateIdSchema,
  serverId: serverIdSchema,
  appId: appIdSchema,
  /** Display name ("Jellyfin Wohnzimmer"). */
  name: z.string().trim().min(1).max(60),
  bind: appBindSchema.default('tailnet'),
  /** Missing keys take the default (or a generated password). */
  params: z.record(appParamKeySchema, appParamValueSchema).default({}),
  /**
   * M29: the admin saw the template's exceptions and accepts them. Required (and
   * step-up) when the template has exceptions; ignored otherwise.
   */
  acceptExceptions: z.boolean().default(false),
});
export type AppInstallRequest = z.input<typeof appInstallRequestSchema>;

/**
 * PUT /api/apps/:id/params (step-up): change values of an installed app (e.g. paste
 * an API token created after the install). Missing keys keep their value, an empty
 * password keeps the stored one. Then like update: compose.write, pull, up.
 */
export const appParamsUpdateRequestSchema = z.strictObject({
  params: z
    .record(appParamKeySchema, appParamValueSchema)
    .refine((r) => Object.keys(r).length >= 1, { message: 'nothing to update' }),
  /** M29: required when the template has exceptions (the app is re-rendered). */
  acceptExceptions: z.boolean().default(false),
});
export type AppParamsUpdateRequest = z.input<typeof appParamsUpdateRequestSchema>;

export const appPreviewResponseSchema = z.strictObject({
  /** Rendered compose.yml (as written to the server). */
  compose: z.string(),
  /** .env with password values replaced by "••••••". */
  env: z.string(),
  /** German problems; empty = installable. */
  problems: z.array(z.string().max(300)),
  /**
   * Port parameter key -> next free port, for each port that is taken on the server
   * (2026-11-30). The install wizard takes these without asking. Missing = none.
   */
  freePorts: z.record(z.string().max(64), z.number().int().min(1).max(65535)).optional(),
});
export type AppPreviewResponse = z.infer<typeof appPreviewResponseSchema>;

export const appStatusSchema = z.enum([
  'installing',
  'running',
  'stopped',
  'updating',
  'error',
  'removing',
]);
export type AppStatus = z.infer<typeof appStatusSchema>;

export const installedAppSchema = z.strictObject({
  id: installedAppIdSchema,
  appId: appIdSchema,
  name: z.string().max(60),
  serverId: serverIdSchema,
  serverName: z.string().max(64),
  templateId: appTemplateIdSchema,
  source: appTemplateSourceSchema,
  templateName: z.string().max(40),
  version: z.string().max(40),
  bind: appBindSchema,
  ports: z.array(
    z.strictObject({
      port: z.number().int(),
      protocol: z.enum(['tcp', 'udp']),
      label: z.string().max(80),
    }),
  ),
  /** http://<server tailnet name or ip>:<web port>, when the template has a web port. */
  url: z.string().max(300).nullable(),
  status: appStatusSchema,
  /** Non-secret parameter values. */
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  hasSecrets: z.boolean(),
  /** Containers of the app (label homelab.app) with their state. */
  containers: z.array(
    z.strictObject({
      name: z.string().max(128),
      state: z.string().max(32),
      health: z.string().max(16),
    }),
  ),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  lastError: z.string().max(300).nullable(),
  /** M43: ports this app can share as HTTPS on the tailnet (template `https`). */
  https: z
    .array(
      z.strictObject({
        key: appParamKeySchema,
        label: z.string().max(80),
        httpsPort: z.number().int().min(APP_HTTPS_PORT_MIN).max(APP_HTTPS_PORT_MAX),
        enabled: z.boolean(),
        /** https://<server>.<tailnet>.ts.net:<httpsPort>, when on and the name is known. */
        url: z.string().max(300).nullable(),
        /** url + template path (e.g. the redirect URL), with its label. */
        link: z.strictObject({ label: z.string().max(80), url: z.string().max(340) }).nullable(),
      }),
    )
    .max(4)
    .default([]),
  /** Import configurations uploaded through the hub (template `importConfigs`), else null. */
  importConfigs: z
    .strictObject({
      files: z
        .array(z.strictObject({ name: z.string().max(60), at: z.number().int() }))
        .max(APP_IMPORT_CONFIG_MAX),
    })
    .nullable()
    .default(null),
});
export type InstalledApp = z.infer<typeof installedAppSchema>;

/**
 * POST /api/apps/:id/import-configs (step-up): one import configuration (JSON
 * text as downloaded from the app). `name` is the original file name; the hub
 * turns it into a safe one (lower case, a-z 0-9 -, .json).
 */
export const appImportConfigRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  content: z.string().min(2).max(APP_IMPORT_CONFIG_MAX_BYTES),
});
export type AppImportConfigRequest = z.infer<typeof appImportConfigRequestSchema>;

export const appImportConfigResponseSchema = z.strictObject({
  app: installedAppSchema,
  /** The date range was not relative and is now "90 days back". */
  rangeFixed: z.boolean(),
});
export type AppImportConfigResponse = z.infer<typeof appImportConfigResponseSchema>;

/** POST /api/apps/:id/https (step-up): share one `https` port on the tailnet or stop it. */
export const appHttpsRequestSchema = z.strictObject({
  key: appParamKeySchema,
  enable: z.boolean(),
});
export type AppHttpsRequest = z.infer<typeof appHttpsRequestSchema>;

export const appsResponseSchema = z.strictObject({ apps: z.array(installedAppSchema) });
export type AppsResponse = z.infer<typeof appsResponseSchema>;

export const appSecretsResponseSchema = z.strictObject({
  values: z.record(appParamKeySchema, z.string()),
});

export const appRemoveRequestSchema = z.strictObject({
  /** Must equal the app's appId. */
  confirmName: appIdSchema,
  /** Also delete /opt/homelab/apps/<appId>/ including data/. */
  deleteData: z.boolean().default(false),
});

/** Rules of the compose safety check (German text for the UI, one per rule). */
export const COMPOSE_FORBIDDEN = [
  'privileged',
  'cap_add',
  'devices',
  'network_mode: host',
  'pid: host',
  'ipc: host',
  'userns_mode: host',
  'security_opt',
  'build',
  'docker.sock',
  'absolute bind mounts',
  'volume driver options',
  'ports without ${BIND}',
  'container_name outside ${APP_ID}',
  'label hz.role',
  'more than 10 services',
] as const;

export const APP_LIMIT_PER_SERVER = 30;
export const APP_CUSTOM_TEMPLATES_MAX = 50;

/** Replaces ${KEY} placeholders (only [A-Z][A-Z0-9_]*). Unknown keys stay as they are. */
export function fillPlaceholders(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (m, k: string) =>
    Object.hasOwn(values, k) ? (values[k] as string) : m,
  );
}

// ---- M29 App-Store 2.0 ---------------------------------------------------------------
/*
 * Routes (admin session, module `apps`):
 * GET    /api/apps/templates?q=&category=&arch=&maxRamMb=&installed=&noExceptions=&source=&sort=
 *                                               -> AppTemplatesResponse (filtered, sorted)
 * GET    /api/apps/bundles                     -> AppBundlesResponse
 * POST   /api/apps/bundles/:id/install         AppBundleInstallRequest -> 202 AppBundleInstallResponse
 *                                               (step-up when an app of the bundle has exceptions)
 * GET    /api/apps/:id/versions                -> AppVersionsResponse
 * POST   /api/apps/:id/rollback  (step-up)     AppRollbackRequest -> 202 InstalledApp
 * GET    /api/apps/:id/backups                 -> AppBackupsResponse
 * POST   /api/apps/:id/backups                 -> 202 AppBackupsResponse (backup now)
 * PUT    /api/apps/:id/backups/schedule        AppBackupScheduleRequest -> AppBackupsResponse
 * POST   /api/apps/:id/restore   (step-up)     AppRestoreRequest -> 202 AppBackupsResponse
 * GET    /api/apps/catalogs                    -> AppCatalogsResponse
 * PUT    /api/apps/catalogs/:id  (step-up)     AppCatalogToggleRequest -> AppCatalogsResponse
 * POST   /api/apps/catalogs/:id/refresh        -> 202 AppCatalogsResponse (download into "pending")
 * POST   /api/apps/catalogs/:id/apply (step-up) AppCatalogApplyRequest -> AppCatalogsResponse
 * DELETE /api/apps/catalogs/:id/pending        -> AppCatalogsResponse
 * POST /api/apps with a template that has exceptions needs step-up and acceptExceptions,
 * so does POST /api/apps/:id/update for such an app.
 */

export const APP_SORTS = ['popular', 'new', 'name', 'ram'] as const;
export const appSortSchema = z.enum(APP_SORTS);
export type AppSort = z.infer<typeof appSortSchema>;

const boolFlag = z.enum(['true', 'false']).transform((v) => v === 'true');

/** Query of GET /api/apps/templates (all optional; without any: every template). */
export const appTemplatesQuerySchema = z.strictObject({
  q: z.string().max(100).optional(),
  category: appCategorySchema.optional(),
  arch: appArchSchema.optional(),
  maxRamMb: z.coerce.number().int().min(16).max(65_536).optional(),
  installed: boolFlag.optional(),
  noExceptions: boolFlag.optional(),
  source: appTemplateSourceSchema.optional(),
  sort: appSortSchema.default('popular'),
});
export type AppTemplatesQuery = z.output<typeof appTemplatesQuerySchema>;

export const appBundleIdSchema = appTemplateIdSchema;
export const appBundleIdParamsSchema = z.strictObject({ id: appBundleIdSchema });

/** A bundle of templates/apps/store.json. */
export const appBundleSchema = z
  .strictObject({
    id: appBundleIdSchema,
    name: z.string().min(1).max(40),
    description: z.string().min(1).max(300),
    apps: z.array(appTemplateIdSchema).min(2).max(5),
  })
  .refine((b) => new Set(b.apps).size === b.apps.length, { message: 'duplicate app' });
export type AppBundle = z.infer<typeof appBundleSchema>;
/**
 * templates/apps/store.json: `order` is the fixed "beliebt" order of the repo
 * (templates not listed follow by name), `bundles` the "Passt gut zu" sets.
 */
export const appStoreFileSchema = z.strictObject({
  order: z.array(appTemplateIdSchema).max(300),
  bundles: z.array(appBundleSchema).max(40),
});
export type AppStoreFile = z.infer<typeof appStoreFileSchema>;

export const appBundleSummarySchema = z.strictObject({
  id: appBundleIdSchema,
  name: z.string().max(40),
  description: z.string().max(300),
  apps: z.array(z.strictObject({ id: appTemplateIdSchema, name: z.string().max(40) })),
  /** Sum of minRamMb. */
  minRamMb: z.number().int(),
  /** Architectures all apps run on. */
  arch: z.array(appArchSchema),
  /** Some app of the bundle has exceptions (install needs step-up). */
  exceptions: z.boolean(),
});
export type AppBundleSummary = z.infer<typeof appBundleSummarySchema>;
export const appBundlesResponseSchema = z.strictObject({
  bundles: z.array(appBundleSummarySchema),
});

/**
 * Installs every app of the bundle with its defaults (appId = template id, or
 * `<id>-2` … when taken). All apps are checked first; nothing is installed when
 * one of them cannot be (400/409 with the first problems).
 */
export const appBundleInstallRequestSchema = z.strictObject({
  serverId: serverIdSchema,
  bind: appBindSchema.default('tailnet'),
  acceptExceptions: z.boolean().default(false),
});
export type AppBundleInstallRequest = z.input<typeof appBundleInstallRequestSchema>;
export const appBundleInstallResponseSchema = z.strictObject({
  apps: z.array(installedAppSchema),
});

/** Kept versions per app for rollback. */
export const APP_HISTORY_MAX = 5;

export const appVersionsResponseSchema = z.strictObject({
  /** Version the app runs now. */
  current: z.string().max(40),
  /** Version of the template now (newer = update available). */
  available: z.string().max(40).nullable(),
  /** Earlier versions, newest first; `index` is what rollback takes. */
  history: z.array(
    z.strictObject({
      index: z
        .number()
        .int()
        .min(0)
        .max(APP_HISTORY_MAX - 1),
      version: z.string().max(40),
      /** When it was replaced (ms). */
      replacedAt: z.number().int(),
      /** Exceptions of that version (built-in only); rollback then needs acceptExceptions. */
      exceptions: z.array(appExceptionSchema).max(8),
    }),
  ),
  /** Exceptions of the template now (update needs acceptExceptions when not empty). */
  exceptions: z.array(appExceptionSchema).max(8),
});
export type AppVersionsResponse = z.infer<typeof appVersionsResponseSchema>;

/**
 * Body of POST /api/apps/:id/(start|stop|restart|update). `update` of an app
 * whose template has exceptions needs step-up and `acceptExceptions: true`.
 */
export const appActionRequestSchema = z.strictObject({
  acceptExceptions: z.boolean().default(false),
});

/**
 * Rollback (step-up): writes the compose.yml of that earlier version (its pinned
 * images) with the current values, then pull and up. The app's data is NOT rolled
 * back; a backup before an update is the way back for data.
 */
export const appRollbackRequestSchema = z.strictObject({
  index: z
    .number()
    .int()
    .min(0)
    .max(APP_HISTORY_MAX - 1),
  /** Must equal the app's appId. */
  confirmName: appIdSchema,
  /** Required when the target version has exceptions. */
  acceptExceptions: z.boolean().default(false),
});
export type AppRollbackRequest = z.input<typeof appRollbackRequestSchema>;

/** Archive name written by app.backup: <appId>-YYYYMMDD-HHMMSS.tar.zst (UTC). */
export const appBackupFileNameSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])-\d{8}-\d{6}\.tar\.zst$/);

export const APP_BACKUP_KEEP_MAX = 30;

export const appBackupScheduleSchema = z.strictObject({
  enabled: z.boolean(),
  /** Hour of the day (core time zone). */
  hour: z.number().int().min(0).max(23),
  keep: z.number().int().min(1).max(APP_BACKUP_KEEP_MAX),
});
export type AppBackupSchedule = z.infer<typeof appBackupScheduleSchema>;
export const APP_BACKUP_SCHEDULE_DEFAULT: AppBackupSchedule = { enabled: false, hour: 3, keep: 7 };

export const appBackupScheduleRequestSchema = appBackupScheduleSchema;

export const appBackupsResponseSchema = z.strictObject({
  backups: z.array(
    z.strictObject({
      fileName: appBackupFileNameSchema,
      sizeBytes: z.number().int().nonnegative(),
      createdAt: z.number().int(),
      /** False: the archive holds links (restore refuses it); see app.backup. */
      restorable: z.boolean(),
    }),
  ),
  schedule: appBackupScheduleSchema,
  /** A backup or restore of this app runs. */
  running: z.boolean(),
  lastBackupAt: z.number().int().nullable(),
  lastError: z.string().max(300).nullable(),
});
export type AppBackupsResponse = z.infer<typeof appBackupsResponseSchema>;

/** Restore (step-up): stops the app, swaps data/ for the archive's, starts it again. */
export const appRestoreRequestSchema = z.strictObject({
  fileName: appBackupFileNameSchema,
  /** Must equal the app's appId. */
  confirmName: appIdSchema,
});
export type AppRestoreRequest = z.infer<typeof appRestoreRequestSchema>;

// ---- foreign catalogs (optional, off by default) ----

export const APP_CATALOG_IDS = ['casaos', 'umbrel'] as const;
export const appCatalogIdSchema = z.enum(APP_CATALOG_IDS);
export type AppCatalogId = z.infer<typeof appCatalogIdSchema>;
export const appCatalogIdParamsSchema = z.strictObject({ id: appCatalogIdSchema });

export interface AppCatalogSource {
  id: AppCatalogId;
  name: string;
  /** Fixed download (codeload tarball of the branch head). The core never follows redirects. */
  url: string;
  /** Host the URL must have, compared exactly. */
  host: string;
  license: string;
  /**
   * The license allows reading the catalog. False: the catalog cannot be switched
   * on (docs/QUESTIONS.md, M29).
   */
  licenseOk: boolean;
  /** Prefix of imported template ids (`<prefix>-<app>`). */
  prefix: string;
  /** Layout of the archive. */
  format: 'casaos' | 'umbrel';
}

/** The only catalogs the core reads. Fixed in code, never from input. */
export const APP_CATALOG_SOURCES: readonly AppCatalogSource[] = [
  {
    id: 'casaos',
    name: 'CasaOS-AppStore',
    url: 'https://codeload.github.com/IceWhaleTech/CasaOS-AppStore/tar.gz/refs/heads/main',
    host: 'codeload.github.com',
    license: 'Apache-2.0',
    licenseOk: true,
    prefix: 'casaos',
    format: 'casaos',
  },
  {
    id: 'umbrel',
    name: 'Umbrel-Apps',
    url: 'https://codeload.github.com/getumbrel/umbrel-apps/tar.gz/refs/heads/master',
    host: 'codeload.github.com',
    license: 'keine Lizenz angegeben',
    licenseOk: false,
    prefix: 'umbrel',
    format: 'umbrel',
  },
];

/** Largest download (gzip), unpacked stream and number of apps kept from it. */
export const APP_CATALOG_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const APP_CATALOG_MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
export const APP_CATALOG_MAX_APPS = 600;

const commitSchema = z.string().regex(/^[0-9a-f]{40}$/);

export const appCatalogDiffSchema = z.strictObject({
  commit: commitSchema,
  fetchedAt: z.number().int(),
  added: z.array(z.string().max(60)).max(APP_CATALOG_MAX_APPS),
  changed: z.array(z.string().max(60)).max(APP_CATALOG_MAX_APPS),
  removed: z.array(z.string().max(60)).max(APP_CATALOG_MAX_APPS),
  apps: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
});
export type AppCatalogDiff = z.infer<typeof appCatalogDiffSchema>;

export const appCatalogStateSchema = z.strictObject({
  id: appCatalogIdSchema,
  name: z.string().max(60),
  license: z.string().max(40),
  licenseOk: z.boolean(),
  enabled: z.boolean(),
  /** Commit of the snapshot in use (null: nothing imported). */
  commit: commitSchema.nullable(),
  importedAt: z.number().int().nullable(),
  apps: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  /** Downloaded, not applied yet ("neu / geändert"). */
  pending: appCatalogDiffSchema.nullable(),
  refreshing: z.boolean(),
  lastError: z.string().max(300).nullable(),
});
export type AppCatalogState = z.infer<typeof appCatalogStateSchema>;
export const appCatalogsResponseSchema = z.strictObject({
  catalogs: z.array(appCatalogStateSchema),
});
export type AppCatalogsResponse = z.infer<typeof appCatalogsResponseSchema>;

export const appCatalogToggleRequestSchema = z.strictObject({ enabled: z.boolean() });
export const appCatalogApplyRequestSchema = z.strictObject({
  /** Commit of the pending snapshot (guards against applying a newer one by accident). */
  commit: commitSchema,
});

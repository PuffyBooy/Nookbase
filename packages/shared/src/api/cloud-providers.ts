import { z } from 'zod';
import { CLOUD_ERRORS, cloudCostSchema, HOURS_PER_MONTH, type CloudCost } from './cloud-base.js';

/**
 * M33: Cloud-Ausbau. More providers next to Azure, each its own module (off by
 * default, switching on needs step-up, needs the `cloud` module), a total budget over
 * all clouds with a hard stop, and more machine settings (auto-off time, deletion
 * protection). Plan: docs/M33-CLOUD-PLAN.md.
 *
 * Rules (core, apps/core/src/cloud/providers):
 * - Requests only to the exact hosts in CLOUD_PROVIDER_HOSTS (no redirects, timeout,
 *   response cap, every path part from a schema). No other host, ever: the tests use
 *   a fake transport, not another host.
 * - API tokens and the OCI private key: AES-256-GCM in `settings` (AAD per field),
 *   write-only; the API only says `secretSet`.
 * - Prices: from the provider API where it has one (Hetzner, DigitalOcean, Vultr),
 *   else the static table below (CLOUD_PRICE_TABLE_DATE). Prices without VAT.
 * - Hetzner, DigitalOcean and Vultr bill a stopped server like a running one
 *   (`CLOUD_BILLED_WHILE_OFF`): sleeping there saves nothing, only deleting does.
 */

export const CLOUD_EXTRA_PROVIDERS = ['hetzner', 'digitalocean', 'vultr', 'oracle'] as const;
export const cloudExtraProviderSchema = z.enum(CLOUD_EXTRA_PROVIDERS);
export type CloudExtraProvider = z.infer<typeof cloudExtraProviderSchema>;

/** Module of each extra provider (packages/shared/src/api/modules.ts). */
export const CLOUD_PROVIDER_MODULE = {
  hetzner: 'cloudhetzner',
  digitalocean: 'clouddigitalocean',
  vultr: 'cloudvultr',
  oracle: 'cloudoracle',
} as const satisfies Record<CloudExtraProvider, string>;

export const CLOUD_PROVIDER_LABELS = {
  azure: 'Microsoft Azure',
  hetzner: 'Hetzner Cloud',
  digitalocean: 'DigitalOcean',
  vultr: 'Vultr',
  oracle: 'Oracle Cloud (OCI)',
} as const;

/** Date of the static price table and of the USD rate (prices without VAT). */
export const CLOUD_PRICE_TABLE_DATE = '2026-11-27';
/** EUR per USD for DigitalOcean and Vultr (their APIs answer in USD), as of the table date. */
export const USD_TO_EUR = 0.86;

/** A stopped machine still bills its compute price. */
export const CLOUD_BILLED_WHILE_OFF = {
  azure: false,
  hetzner: true,
  digitalocean: true,
  vultr: true,
  oracle: false,
} as const;

// ---- regions --------------------------------------------------------------------------------

export interface CloudRegionInfo {
  id: string;
  label: string;
}

export const HETZNER_REGIONS = ['fsn1', 'nbg1', 'hel1'] as const;
export const DIGITALOCEAN_REGIONS = ['fra1', 'ams3', 'lon1'] as const;
export const VULTR_REGIONS = ['fra', 'ams', 'waw', 'cdg', 'sto', 'lhr', 'mad'] as const;
export const OCI_REGIONS = [
  'eu-frankfurt-1',
  'eu-amsterdam-1',
  'eu-zurich-1',
  'eu-stockholm-1',
  'eu-paris-1',
  'eu-milan-1',
  'eu-madrid-1',
  'uk-london-1',
] as const;

/** Exact API hosts per provider (https only). OCI: one host per region in the list. */
export const CLOUD_PROVIDER_HOSTS: Record<CloudExtraProvider, readonly string[]> = {
  hetzner: ['api.hetzner.cloud'],
  digitalocean: ['api.digitalocean.com'],
  vultr: ['api.vultr.com'],
  oracle: OCI_REGIONS.flatMap((r) => [
    `iaas.${r}.oraclecloud.com`,
    `identity.${r}.oraclecloud.com`,
  ]),
};

export const CLOUD_REGION_LABELS: Record<string, string> = {
  fsn1: 'Falkenstein (Deutschland)',
  nbg1: 'Nürnberg (Deutschland)',
  hel1: 'Helsinki (Finnland)',
  fra1: 'Frankfurt (Deutschland)',
  ams3: 'Amsterdam (Niederlande)',
  lon1: 'London (Vereinigtes Königreich)',
  fra: 'Frankfurt (Deutschland)',
  ams: 'Amsterdam (Niederlande)',
  waw: 'Warschau (Polen)',
  cdg: 'Paris (Frankreich)',
  sto: 'Stockholm (Schweden)',
  lhr: 'London (Vereinigtes Königreich)',
  mad: 'Madrid (Spanien)',
  'eu-frankfurt-1': 'Frankfurt (Deutschland)',
  'eu-amsterdam-1': 'Amsterdam (Niederlande)',
  'eu-zurich-1': 'Zürich (Schweiz)',
  'eu-stockholm-1': 'Stockholm (Schweden)',
  'eu-paris-1': 'Paris (Frankreich)',
  'eu-milan-1': 'Mailand (Italien)',
  'eu-madrid-1': 'Madrid (Spanien)',
  'uk-london-1': 'London (Vereinigtes Königreich)',
};

export const CLOUD_REGIONS: Record<CloudExtraProvider, readonly string[]> = {
  hetzner: HETZNER_REGIONS,
  digitalocean: DIGITALOCEAN_REGIONS,
  vultr: VULTR_REGIONS,
  oracle: OCI_REGIONS,
};

export function cloudRegionInfo(provider: CloudExtraProvider): CloudRegionInfo[] {
  return CLOUD_REGIONS[provider].map((id) => ({ id, label: CLOUD_REGION_LABELS[id] ?? id }));
}

export function isCloudRegion(provider: CloudExtraProvider, region: string): boolean {
  return CLOUD_REGIONS[provider].includes(region);
}

// ---- sizes ----------------------------------------------------------------------------------

/** Size id as the provider names it (plan, server type, droplet size, shape). */
export const cloudSizeIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, { message: 'Ungültige Größe' });

export interface CloudSizeInfo {
  size: string;
  vcpus: number;
  ramGb: number;
  /** Compute price in EUR per hour (without VAT). */
  eurPerHour: number;
  /** Monthly cap of the provider (hourly billing stops there), null = none. */
  monthCapEur: number | null;
  /** Free tier (Oracle Always Free). */
  freeTier: boolean;
  /** Shared vCPUs (fine for small groups). */
  shared: boolean;
}

const usd = (v: number): number => Math.round(v * USD_TO_EUR * 10_000) / 10_000;

/**
 * Static fallback per provider (x86 only: every game template runs on amd64), as of
 * CLOUD_PRICE_TABLE_DATE. Hetzner, DigitalOcean and Vultr: replaced by the live list of
 * their API once a key is set. Oracle has no price API with the same key: always this
 * table (Flex shapes: 1 OCPU = 2 vCPU).
 */
export const CLOUD_STATIC_SIZES: Record<CloudExtraProvider, readonly CloudSizeInfo[]> = {
  hetzner: [
    {
      size: 'cx23',
      vcpus: 2,
      ramGb: 4,
      eurPerHour: 0.0056,
      monthCapEur: 3.49,
      freeTier: false,
      shared: true,
    },
    {
      size: 'cx33',
      vcpus: 4,
      ramGb: 8,
      eurPerHour: 0.0088,
      monthCapEur: 5.49,
      freeTier: false,
      shared: true,
    },
    {
      size: 'cx43',
      vcpus: 8,
      ramGb: 16,
      eurPerHour: 0.0152,
      monthCapEur: 9.49,
      freeTier: false,
      shared: true,
    },
    {
      size: 'cx53',
      vcpus: 16,
      ramGb: 32,
      eurPerHour: 0.028,
      monthCapEur: 17.49,
      freeTier: false,
      shared: true,
    },
    {
      size: 'cpx22',
      vcpus: 2,
      ramGb: 4,
      eurPerHour: 0.0096,
      monthCapEur: 5.99,
      freeTier: false,
      shared: true,
    },
    {
      size: 'cpx32',
      vcpus: 4,
      ramGb: 8,
      eurPerHour: 0.0168,
      monthCapEur: 10.49,
      freeTier: false,
      shared: true,
    },
    {
      size: 'cpx42',
      vcpus: 8,
      ramGb: 16,
      eurPerHour: 0.0312,
      monthCapEur: 19.49,
      freeTier: false,
      shared: true,
    },
    {
      size: 'ccx13',
      vcpus: 2,
      ramGb: 8,
      eurPerHour: 0.02,
      monthCapEur: 12.49,
      freeTier: false,
      shared: false,
    },
  ],
  digitalocean: [
    {
      size: 's-1vcpu-2gb',
      vcpus: 1,
      ramGb: 2,
      eurPerHour: usd(0.01786),
      monthCapEur: usd(12),
      freeTier: false,
      shared: true,
    },
    {
      size: 's-2vcpu-2gb',
      vcpus: 2,
      ramGb: 2,
      eurPerHour: usd(0.02679),
      monthCapEur: usd(18),
      freeTier: false,
      shared: true,
    },
    {
      size: 's-2vcpu-4gb',
      vcpus: 2,
      ramGb: 4,
      eurPerHour: usd(0.03571),
      monthCapEur: usd(24),
      freeTier: false,
      shared: true,
    },
    {
      size: 's-4vcpu-8gb',
      vcpus: 4,
      ramGb: 8,
      eurPerHour: usd(0.07143),
      monthCapEur: usd(48),
      freeTier: false,
      shared: true,
    },
    {
      size: 's-8vcpu-16gb',
      vcpus: 8,
      ramGb: 16,
      eurPerHour: usd(0.14286),
      monthCapEur: usd(96),
      freeTier: false,
      shared: true,
    },
  ],
  vultr: [
    {
      size: 'vc2-1c-2gb',
      vcpus: 1,
      ramGb: 2,
      eurPerHour: usd(0.015),
      monthCapEur: usd(10),
      freeTier: false,
      shared: true,
    },
    {
      size: 'vc2-2c-4gb',
      vcpus: 2,
      ramGb: 4,
      eurPerHour: usd(0.03),
      monthCapEur: usd(20),
      freeTier: false,
      shared: true,
    },
    {
      size: 'vc2-4c-8gb',
      vcpus: 4,
      ramGb: 8,
      eurPerHour: usd(0.06),
      monthCapEur: usd(40),
      freeTier: false,
      shared: true,
    },
    {
      size: 'vc2-6c-16gb',
      vcpus: 6,
      ramGb: 16,
      eurPerHour: usd(0.119),
      monthCapEur: usd(80),
      freeTier: false,
      shared: true,
    },
    {
      size: 'vc2-8c-32gb',
      vcpus: 8,
      ramGb: 32,
      eurPerHour: usd(0.238),
      monthCapEur: usd(160),
      freeTier: false,
      shared: true,
    },
  ],
  oracle: [
    {
      size: 'E2.1.Micro',
      vcpus: 1,
      ramGb: 1,
      eurPerHour: 0,
      monthCapEur: null,
      freeTier: true,
      shared: true,
    },
    {
      size: 'E4.Flex-1-8',
      vcpus: 2,
      ramGb: 8,
      eurPerHour: usd(0.037),
      monthCapEur: null,
      freeTier: false,
      shared: false,
    },
    {
      size: 'E4.Flex-2-16',
      vcpus: 4,
      ramGb: 16,
      eurPerHour: usd(0.074),
      monthCapEur: null,
      freeTier: false,
      shared: false,
    },
    {
      size: 'E4.Flex-4-32',
      vcpus: 8,
      ramGb: 32,
      eurPerHour: usd(0.148),
      monthCapEur: null,
      freeTier: false,
      shared: false,
    },
    {
      size: 'E5.Flex-1-8',
      vcpus: 2,
      ramGb: 8,
      eurPerHour: usd(0.046),
      monthCapEur: null,
      freeTier: false,
      shared: false,
    },
    {
      size: 'E5.Flex-2-16',
      vcpus: 4,
      ramGb: 16,
      eurPerHour: usd(0.092),
      monthCapEur: null,
      freeTier: false,
      shared: false,
    },
  ],
};

/** Oracle shapes behind the size ids (Flex: OCPUs and GB). */
export const OCI_SHAPES: Record<
  string,
  { shape: string; ocpus: number | null; memoryGb: number | null }
> = {
  'E2.1.Micro': { shape: 'VM.Standard.E2.1.Micro', ocpus: null, memoryGb: null },
  'E4.Flex-1-8': { shape: 'VM.Standard.E4.Flex', ocpus: 1, memoryGb: 8 },
  'E4.Flex-2-16': { shape: 'VM.Standard.E4.Flex', ocpus: 2, memoryGb: 16 },
  'E4.Flex-4-32': { shape: 'VM.Standard.E4.Flex', ocpus: 4, memoryGb: 32 },
  'E5.Flex-1-8': { shape: 'VM.Standard.E5.Flex', ocpus: 1, memoryGb: 8 },
  'E5.Flex-2-16': { shape: 'VM.Standard.E5.Flex', ocpus: 2, memoryGb: 16 },
};

/** Upper bounds for sizes from a live list (a typo in the UI must not order a giant). */
export const CLOUD_MAX_VCPUS = 16;
export const CLOUD_MAX_RAM_GB = 64;
export const CLOUD_MAX_EUR_PER_HOUR = 2;

/** Fixed monthly costs next to compute (EUR, without VAT). */
export const HETZNER_IPV4_EUR_PER_MONTH = 0.5;
/** OCI boot volume per GB and month (balanced, 10 VPU), USD 0.0425. */
export const OCI_BOOT_EUR_PER_GB_MONTH = usd(0.0425);
export const OCI_BOOT_GB_DEFAULT = 50;
export const OCI_BOOT_GB = [50, 100, 200] as const;
/** Oracle Always Free: 200 GB block storage in total. */
export const OCI_FREE_BLOCK_GB = 200;

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Fixed costs per month of a machine at an extra provider. */
export function cloudFixedEurPerMonth(
  provider: CloudExtraProvider,
  opts: { diskGb: number; publicIp: boolean; freeTier?: boolean },
): number {
  switch (provider) {
    case 'hetzner':
      return opts.publicIp ? HETZNER_IPV4_EUR_PER_MONTH : 0;
    case 'oracle':
      return opts.freeTier ? 0 : round4(opts.diskGb * OCI_BOOT_EUR_PER_GB_MONTH);
    default:
      return 0;
  }
}

/** Cost of a machine at an extra provider (same shape as Azure's). */
export function estimateCloudCost(opts: {
  provider: CloudExtraProvider;
  computeEurPerHour: number;
  monthCapEur: number | null;
  fixedEurPerMonth: number;
  source: CloudCost['source'];
}): CloudCost {
  const fixedHour = opts.fixedEurPerMonth / HOURS_PER_MONTH;
  const computeMonth =
    opts.monthCapEur === null
      ? opts.computeEurPerHour * HOURS_PER_MONTH
      : Math.min(opts.monthCapEur, opts.computeEurPerHour * HOURS_PER_MONTH);
  const billedOff = CLOUD_BILLED_WHILE_OFF[opts.provider];
  return {
    runningEurPerHour: round4(opts.computeEurPerHour + fixedHour),
    sleepingEurPerMonth: round2(opts.fixedEurPerMonth + (billedOff ? computeMonth : 0)),
    fullMonthEur: round2(computeMonth + opts.fixedEurPerMonth),
    source: opts.source,
  };
}

/** Smallest size that fits the game plus the OS (by price), or null. */
export function recommendCloudSize<T extends { ramGb: number; eurPerHour: number }>(
  sizes: readonly T[],
  gameRamGb: number,
  osRamGb = 1,
): T | null {
  const need = gameRamGb + osRamGb;
  return (
    [...sizes].filter((s) => s.ramGb >= need).sort((a, b) => a.eurPerHour - b.eurPerHour)[0] ?? null
  );
}

// ---- provider settings ----------------------------------------------------------------------

/** Hetzner Cloud API token (project, read & write): 64 letters and digits. */
export const hetznerTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9]{64}$/, { message: 'Hetzner-API-Token erwartet (64 Zeichen)' });
/** DigitalOcean personal access token. */
export const digitaloceanTokenSchema = z
  .string()
  .regex(/^dop_v1_[a-f0-9]{64}$/, { message: 'DigitalOcean-Token erwartet (dop_v1_…)' });
/** Vultr API key (36 upper-case letters and digits). */
export const vultrApiKeySchema = z
  .string()
  .regex(/^[A-Z0-9]{36}$/, { message: 'Vultr-API-Key erwartet (36 Zeichen)' });

const ocid = (kind: string) =>
  z
    .string()
    .trim()
    .regex(new RegExp(`^ocid1\\.${kind}\\.oc1\\.[a-z0-9-]{0,40}\\.[a-z0-9]{20,120}$`), {
      message: 'OCID erwartet',
    });
export const ociTenancySchema = ocid('tenancy');
export const ociUserSchema = ocid('user');
/** Compartment, or the tenancy itself (root compartment). */
export const ociCompartmentSchema = z.union([ocid('compartment'), ocid('tenancy')]);
export const ociFingerprintSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^([0-9a-f]{2}:){15}[0-9a-f]{2}$/, { message: 'Fingerabdruck erwartet (aa:bb:…)' });
/** PEM private key of the API signing key (RSA, unencrypted). */
export const ociPrivateKeySchema = z
  .string()
  .max(8000)
  .transform((v) => v.replace(/\r\n/g, '\n').trim())
  .pipe(
    z
      .string()
      .regex(
        /^-----BEGIN (RSA )?PRIVATE KEY-----\n[A-Za-z0-9+/=\n]{200,7000}\n-----END (RSA )?PRIVATE KEY-----$/,
        { message: 'Privater Schlüssel im PEM-Format erwartet' },
      ),
  );

const allowedSizes = z.array(cloudSizeIdSchema).max(40);

const regionOf = <T extends readonly [string, ...string[]]>(list: T) => z.enum(list);

export const hetznerSettingsRequestSchema = z.strictObject({
  apiToken: hetznerTokenSchema.optional(),
  region: regionOf(HETZNER_REGIONS).optional(),
  allowedSizes: allowedSizes.optional(),
});
export const digitaloceanSettingsRequestSchema = z.strictObject({
  apiToken: digitaloceanTokenSchema.optional(),
  region: regionOf(DIGITALOCEAN_REGIONS).optional(),
  allowedSizes: allowedSizes.optional(),
});
export const vultrSettingsRequestSchema = z.strictObject({
  apiToken: vultrApiKeySchema.optional(),
  region: regionOf(VULTR_REGIONS).optional(),
  allowedSizes: allowedSizes.optional(),
});
export const oracleSettingsRequestSchema = z.strictObject({
  tenancyId: ociTenancySchema.optional(),
  userId: ociUserSchema.optional(),
  compartmentId: ociCompartmentSchema.optional(),
  fingerprint: ociFingerprintSchema.optional(),
  privateKey: ociPrivateKeySchema.optional(),
  region: regionOf(OCI_REGIONS).optional(),
  allowedSizes: allowedSizes.optional(),
});

export const CLOUD_PROVIDER_SETTINGS_REQUEST = {
  hetzner: hetznerSettingsRequestSchema,
  digitalocean: digitaloceanSettingsRequestSchema,
  vultr: vultrSettingsRequestSchema,
  oracle: oracleSettingsRequestSchema,
} as const;

/** Union of every field a provider settings request can carry. */
export interface CloudProviderSettingsRequest {
  apiToken?: string | undefined;
  tenancyId?: string | undefined;
  userId?: string | undefined;
  compartmentId?: string | undefined;
  fingerprint?: string | undefined;
  privateKey?: string | undefined;
  region?: string | undefined;
  allowedSizes?: string[] | undefined;
}

/** Fields whose change needs step-up (identity and secrets; region and sizes do not). */
export const CLOUD_PROVIDER_STEP_UP_FIELDS = [
  'apiToken',
  'tenancyId',
  'userId',
  'compartmentId',
  'fingerprint',
  'privateKey',
] as const satisfies readonly (keyof CloudProviderSettingsRequest)[];

export function providerUpdateNeedsStepUp(req: CloudProviderSettingsRequest): boolean {
  return CLOUD_PROVIDER_STEP_UP_FIELDS.some((k) => req[k] !== undefined);
}

// GET /api/cloud/<provider> -> settings (no secrets)
export const cloudProviderSettingsSchema = z.strictObject({
  provider: cloudExtraProviderSchema,
  region: z.string(),
  /** Empty: every size of the list may be ordered. */
  allowedSizes: z.array(z.string()),
  /** Token / API key / private key stored (never returned). */
  secretSet: z.boolean(),
  /** Oracle only (else null): identity, not secret. */
  tenancyId: z.string().nullable(),
  userId: z.string().nullable(),
  compartmentId: z.string().nullable(),
  fingerprint: z.string().nullable(),
  status: z.enum(['ok', 'error', 'off']),
  error: z.enum(CLOUD_ERRORS).nullable(),
  lastOkAt: z.iso.datetime().nullable(),
  billedWhileOff: z.boolean(),
});
export type CloudProviderSettings = z.infer<typeof cloudProviderSettingsSchema>;

// POST /api/cloud/<provider>/test -> settings; DELETE /api/cloud/<provider> (step-up) -> 204

// GET /api/cloud/<provider>/prices?region=&diskGb=&publicIp=
export const cloudProviderPricesQuerySchema = z.strictObject({
  region: z.string().max(40).optional(),
  diskGb: z.coerce.number().int().min(10).max(1000).optional(),
  publicIp: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});
export const cloudSizeOfferSchema = z.strictObject({
  size: z.string(),
  vcpus: z.number(),
  ramGb: z.number(),
  freeTier: z.boolean(),
  shared: z.boolean(),
  /** Outside the allowed sizes of the settings: shown, not orderable. */
  allowed: z.boolean(),
  cost: cloudCostSchema,
});
export const cloudProviderPricesResponseSchema = z.strictObject({
  provider: cloudExtraProviderSchema,
  region: z.string(),
  regions: z.array(z.strictObject({ id: z.string(), label: z.string() })),
  fetchedAt: z.iso.datetime().nullable(),
  /** Date of the static table when the sizes come from it. */
  priceDate: z.string(),
  billedWhileOff: z.boolean(),
  sizes: z.array(cloudSizeOfferSchema),
});
export type CloudProviderPricesResponse = z.infer<typeof cloudProviderPricesResponseSchema>;

// ---- budget over all clouds -----------------------------------------------------------------

// PUT /api/cloud/budget { limitEur?, hardStop? } -> CloudBudget. Step-up when it lifts a
// reached limit (raising the limit or switching the hard stop off while over budget).
export const cloudBudgetUpdateRequestSchema = z
  .strictObject({
    limitEur: z.number().min(1).max(10_000).optional(),
    /** At 100 %: no orders, running machines are put to sleep (not deleted). */
    hardStop: z.boolean().optional(),
  })
  .refine((v) => v.limitEur !== undefined || v.hardStop !== undefined, {
    message: 'Mindestens ein Feld',
  });
export type CloudBudgetUpdateRequest = z.infer<typeof cloudBudgetUpdateRequestSchema>;

export const cloudProviderBudgetSchema = z.strictObject({
  provider: z.enum(['azure', ...CLOUD_EXTRA_PROVIDERS]),
  machines: z.number().int().nonnegative(),
  monthEur: z.number().nonnegative(),
  forecastEur: z.number().nonnegative(),
});
export type CloudProviderBudget = z.infer<typeof cloudProviderBudgetSchema>;

// ---- machine settings -----------------------------------------------------------------------

/** "HH:MM" (24 h, HZ_TIMEZONE). */
export const cloudOffAtSchema = z
  .string()
  .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, { message: 'Uhrzeit HH:MM erwartet' });
/** ISO weekdays, 1 = Montag ... 7 = Sonntag. Empty = every day. */
export const cloudOffDaysSchema = z
  .array(z.number().int().min(1).max(7))
  .max(7)
  .transform((d) => [...new Set(d)].sort((a, b) => a - b));

export const CLOUD_WEEKDAY_SHORT = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'] as const;

/** Auto-off at this time also stops games with players (they get the end time in the UI). */
export const cloudAutoOffSchema = z.strictObject({
  offAt: z.string().nullable(),
  offDays: z.array(z.number().int()),
});
export type CloudAutoOff = z.infer<typeof cloudAutoOffSchema>;

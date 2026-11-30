import {
  CLOUD_OS_RAM_GB,
  CLOUD_PRICE_TABLE_DATE,
  CLOUD_PROVIDER_LABELS,
  CLOUD_WEEKDAY_SHORT,
  USD_TO_EUR,
  cloudBudgetSchema,
  cloudMachineNameSchema,
  cloudOffAtSchema,
  cloudProviderPricesResponseSchema,
  cloudProviderSettingsSchema,
  digitaloceanTokenSchema,
  hetznerTokenSchema,
  ociCompartmentSchema,
  ociPrivateKeySchema,
  ociTenancySchema,
  ociUserSchema,
  vultrApiKeySchema,
  type CloudAutoOff,
  type CloudBudget,
  type CloudBudgetUpdateRequest,
  type CloudCost,
  type CloudExtraProvider,
  type CloudPendingGame,
  type CloudProviderPricesResponse,
  type CloudProviderSettings,
  type CloudProviderSettingsRequest,
  type ProviderMachineCreateRequest,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatEurHour, idleMinutesError, sizeSpec, type MachineErrors } from './cloud.js';
import { formatNumber } from './format.js';
import { parseNumber } from './games.js';
import { tr } from '../i18n/dict.js';
import { getLang, localeOf } from '../i18n/lang.js';
import { cloudDict } from '../pages/cloud/i18n.js';

const t = tr(cloudDict);

/** M33: Hetzner, DigitalOcean, Vultr and Oracle next to Azure (one module each). */

export const providerKey = (p: CloudExtraProvider) => ['cloud', p] as const;
export const providerPricesKey = (p: CloudExtraProvider, q: ProviderPriceQuery) =>
  ['cloud', p, 'prices', q.region, q.diskGb ?? 0, q.publicIp] as const;

export interface ProviderPriceQuery {
  region: string;
  diskGb?: number | undefined;
  publicIp: boolean;
}

const noBody = { parse: (d: unknown): unknown => d };
const enc = encodeURIComponent;

export function fetchProvider(
  p: CloudExtraProvider,
  signal?: AbortSignal,
): Promise<CloudProviderSettings> {
  return api(`/api/cloud/${enc(p)}`, { schema: cloudProviderSettingsSchema, signal });
}

/** Token, key or identity changes need a code (api() asks on step_up_required). */
export function saveProvider(
  p: CloudExtraProvider,
  body: CloudProviderSettingsRequest,
): Promise<CloudProviderSettings> {
  return api(`/api/cloud/${enc(p)}`, {
    method: 'PUT',
    body,
    schema: cloudProviderSettingsSchema,
  });
}

export function testProvider(p: CloudExtraProvider): Promise<CloudProviderSettings> {
  return api(`/api/cloud/${enc(p)}/test`, {
    method: 'POST',
    body: {},
    schema: cloudProviderSettingsSchema,
  });
}

/** Removes the stored access (step-up); refused while machines of the provider exist. */
export async function removeProvider(p: CloudExtraProvider): Promise<void> {
  await api(`/api/cloud/${enc(p)}`, { method: 'DELETE', schema: noBody });
}

export function fetchProviderPrices(
  p: CloudExtraProvider,
  q: ProviderPriceQuery,
  signal?: AbortSignal,
): Promise<CloudProviderPricesResponse> {
  const params = new URLSearchParams({ region: q.region, publicIp: String(q.publicIp) });
  if (q.diskGb) params.set('diskGb', String(q.diskGb));
  return api(`/api/cloud/${enc(p)}/prices?${params.toString()}`, {
    schema: cloudProviderPricesResponseSchema,
    signal,
  });
}

/** Lifting a reached limit needs a code (api() asks). */
export function saveBudget(body: CloudBudgetUpdateRequest): Promise<CloudBudget> {
  return api('/api/cloud/budget', { method: 'PUT', body, schema: cloudBudgetSchema });
}

// ---------------------------------------------------------------------------
// Text

export function providerStatus(s: Pick<CloudProviderSettings, 'status'>): {
  status: Status;
  label: string;
} {
  if (s.status === 'ok') return { status: 'ok', label: t('connected') };
  if (s.status === 'error') return { status: 'crit', label: t('error') };
  return { status: 'off', label: t('notSetUp') };
}

export function billedWhileOffText(): string {
  return t('billedWhileOff');
}

/** "2026-11-01" as a date in the UI language (01.11.2026 or 01/11/2026). */
export function formatPriceDate(isoDay: string): string {
  const d = new Date(`${isoDay}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDay;
  return new Intl.DateTimeFormat(localeOf(getLang()), {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(d);
}

/** DigitalOcean and Vultr answer in USD; the rate is fixed with the price table. */
export function usdNote(): string {
  return t('usdNote', {
    rate: formatNumber(USD_TO_EUR, 2),
    date: formatPriceDate(CLOUD_PRICE_TABLE_DATE),
  });
}

/** Short weekday in the UI language, 1 = Monday. */
export function weekdayShort(day: number): string {
  const key = WEEKDAY_SHORT_KEYS[day - 1];
  return key ? t(key) : (CLOUD_WEEKDAY_SHORT[day - 1] ?? String(day));
}

/** Long weekday in the UI language, 1 = Monday. */
export function weekdayLong(day: number): string {
  const key = WEEKDAY_LONG_KEYS[day - 1];
  return key ? t(key) : String(day);
}

const WEEKDAY_SHORT_KEYS = [
  'monShort',
  'tueShort',
  'wedShort',
  'thuShort',
  'friShort',
  'satShort',
  'sunShort',
] as const;
const WEEKDAY_LONG_KEYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

/** "aus", "täglich um 23:00", "Mo, Di, Fr um 23:00". */
export function autoOffText(a: CloudAutoOff): string {
  if (!a.offAt) return t('autoOffOff');
  if (a.offDays.length === 0 || a.offDays.length === 7) return t('dailyAt', { offAt: a.offAt });
  const days = a.offDays.map(weekdayShort).join(', ');
  return t('daysAt', { days, offAt: a.offAt });
}

// ---------------------------------------------------------------------------
// Account form (write-only secrets)

export interface ProviderForm {
  apiToken: string;
  tenancyId: string;
  userId: string;
  compartmentId: string;
  privateKey: string;
  region: string;
  allowedSizes: string[];
}

export type ProviderFormErrors = Partial<Record<keyof ProviderForm, string>>;

export function providerToForm(s: CloudProviderSettings): ProviderForm {
  return {
    apiToken: '',
    tenancyId: s.tenancyId ?? '',
    userId: s.userId ?? '',
    compartmentId: s.compartmentId ?? '',
    privateKey: '',
    region: s.region,
    allowedSizes: [...s.allowedSizes],
  };
}

const TOKEN_CHECK: Record<
  Exclude<CloudExtraProvider, 'oracle'>,
  { schema: { safeParse: (v: unknown) => { success: boolean } }; error: string }
> = {
  hetzner: {
    schema: hetznerTokenSchema,
    get error() {
      return t('hetznerApiToken64');
    },
  },
  digitalocean: {
    schema: digitaloceanTokenSchema,
    get error() {
      return t('digitaloceanTokenExpectedDop');
    },
  },
  vultr: {
    schema: vultrApiKeySchema,
    get error() {
      return t('vultrApiKey36');
    },
  },
};

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');
}

/** Only changed fields go into the PUT; empty secret inputs mean "unchanged". */
export function buildProviderPatch(
  s: CloudProviderSettings,
  f: ProviderForm,
): { patch: CloudProviderSettingsRequest; errors: ProviderFormErrors } {
  const patch: CloudProviderSettingsRequest = {};
  const errors: ProviderFormErrors = {};
  if (s.provider === 'oracle') {
    const ids = [
      ['tenancyId', ociTenancySchema],
      ['userId', ociUserSchema],
      ['compartmentId', ociCompartmentSchema],
    ] as const;
    for (const [k, schema] of ids) {
      const v = f[k].trim();
      if (v === (s[k] ?? '')) continue;
      const r = schema.safeParse(v);
      if (!r.success) errors[k] = t('ocidExpected');
      else patch[k] = r.data;
    }
    if (f.privateKey.trim()) {
      const r = ociPrivateKeySchema.safeParse(f.privateKey);
      if (!r.success) errors.privateKey = t('privateRsaKeyIn');
      else patch.privateKey = r.data;
    }
  } else if (f.apiToken.trim()) {
    const check = TOKEN_CHECK[s.provider];
    const v = f.apiToken.trim();
    if (!check.schema.safeParse(v).success) errors.apiToken = check.error;
    else patch.apiToken = v;
  }
  if (f.region !== s.region) patch.region = f.region;
  if (!sameList(f.allowedSizes, s.allowedSizes)) patch.allowedSizes = [...f.allowedSizes];
  return { patch, errors };
}

// ---------------------------------------------------------------------------
// Order

export type ProviderOffer = CloudProviderPricesResponse['sizes'][number];

export interface ProviderSizeOption {
  size: string;
  vcpus: number;
  ramGb: number;
  cost: CloudCost;
  freeTier: boolean;
  disabledReason: string | null;
  label: string;
}

/** Cheapest first; too little RAM or outside the allowed sizes: disabled with the reason. */
export function providerSizeOptions(
  sizes: readonly ProviderOffer[],
  gameRamGb: number,
): ProviderSizeOption[] {
  const need = gameRamGb + CLOUD_OS_RAM_GB;
  return [...sizes]
    .sort((a, b) => a.cost.runningEurPerHour - b.cost.runningEurPerHour || a.ramGb - b.ramGb)
    .map((s) => {
      const reason = !s.allowed
        ? t('notAllowedInThe')
        : gameRamGb > 0 && s.ramGb < need
          ? t('notEnoughRamNeeds', { number: formatNumber(need) })
          : null;
      const label = [
        `${s.size} · ${sizeSpec(s)} · ${formatEurHour(s.cost.runningEurPerHour)}`,
        ...(s.freeTier ? [t('freeTier')] : []),
        ...(s.shared ? [t('sharedCpu')] : []),
        ...(reason ? [reason] : []),
      ].join(' · ');
      return {
        size: s.size,
        vcpus: s.vcpus,
        ramGb: s.ramGb,
        cost: s.cost,
        freeTier: s.freeTier,
        disabledReason: reason,
        label,
      };
    });
}

export interface ProviderDraft {
  provider: CloudExtraProvider;
  name: string;
  size: string;
  region: string;
  /** Oracle boot volume (GB); the others have the disk in the plan. */
  diskGb: 50 | 100 | 200;
  publicIp: boolean;
  idleMinutes: string;
  protected: boolean;
  offAt: string;
  offDays: number[];
}

export type ProviderDraftErrors = MachineErrors & Partial<Record<'offAt', string>>;

export function offAtError(raw: string): string | null {
  if (!raw.trim()) return null;
  return cloudOffAtSchema.safeParse(raw.trim()).success ? null : t('timeAsHhMm');
}

export function validateProviderDraft(
  d: ProviderDraft,
  taken: readonly string[] = [],
): { ok: true } | { ok: false; errors: ProviderDraftErrors } {
  const errors: ProviderDraftErrors = {};
  const name = d.name.trim();
  if (!cloudMachineNameSchema.safeParse(name).success) {
    errors.name = t('lowercaseLettersDigitsAnd');
  } else if (taken.includes(name)) errors.name = t('thisNameAlreadyExists');
  if (!d.size) errors.size = t('chooseASize');
  const idle = idleMinutesError(d.idleMinutes);
  if (idle) errors.idleMinutes = idle;
  const off = offAtError(d.offAt);
  if (off) errors.offAt = off;
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true };
}

/** Body of POST /api/cloud/machines for an extra provider, with the confirmed price. */
export function providerMachineBody(
  d: ProviderDraft,
  confirmEurPerHour: number,
  opts: { overBudget?: boolean; game?: CloudPendingGame } = {},
): ProviderMachineCreateRequest {
  return {
    provider: d.provider,
    name: d.name.trim(),
    size: d.size,
    region: d.region,
    ...(d.provider === 'oracle' ? { diskGb: d.diskGb } : {}),
    publicIp: d.publicIp,
    idleMinutes: parseNumber(d.idleMinutes || '0'),
    confirmEurPerHour,
    overBudget: opts.overBudget ?? false,
    protected: d.protected,
    offAt: d.offAt.trim() || null,
    offDays: d.offDays,
    ...(opts.game ? { game: opts.game } : {}),
  };
}

export function providerName(p: CloudExtraProvider): string {
  return CLOUD_PROVIDER_LABELS[p];
}

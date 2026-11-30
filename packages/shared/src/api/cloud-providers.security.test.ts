import { describe, expect, it } from 'vitest';
import { cloudMachineCreateRequestSchema, cloudMachineUpdateRequestSchema } from './cloud.js';
import {
  CLOUD_EXTRA_PROVIDERS,
  CLOUD_PROVIDER_HOSTS,
  CLOUD_PROVIDER_MODULE,
  CLOUD_PROVIDER_SETTINGS_REQUEST,
  cloudBudgetUpdateRequestSchema,
  cloudProviderPricesQuerySchema,
  cloudSizeIdSchema,
  digitaloceanTokenSchema,
  hetznerTokenSchema,
  ociFingerprintSchema,
  ociPrivateKeySchema,
  ociTenancySchema,
  providerUpdateNeedsStepUp,
  vultrApiKeySchema,
} from './cloud-providers.js';
import { MODULE_DEFAULTS, MODULES_ENABLE_STEP_UP } from './modules.js';

// Fake values built at run time so secret scanners do not flag them.
const HZ_TOKEN = 'h'.repeat(32) + '0'.repeat(32);
const DO_TOKEN = ['dop', 'v1', 'a'.repeat(64)].join('_');
const VULTR_KEY = 'V'.repeat(30) + '123456';

describe('provider modules', () => {
  it('are off by default and need step-up to switch on', () => {
    for (const p of CLOUD_EXTRA_PROVIDERS) {
      const mod = CLOUD_PROVIDER_MODULE[p];
      expect(MODULE_DEFAULTS[mod]).toBe(false);
      expect(MODULES_ENABLE_STEP_UP).toContain(mod);
    }
  });

  it('host allowlist holds exact provider API hosts only', () => {
    for (const p of CLOUD_EXTRA_PROVIDERS) {
      for (const h of CLOUD_PROVIDER_HOSTS[p]) {
        expect(h).toMatch(
          /^[a-z0-9.-]+\.(hetzner\.cloud|digitalocean\.com|vultr\.com|oraclecloud\.com)$/,
        );
        expect(h).not.toContain('*');
      }
    }
  });
});

describe('credentials', () => {
  it('accept the documented shapes only', () => {
    expect(hetznerTokenSchema.safeParse(HZ_TOKEN).success).toBe(true);
    expect(hetznerTokenSchema.safeParse(`${HZ_TOKEN}\n`).success).toBe(false);
    expect(digitaloceanTokenSchema.safeParse(DO_TOKEN).success).toBe(true);
    expect(digitaloceanTokenSchema.safeParse(DO_TOKEN.toUpperCase()).success).toBe(false);
    expect(vultrApiKeySchema.safeParse(VULTR_KEY).success).toBe(true);
    expect(vultrApiKeySchema.safeParse(VULTR_KEY.slice(1)).success).toBe(false);
    expect(ociTenancySchema.safeParse('ocid1.tenancy.oc1..' + 'a'.repeat(60)).success).toBe(true);
    expect(ociTenancySchema.safeParse('ocid1.user.oc1..' + 'a'.repeat(60)).success).toBe(false);
    expect(ociFingerprintSchema.parse('AA:' + 'bb:'.repeat(14) + 'cc')).toBe(
      'aa:' + 'bb:'.repeat(14) + 'cc',
    );
  });

  it('refuse an encrypted or non-PEM private key', () => {
    const body = 'A'.repeat(300);
    const pem = (tag: string) => `-----BEGIN ${tag}-----\n${body}\n-----END ${tag}-----`;
    expect(ociPrivateKeySchema.safeParse(pem('PRIVATE KEY')).success).toBe(true);
    expect(ociPrivateKeySchema.safeParse(pem('ENCRYPTED PRIVATE KEY')).success).toBe(false);
    expect(ociPrivateKeySchema.safeParse(pem('OPENSSH PRIVATE KEY')).success).toBe(false);
    expect(ociPrivateKeySchema.safeParse('x'.repeat(9000)).success).toBe(false);
  });

  it('settings bodies are strict: no unknown fields, no foreign region', () => {
    const hz = CLOUD_PROVIDER_SETTINGS_REQUEST.hetzner;
    expect(hz.safeParse({ region: 'fsn1' }).success).toBe(true);
    expect(hz.safeParse({ region: 'ash' }).success).toBe(false);
    expect(hz.safeParse({ apiUrl: 'https://evil.example' }).success).toBe(false);
    expect(
      CLOUD_PROVIDER_SETTINGS_REQUEST.oracle.safeParse({ region: 'us-ashburn-1' }).success,
    ).toBe(false);
  });

  it('identity and secret changes need step-up, region and sizes do not', () => {
    expect(providerUpdateNeedsStepUp({ region: 'fsn1', allowedSizes: ['cx23'] })).toBe(false);
    expect(providerUpdateNeedsStepUp({ apiToken: HZ_TOKEN })).toBe(true);
    expect(providerUpdateNeedsStepUp({ compartmentId: 'x' })).toBe(true);
    expect(providerUpdateNeedsStepUp({ privateKey: 'x' })).toBe(true);
  });
});

describe('orders and machine settings', () => {
  const base = { name: 'hz-test', confirmEurPerHour: 0.01 };

  it('size ids cannot carry paths or query parts', () => {
    for (const bad of ['../x', 'a/b', 'a?b', 'a b', '', 'a'.repeat(65)])
      expect(cloudSizeIdSchema.safeParse(bad).success).toBe(false);
  });

  it('provider orders are validated per provider', () => {
    expect(
      cloudMachineCreateRequestSchema.safeParse({ ...base, provider: 'hetzner', size: 'cx23' })
        .success,
    ).toBe(true);
    expect(
      cloudMachineCreateRequestSchema.safeParse({ ...base, provider: 'aws', size: 'cx23' }).success,
    ).toBe(false);
    expect(
      cloudMachineCreateRequestSchema.safeParse({
        ...base,
        provider: 'oracle',
        size: 'E4.Flex-1-8',
        diskGb: 75,
      }).success,
    ).toBe(false);
    expect(
      cloudMachineCreateRequestSchema.safeParse({
        ...base,
        provider: 'vultr',
        size: 'vc2-1c-1gb',
        region: 'fra/../x',
      }).success,
    ).toBe(false);
  });

  it('auto-off time and days are checked', () => {
    expect(cloudMachineUpdateRequestSchema.safeParse({ offAt: '23:30' }).success).toBe(true);
    expect(cloudMachineUpdateRequestSchema.safeParse({ offAt: '24:00' }).success).toBe(false);
    expect(cloudMachineUpdateRequestSchema.safeParse({ offDays: [0] }).success).toBe(false);
    expect(cloudMachineUpdateRequestSchema.parse({ offDays: [5, 1, 5] }).offDays).toEqual([1, 5]);
    expect(cloudMachineUpdateRequestSchema.safeParse({}).success).toBe(false);
  });

  it('budget and price queries are bounded', () => {
    expect(cloudBudgetUpdateRequestSchema.safeParse({}).success).toBe(false);
    expect(cloudBudgetUpdateRequestSchema.safeParse({ limitEur: 0 }).success).toBe(false);
    expect(cloudBudgetUpdateRequestSchema.safeParse({ limitEur: 20_000 }).success).toBe(false);
    expect(cloudProviderPricesQuerySchema.safeParse({ diskGb: '5000' }).success).toBe(false);
    expect(cloudProviderPricesQuerySchema.safeParse({ extra: '1' }).success).toBe(false);
  });
});

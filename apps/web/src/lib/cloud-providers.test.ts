import { describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../i18n/lang.js';
import { provider, providerPrices } from '../test-cloud.js';
import {
  autoOffText,
  usdNote,
  buildProviderPatch,
  providerMachineBody,
  providerSizeOptions,
  providerToForm,
  validateProviderDraft,
  type ProviderDraft,
} from './cloud-providers.js';

// Fake token built at run time so secret scanners do not flag it.
const HZ_TOKEN = 'h'.repeat(32) + '0'.repeat(32);

describe('provider account form', () => {
  it('empty secret means unchanged; only changed fields are sent', () => {
    const s = provider();
    const f = providerToForm(s);
    expect(f.apiToken).toBe('');
    expect(buildProviderPatch(s, f)).toEqual({ patch: {}, errors: {} });
    expect(buildProviderPatch(s, { ...f, region: 'nbg1', allowedSizes: ['cx33'] }).patch).toEqual({
      region: 'nbg1',
      allowedSizes: ['cx33'],
    });
    expect(buildProviderPatch(s, { ...f, apiToken: HZ_TOKEN }).patch).toEqual({
      apiToken: HZ_TOKEN,
    });
    expect(buildProviderPatch(s, { ...f, apiToken: 'short' }).errors.apiToken).toContain('64');
  });

  it('Oracle checks OCIDs and the key', () => {
    const s = provider({ provider: 'oracle', region: 'eu-frankfurt-1' });
    const f = providerToForm(s);
    const r = buildProviderPatch(s, { ...f, tenancyId: 'nope', privateKey: 'nope' });
    expect(Object.keys(r.errors).sort()).toEqual(['privateKey', 'tenancyId']);
    expect(r.patch).toEqual({});
  });
});

describe('provider order', () => {
  const draft: ProviderDraft = {
    provider: 'oracle',
    name: 'hz-oci',
    size: 'E4.Flex-1-8',
    region: 'eu-frankfurt-1',
    diskGb: 100,
    publicIp: false,
    idleMinutes: '15',
    protected: true,
    offAt: '23:00',
    offDays: [1, 2],
  };

  it('sizes outside the allowlist are disabled with the reason, cheapest first', () => {
    const o = providerSizeOptions(providerPrices().sizes, 0);
    expect(o.map((x) => x.size)).toEqual(['cx23', 'cx33']);
    expect(o[0]?.disabledReason).toBe('in den Einstellungen nicht freigegeben');
    expect(o[1]?.disabledReason).toBeNull();
    expect(providerSizeOptions(providerPrices().sizes, 8)[1]?.disabledReason).toContain(
      'zu wenig RAM',
    );
  });

  it('body carries the settings; disk only for Oracle', () => {
    const b = providerMachineBody(draft, 0.02);
    expect(b).toMatchObject({
      provider: 'oracle',
      diskGb: 100,
      protected: true,
      offAt: '23:00',
      offDays: [1, 2],
      publicIp: false,
      idleMinutes: 15,
      confirmEurPerHour: 0.02,
    });
    expect(
      providerMachineBody({ ...draft, provider: 'vultr', offAt: '' }, 0.02),
    ).not.toHaveProperty('diskGb');
    expect(providerMachineBody({ ...draft, offAt: ' ' }, 0.02).offAt).toBeNull();
  });

  it('validates name, time and idle minutes', () => {
    expect(validateProviderDraft(draft)).toEqual({ ok: true });
    const bad = validateProviderDraft({ ...draft, name: 'X', offAt: '25:00', idleMinutes: '-1' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(Object.keys(bad.errors).sort()).toEqual(['idleMinutes', 'name', 'offAt']);
    expect(validateProviderDraft(draft, ['hz-oci']).ok).toBe(false);
  });

  it('auto-off text', () => {
    expect(autoOffText({ offAt: null, offDays: [] })).toBe('aus');
    expect(autoOffText({ offAt: '23:00', offDays: [] })).toBe('täglich um 23:00');
    expect(autoOffText({ offAt: '06:15', offDays: [1, 7] })).toBe('Mo, So um 06:15');
    expect(usdNote()).toBe(
      'Preise in USD vom Anbieter, umgerechnet mit 1 USD = 0,86 € (Stand 27.11.2026), ohne USt.',
    );
  });

  it('auto-off text in English (M42)', () => {
    resetLanguageForTests('en');
    try {
      expect(autoOffText({ offAt: '06:15', offDays: [1, 7] })).toBe('Mon, Sun at 06:15');
      expect(usdNote()).toBe(
        'Prices in USD from the provider, converted at 1 USD = 0.86 € (as of 27/11/2026), without VAT.',
      );
    } finally {
      resetLanguageForTests('de');
    }
  });
});

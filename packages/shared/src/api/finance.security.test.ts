import { describe, expect, it } from 'vitest';
import {
  detectGoalImageType,
  financeSettingsNeedsStepUp,
  financeSettingsUpdateSchema,
  goalCreateSchema,
  goalDepositSchema,
  parseAmountToCents,
} from './finance.js';

describe('parseAmountToCents', () => {
  it('converts decimal strings exactly', () => {
    expect(parseAmountToCents('1234.50')).toBe(123450);
    expect(parseAmountToCents('-0.07')).toBe(-7);
    expect(parseAmountToCents('0.105')).toBe(11);
    expect(parseAmountToCents('-0.105')).toBe(-11);
    expect(parseAmountToCents('12')).toBe(1200);
    expect(parseAmountToCents('0.000000000000')).toBe(0);
    expect(parseAmountToCents(19.99)).toBe(1999);
  });
  it('rejects everything else', () => {
    for (const v of [
      '',
      '1,5',
      '1e5',
      'NaN',
      '0x10',
      '1.2.3',
      ' - 1',
      null,
      undefined,
      {},
      Infinity,
    ]) {
      expect(parseAmountToCents(v)).toBeNull();
    }
  });
});

describe('finance settings', () => {
  it('needs step-up for every URL, token or CA change', () => {
    const t = 'a'.repeat(40);
    expect(financeSettingsNeedsStepUp({ firefly: { url: 'http://127.0.0.1:8080' } })).toBe(true);
    expect(financeSettingsNeedsStepUp({ ghostfolio: { token: t } })).toBe(true);
    expect(financeSettingsNeedsStepUp({ firefly: { caCert: null } })).toBe(true);
    expect(financeSettingsNeedsStepUp({ firefly: {} })).toBe(false);
  });
  it('rejects link-local, user info and odd tokens', () => {
    const bad = [
      { firefly: { url: 'http://169.254.169.254/' } },
      { firefly: { url: 'http://user:pw@firefly.lan/' } },
      { firefly: { url: 'file:///etc/passwd' } },
      { firefly: { token: 'short' } },
      { firefly: { token: `${'a'.repeat(20)}\nX-Evil: 1` } },
      { firefly: { url: 'http://firefly.lan', extra: 1 } },
      {},
    ];
    for (const b of bad) expect(financeSettingsUpdateSchema.safeParse(b).success).toBe(false);
  });
});

describe('goals', () => {
  const base = {
    name: 'Motorrad',
    targetCents: 800_000,
    source: { kind: 'manual', savedCents: 0 },
    preset: 'motorrad',
  };
  it('accepts a normal goal', () => {
    expect(goalCreateSchema.safeParse(base).success).toBe(true);
    expect(
      goalCreateSchema.safeParse({
        ...base,
        source: { kind: 'firefly_piggy', piggyBankId: '12' },
        deadline: '2027-06-01',
      }).success,
    ).toBe(true);
  });
  it('rejects markup, control characters, unknown presets and bad ids', () => {
    for (const g of [
      { ...base, name: '<img src=x onerror=alert(1)>' },
      { ...base, name: 'a\u0000b' },
      { ...base, name: '' },
      { ...base, preset: '../../etc' },
      { ...base, targetCents: 0 },
      { ...base, targetCents: 1.5 },
      { ...base, source: { kind: 'firefly_piggy', piggyBankId: '1; DROP' } },
      { ...base, source: { kind: 'shell', cmd: 'x' } },
      { ...base, deadline: '2027-13-40' },
    ]) {
      expect(goalCreateSchema.safeParse(g).success).toBe(false);
    }
    expect(goalDepositSchema.safeParse({ amountCents: 0 }).success).toBe(false);
  });
});

describe('detectGoalImageType', () => {
  it('detects png, jpeg and webp by magic bytes and refuses svg/html', () => {
    expect(
      detectGoalImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe('image/png');
    expect(detectGoalImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(detectGoalImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe(
      'image/webp',
    );
    expect(detectGoalImageType(new TextEncoder().encode('<svg onload=alert(1)>'))).toBeNull();
    expect(detectGoalImageType(new TextEncoder().encode('<html>'))).toBeNull();
    expect(detectGoalImageType(new Uint8Array())).toBeNull();
  });
});

import type { Goal } from '@hz/shared';
import type { Clock } from '../clock.js';
import type {
  FfAccount,
  FfBalanceResult,
  FfCategory,
  FfPiggy,
  FfSummary,
  FireflyApi,
} from './firefly.js';
import type { GfPortfolio, GhostfolioApi } from './ghostfolio.js';
import { NO_CATEGORY } from './firefly.js';
import { addMonths, currentMonth, monthRange } from './months.js';

/**
 * HZ_DEMO=1 only: an Austrian household instead of Firefly III and Ghostfolio
 * (screenshots, e2e). Used only while the real service is not configured.
 */

const DAY = 24 * 60 * 60_000;

/** Stable 0..1 per month and key, so a month always shows the same numbers. */
function wobble(month: string, key: string): number {
  let h = 2166136261;
  for (const ch of `${month}:${key}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return (h % 1000) / 1000;
}

const CATEGORIES: { name: string; base: number; spread: number }[] = [
  { name: 'Miete', base: 98_000, spread: 0 },
  { name: 'Lebensmittel', base: 46_000, spread: 14_000 },
  { name: 'Tanken', base: 11_000, spread: 7_000 },
  { name: 'Strom & Gas', base: 10_900, spread: 2_500 },
  { name: 'Versicherungen', base: 8_460, spread: 0 },
  { name: 'Freizeit', base: 12_000, spread: 16_000 },
  { name: 'Handy & Internet', base: 5_490, spread: 0 },
  { name: 'Motorrad', base: 3_000, spread: 9_000 },
  { name: NO_CATEGORY, base: 2_500, spread: 6_000 },
];

const SALARY = 312_000;

function demoCategories(month: string): FfCategory[] {
  return CATEGORIES.map((c) => ({
    name: c.name,
    currency: 'EUR',
    expenseCents: c.base + Math.round(wobble(month, c.name) * c.spread),
  }));
}

function demoIncome(month: string): number {
  const m = Number(month.slice(5, 7));
  // Urlaubsgeld (June) and Weihnachtsgeld (November): the 13th and 14th salary.
  return SALARY + (m === 6 || m === 11 ? SALARY : 0) + Math.round(wobble(month, 'extra') * 4_000);
}

/** Demo balances set with setBalance (in memory, per process). */
const demoBalances = new Map<string, number>();

export class DemoFirefly implements FireflyApi {
  constructor(private readonly now: Clock) {}

  setBalance(accountId: string, targetCents: number, today: string): Promise<FfBalanceResult> {
    demoBalances.set(accountId, targetCents);
    return Promise.resolve({
      balanceCents: targetCents,
      openingBalanceCents: targetCents,
      openingBalanceDate: today,
    });
  }

  version(): Promise<string | null> {
    return Promise.resolve('demo');
  }

  accounts(): Promise<FfAccount[]> {
    return Promise.resolve(
      this.baseAccounts().map((a) => ({
        ...a,
        balanceCents: demoBalances.get(a.id) ?? a.balanceCents,
      })),
    );
  }

  private baseAccounts(): FfAccount[] {
    return [
      {
        id: '1',
        name: 'Girokonto Erste Bank',
        balanceCents: 348_217,
        currency: 'EUR',
        iban: 'AT482011100000004711',
      },
      {
        id: '2',
        name: 'Sparkonto Bank Austria',
        balanceCents: 1_235_000,
        currency: 'EUR',
        iban: 'AT611200000000008150',
      },
      {
        id: '3',
        name: 'Trade Republic Verrechnungskonto',
        balanceCents: 120_456,
        currency: 'EUR',
        iban: 'DE10100110012620009999',
      },
      { id: '4', name: 'Bargeld', balanceCents: 8_540, currency: 'EUR', iban: null },
    ];
  }

  piggyBanks(): Promise<FfPiggy[]> {
    return Promise.resolve([
      { id: '1', name: 'Motorrad', currentCents: 485_000, targetCents: 1_290_000, currency: 'EUR' },
      {
        id: '2',
        name: 'Urlaub Kroatien',
        currentCents: 120_000,
        targetCents: 240_000,
        currency: 'EUR',
      },
    ]);
  }

  summary(start: string): Promise<FfSummary[]> {
    const month = start.slice(0, 7);
    if (month > currentMonth(this.now())) return Promise.resolve([]);
    const expense = demoCategories(month).reduce((a, c) => a + c.expenseCents, 0);
    return Promise.resolve([
      { currency: 'EUR', incomeCents: demoIncome(month), expenseCents: expense },
    ]);
  }

  categories(start: string): Promise<FfCategory[]> {
    const month = start.slice(0, 7);
    return Promise.resolve(month > currentMonth(this.now()) ? [] : demoCategories(month));
  }

  lastTransactionAt(accountId: string): Promise<number | null> {
    const ago: Record<string, number> = { '1': 1, '2': 3, '3': 12, '4': 30 };
    return Promise.resolve(this.now() - (ago[accountId] ?? 1) * DAY);
  }
}

export class DemoGhostfolio implements GhostfolioApi {
  version(): Promise<string | null> {
    return Promise.resolve('demo');
  }

  portfolio(): Promise<GfPortfolio> {
    return Promise.resolve({
      valueCents: 1_843_025,
      investedCents: 1_500_000,
      performance: 0.2287,
      currency: 'EUR',
    });
  }
}

/** Goals written once in demo mode when none are stored. */
export function demoGoals(now: number): Goal[] {
  const month = currentMonth(now);
  const base = {
    hasImage: false,
    archived: false,
    reachedAt: null,
    createdAt: now - 120 * DAY,
  };
  return [
    {
      ...base,
      id: 'g_demomotorrad',
      name: 'Motorrad',
      targetCents: 1_290_000,
      source: { kind: 'firefly_piggy', piggyBankId: '1' },
      preset: 'motorrad',
      deadline: monthRange(addMonths(month, 8)).end,
      monthlyCents: 60_000,
      order: 0,
      deposits: [],
    },
    {
      ...base,
      id: 'g_demonotgrosc',
      name: 'Notgroschen',
      targetCents: 900_000,
      source: { kind: 'manual', savedCents: 650_000 },
      preset: 'notgroschen',
      deadline: null,
      monthlyCents: 25_000,
      order: 1,
      deposits: [
        { at: now - 5 * DAY, amountCents: 25_000, note: 'Dauerauftrag' },
        { at: now - 35 * DAY, amountCents: 25_000, note: 'Dauerauftrag' },
        { at: now - 65 * DAY, amountCents: 40_000, note: 'Weihnachtsgeld' },
      ],
    },
    {
      ...base,
      id: 'g_demolaptop01',
      name: 'Neuer Laptop',
      targetCents: 140_000,
      source: { kind: 'manual', savedCents: 140_000 },
      preset: 'laptop',
      deadline: null,
      monthlyCents: null,
      order: 2,
      reachedAt: now - 10 * DAY,
      deposits: [{ at: now - 10 * DAY, amountCents: 40_000, note: null }],
    },
  ];
}

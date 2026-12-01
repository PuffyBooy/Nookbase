import type {
  FinanceOverview,
  FinanceServiceSettings,
  FinanceSettings,
  GoalView,
} from '@hz/shared';

/** Finanzen fixtures (M43) for unit tests, shaped like the core's demo data. */

export function service(over: Partial<FinanceServiceSettings> = {}): FinanceServiceSettings {
  return {
    url: 'https://firefly.tail1234.ts.net',
    tokenSet: true,
    caCertSet: false,
    lastOkAt: Date.parse('2026-11-29T16:00:00Z'),
    lastError: null,
    ...over,
  };
}

export function financeSettings(over: Partial<FinanceSettings> = {}): FinanceSettings {
  return {
    firefly: service(),
    ghostfolio: service({ url: 'https://ghostfolio.tail1234.ts.net' }),
    suggestions: [],
    ...over,
  };
}

export function goal(over: Partial<GoalView> = {}): GoalView {
  return {
    id: 'g_motorrad0001',
    name: 'Motorrad',
    targetCents: 800_000,
    source: { kind: 'firefly_piggy', piggyBankId: '3' },
    preset: 'motorrad',
    deadline: null,
    monthlyCents: 30_000,
    hasImage: false,
    archived: false,
    order: 0,
    createdAt: Date.parse('2026-03-01T10:00:00Z'),
    reachedAt: null,
    deposits: [],
    currentCents: 342_000,
    progress: 0.4275,
    forecastMonth: '2027-03',
    neededPerMonthCents: null,
    paceCents: 30_000,
    paceSource: 'plan',
    sourceError: null,
    ...over,
  };
}

export function overview(over: Partial<FinanceOverview> = {}): FinanceOverview {
  const months = Array.from({ length: 12 }, (_, i) => {
    const m = ((11 + i) % 12) + 1;
    const y = i < 1 ? 2025 : 2026;
    return {
      month: `${y}-${String(m).padStart(2, '0')}`,
      incomeCents: 284_000 + i * 1_000,
      expenseCents: 210_000 + (i % 3) * 15_050,
    };
  });
  return {
    month: '2026-11',
    currency: 'EUR',
    firefly: { ok: true, error: null },
    ghostfolio: { ok: true, error: null },
    incomeCents: 295_000,
    expenseCents: 224_050,
    netCents: 70_950,
    savingsRate: 0.2405,
    balanceCents: 1_234_550,
    netWorthCents: 2_434_550,
    months,
    categories: [
      { name: 'Lebensmittel', expenseCents: 54_020, prevExpenseCents: 45_000 },
      { name: 'Wohnen', expenseCents: 95_000, prevExpenseCents: 95_000 },
      { name: 'Restaurant', expenseCents: 12_000, prevExpenseCents: 16_000 },
    ],
    accounts: [
      {
        id: '1',
        name: 'Erste Girokonto',
        balanceCents: 434_550,
        currency: 'EUR',
        ibanEnd: '1234',
        lastTransactionAt: Date.parse('2026-11-28T09:00:00Z'),
        stale: false,
      },
      {
        id: '2',
        name: 'Bank Austria Sparkonto',
        balanceCents: 800_000,
        currency: 'EUR',
        ibanEnd: '9876',
        lastTransactionAt: Date.parse('2026-11-12T09:00:00Z'),
        stale: true,
      },
    ],
    portfolio: {
      valueCents: 1_200_000,
      investedCents: 1_000_000,
      performance: 0.2,
      currency: 'EUR',
    },
    hints: [
      { kind: 'category_up', subject: 'Lebensmittel', amountCents: 9_020, ratio: 20 },
      { kind: 'stale_account', subject: 'Bank Austria Sparkonto', amountCents: null, ratio: null },
    ],
    fetchedAt: Date.parse('2026-11-29T16:04:00Z'),
    ...over,
  };
}

import { statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  accountBalanceResultSchema,
  STEP_UP_MINUTES,
  FINANCE_MAX_GOALS,
  FINANCE_SYNC_ALERT_KEY,
  financeGoalAlertKey,
  financeOverviewSchema,
  financeSettingsSchema,
  financeSourcesSchema,
  financeStaleAlertKey,
  financeTestResultSchema,
  goalListSchema,
  goalViewSchema,
  type GoalView,
} from '@hz/shared';
import { GOALS_SETTING, goalView, newGoalId } from '../src/finance/goals.js';
import { addMonths, monthDiff, monthRange, monthsEnding } from '../src/finance/months.js';
import {
  defaultFireflyData,
  FakeServer,
  fireflyHandler,
  FF_TOKEN,
  GF_TOKEN,
  ghostfolioHandler,
  PNG,
  JPEG,
  WEBP,
  withFinance,
  type FinanceSetup,
} from './finance-helpers.js';
import { T0 } from './helpers.js';

let s: FinanceSetup | undefined;
const fakes: FakeServer[] = [];

afterEach(async () => {
  await s?.t.app.close();
  s = undefined;
  for (const f of fakes.splice(0)) await f.stop();
});

async function fake(handler: Parameters<FakeServer['start']>[0]): Promise<FakeServer> {
  const f = await new FakeServer().start(handler);
  fakes.push(f);
  return f;
}

async function setupFull(opts: Parameters<typeof withFinance>[0] = {}): Promise<{
  s: FinanceSetup;
  ff: FakeServer;
  gf: FakeServer;
}> {
  const ff = await fake(fireflyHandler(defaultFireflyData(T0)));
  const gf = await fake(ghostfolioHandler({ value: 18430.25, invested: 15000, perf: 0.2287 }));
  s = await withFinance(opts);
  const res = await s.configure({
    firefly: { url: ff.url, token: FF_TOKEN },
    ghostfolio: { url: gf.url, token: GF_TOKEN },
  });
  expect(res.statusCode).toBe(200);
  await s.svc.idle();
  return { s, ff, gf };
}

async function createGoal(x: FinanceSetup, body: Record<string, unknown>): Promise<GoalView> {
  const res = await x.req('POST', '/api/finance/goals', body);
  expect(res.statusCode, res.body).toBe(200);
  return goalViewSchema.parse(res.json());
}

describe('finance months and goal math', () => {
  it('month helpers', () => {
    expect(addMonths('2026-11', 2)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(monthDiff('2026-11', '2027-06')).toBe(7);
    expect(monthRange('2028-02')).toEqual({ start: '2028-02-01', end: '2028-02-29' });
    expect(monthsEnding('2026-02', 3)).toEqual(['2025-12', '2026-01', '2026-02']);
  });

  it('goal ids are g_ + 12 [a-z0-9]', () => {
    const ids = new Set(Array.from({ length: 200 }, () => newGoalId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^g_[a-z0-9]{12}$/);
  });

  it('forecast from monthlyCents, needed per month for a deadline', () => {
    const v = goalView(
      {
        id: 'g_aaaaaaaaaaaa',
        name: 'Motorrad',
        targetCents: 1_290_000,
        source: { kind: 'firefly_piggy', piggyBankId: '7' },
        preset: 'motorrad',
        deadline: '2027-06-30',
        monthlyCents: 50_000,
        hasImage: false,
        archived: false,
        order: 0,
        createdAt: T0,
        reachedAt: null,
        deposits: [],
      },
      { cents: 485_050, error: null },
      T0,
    );
    // 804 950 left at 500 € a month: 17 months.
    expect(v.forecastMonth).toBe('2028-04');
    expect([v.paceCents, v.paceSource]).toEqual([50_000, 'plan']);
    // 7 months to June 2027.
    expect(v.neededPerMonthCents).toBe(Math.ceil(804_950 / 7));
    expect(v.progress).toBeCloseTo(485_050 / 1_290_000, 10);
  });
});

describe('finance overview (Firefly + Ghostfolio attrappe)', () => {
  it('computes the month cent-exact, 12 months, categories, accounts, depot and hints', async () => {
    const { s: x, ff } = await setupFull();
    const res = await x.req('GET', '/api/finance/overview');
    expect(res.statusCode, res.body).toBe(200);
    const o = financeOverviewSchema.parse(res.json());
    expect(o.month).toBe('2026-11');
    expect(o.currency).toBe('EUR');
    expect(o.firefly).toEqual({ ok: true, error: null });
    expect(o.ghostfolio).toEqual({ ok: true, error: null });
    expect(o.incomeCents).toBe(312_000);
    expect(o.expenseCents).toBe(245_035);
    expect(o.netCents).toBe(66_965);
    expect(o.savingsRate).toBe(66_965 / 312_000);
    // 2345.67 + 10000.005 (rounded half up) ; the USD account is listed but not summed.
    expect(o.balanceCents).toBe(234_567 + 1_000_001);
    expect(o.portfolio).toEqual({
      valueCents: 1_843_025,
      investedCents: 1_500_000,
      performance: 0.2287,
      currency: 'EUR',
    });
    expect(o.netWorthCents).toBe(1_234_568 + 1_843_025);
    expect(o.months).toHaveLength(12);
    expect(o.months[0]).toEqual({ month: '2025-12', incomeCents: 624_000, expenseCents: 300_099 });
    expect(o.months[10]).toEqual({ month: '2026-10', incomeCents: 312_000, expenseCents: 210_111 });
    expect(o.months[11]).toEqual({ month: '2026-11', incomeCents: 312_000, expenseCents: 245_035 });
    expect(o.months[5]).toEqual({ month: '2026-05', incomeCents: 100_001, expenseCents: 120_002 });
    expect(o.months[1]).toEqual({ month: '2026-01', incomeCents: 0, expenseCents: 0 });
    expect(o.categories).toEqual([
      { name: 'Miete', expenseCents: 98_000, prevExpenseCents: 98_000 },
      { name: 'Lebensmittel', expenseCents: 61_240, prevExpenseCents: 48_000 },
      { name: 'Tanken', expenseCents: 21_005, prevExpenseCents: 14_000 },
      { name: 'Ohne Kategorie', expenseCents: 4_790, prevExpenseCents: 0 },
    ]);
    expect(o.accounts.map((a) => [a.id, a.balanceCents, a.currency, a.ibanEnd, a.stale])).toEqual([
      ['1', 234_567, 'EUR', '3201', false],
      ['2', 1_000_001, 'EUR', '1234', true],
      ['3', 10_010, 'USD', null, false],
    ]);
    expect(o.hints).toEqual([
      { kind: 'stale_account', subject: 'Sparkonto', amountCents: null, ratio: null },
      { kind: 'category_up', subject: 'Lebensmittel', amountCents: 13_240, ratio: 28 },
      { kind: 'category_up', subject: 'Tanken', amountCents: 7_005, ratio: 50 },
      { kind: 'savings_rate', subject: null, amountCents: 66_965, ratio: 66_965 / 312_000 },
    ]);
    expect(o.fetchedAt).not.toBeNull();
    // Paginated (3 accounts at 2 per page) and every request with the token.
    expect(ff.requests.filter((r) => r.url.startsWith('/api/v1/accounts?type=asset'))).toHaveLength(
      2,
    );
    expect(ff.requests.every((r) => r.headers.authorization === `Bearer ${FF_TOKEN}`)).toBe(true);
    expect(ff.requests.every((r) => r.headers.accept === 'application/vnd.api+json')).toBe(true);
    // The current month comes from the poll cache: no new requests.
    const before = ff.requests.length;
    expect((await x.req('GET', '/api/finance/overview?month=2026-11')).statusCode).toBe(200);
    expect(ff.requests.length).toBe(before);
  });

  it('an account without a new booking for 10 days raises finance:stale:<id> once and resolves', async () => {
    const data = defaultFireflyData(T0);
    const ff = await fake(fireflyHandler(data));
    s = await withFinance();
    await s.configure({ firefly: { url: ff.url, token: FF_TOKEN } });
    await s.svc.idle();
    await s.svc.poll();
    const alerts = s.t.app.hzCore.alerts;
    expect(alerts.active(financeStaleAlertKey('2'))?.level).toBe('info');
    expect(alerts.active(financeStaleAlertKey('2'))?.title).toBe('Bank-Abgleich prüfen: Sparkonto');
    // No IBAN (no bank import) or fresh: no alert.
    expect(alerts.active(financeStaleAlertKey('1'))).toBeNull();
    expect(alerts.active(financeStaleAlertKey('3'))).toBeNull();
    const id = alerts.active(financeStaleAlertKey('2'))?.id;
    await s.svc.poll();
    expect(alerts.active(financeStaleAlertKey('2'))?.id).toBe(id);
    // New booking arrives.
    const acc = data.accounts[1];
    if (acc) acc.lastTx = s.t.clock.t;
    await s.svc.poll();
    expect(alerts.active(financeStaleAlertKey('2'))).toBeNull();
  });

  it('loads other months on demand, cached', async () => {
    const { s: x, ff } = await setupFull();
    const before = ff.requests.length;
    const res = await x.req('GET', '/api/finance/overview?month=2026-05');
    expect(res.statusCode).toBe(200);
    const o = financeOverviewSchema.parse(res.json());
    expect(o.month).toBe('2026-05');
    expect(o.months[0]?.month).toBe('2025-06');
    expect(o.months[11]).toEqual({ month: '2026-05', incomeCents: 100_001, expenseCents: 120_002 });
    expect(o.netCents).toBe(-20_001);
    expect(o.hints[0]).toEqual({
      kind: 'negative_month',
      subject: null,
      amountCents: -20_001,
      ratio: null,
    });
    const used = ff.requests.length - before;
    // 12 summaries + categories (with and without category) of the month and the one before.
    expect(used).toBe(16);
    await x.req('GET', '/api/finance/overview?month=2026-05');
    expect(ff.requests.length - before).toBe(used);
  });

  it('rejects future months and bad queries', async () => {
    s = await withFinance();
    for (const q of ['month=2026-12', 'month=2026-13', 'month=26-01', 'month=2026-11&x=1']) {
      expect((await s.req('GET', `/api/finance/overview?${q}`)).statusCode, q).toBe(400);
    }
  });

  it('without configuration the overview is empty with not_configured', async () => {
    s = await withFinance();
    const o = financeOverviewSchema.parse((await s.req('GET', '/api/finance/overview')).json());
    expect(o.firefly).toEqual({ ok: false, error: 'not_configured' });
    expect(o.ghostfolio).toEqual({ ok: false, error: 'not_configured' });
    expect(o.months).toEqual([]);
    expect(o.incomeCents).toBe(0);
    expect(financeSourcesSchema.parse((await s.req('GET', '/api/finance/sources')).json())).toEqual(
      {
        accounts: [],
        piggyBanks: [],
      },
    );
  });

  it('sources lists accounts and piggy banks', async () => {
    const { s: x } = await setupFull();
    const src = financeSourcesSchema.parse((await x.req('GET', '/api/finance/sources')).json());
    expect(src.accounts.map((a) => a.id)).toEqual(['1', '2', '3']);
    expect(src.piggyBanks).toEqual([
      { id: '7', name: 'Motorrad', currentCents: 485_050, targetCents: 1_290_000 },
      { id: '8', name: 'Urlaub', currentCents: 0, targetCents: null },
    ]);
  });

  it('test endpoint reports the version and stores the status', async () => {
    const { s: x } = await setupFull();
    const r = financeTestResultSchema.parse(
      (await x.req('POST', '/api/finance/test/firefly')).json(),
    );
    expect(r).toEqual({ ok: true, error: null, version: '6.1.21' });
    const g = financeTestResultSchema.parse(
      (await x.req('POST', '/api/finance/test/ghostfolio')).json(),
    );
    expect(g).toEqual({ ok: true, error: null, version: null });
    const st = financeSettingsSchema.parse((await x.req('GET', '/api/finance/settings')).json());
    expect(st.firefly).toMatchObject({ tokenSet: true, lastError: null });
    expect(st.firefly.lastOkAt).not.toBeNull();
    expect(st.suggestions).toEqual([]);
    for (let i = 0; i < 4; i += 1) await x.req('POST', '/api/finance/test/firefly');
    expect((await x.req('POST', '/api/finance/test/firefly')).statusCode).toBe(429);
  });

  it('finance:sync opens after 3 failing polls and resolves when Firefly is back', async () => {
    const { s: x, ff } = await setupFull();
    const handler = ff.handler;
    ff.handler = (_q, r) => {
      r.statusCode = 503;
      r.end();
    };
    const alerts = x.t.app.hzCore.alerts;
    await x.svc.poll();
    await x.svc.poll();
    expect(alerts.active(FINANCE_SYNC_ALERT_KEY)).toBeNull();
    await x.svc.poll();
    expect(alerts.active(FINANCE_SYNC_ALERT_KEY)?.level).toBe('warn');
    // The last good data stays visible, marked with the error.
    const o = financeOverviewSchema.parse((await x.req('GET', '/api/finance/overview')).json());
    expect(o.firefly).toEqual({ ok: false, error: 'unreachable' });
    expect(o.incomeCents).toBe(312_000);
    ff.handler = handler;
    await x.svc.poll();
    expect(alerts.active(FINANCE_SYNC_ALERT_KEY)).toBeNull();
  });

  it('the scheduler polls every pollMs while the module is on', async () => {
    const { s: x, ff } = await setupFull();
    const before = ff.requests.length;
    x.t.clock.advance(60_000);
    await x.t.app.hzCore.scheduler.tick();
    await x.svc.idle();
    expect(ff.requests.length).toBeGreaterThan(before);
    // Off: no more polls.
    await x.stepUp();
    expect((await x.req('PUT', '/api/settings/modules', { finance: false })).statusCode).toBe(200);
    const off = ff.requests.length;
    x.t.clock.advance(120_000);
    await x.t.app.hzCore.scheduler.tick();
    await x.svc.idle();
    expect(ff.requests.length).toBe(off);
  });
});

describe('finance account balance (opening balance in Firefly)', () => {
  it('sets the opening balance so the balance matches the bank, behind step-up', async () => {
    const data = defaultFireflyData(T0);
    const ff = await fake(fireflyHandler(data));
    s = await withFinance();
    await s.configure({ firefly: { url: ff.url, token: FF_TOKEN } });
    await s.svc.idle();
    const path = '/api/finance/accounts/1/balance';
    // configure() did a step-up; let it run out. Without step-up: refused, nothing written.
    s.t.clock.advance(STEP_UP_MINUTES * 60_000 + 1_000);
    const denied = await s.req('POST', path, { balanceCents: 500_000 });
    expect(denied.statusCode).toBe(403);
    expect(ff.requests.some((r) => r.method === 'PUT')).toBe(false);

    await s.stepUp();
    const res = await s.req('POST', path, { balanceCents: 500_000 });
    expect(res.statusCode, res.body).toBe(200);
    // No opening balance yet: dated the day before the oldest booking (lastTx = T0 - 1 day).
    expect(accountBalanceResultSchema.parse(res.json())).toEqual({
      balanceCents: 500_000,
      openingBalanceCents: 500_000 - 234_567,
      openingBalanceDate: '2026-11-23',
    });
    const put = ff.requests.filter((r) => r.method === 'PUT');
    expect(put.map((r) => r.url)).toEqual(['/api/v1/accounts/1']);
    expect(JSON.parse(put[0]?.body ?? '{}')).toEqual({
      name: 'Girokonto Erste',
      opening_balance: '2654.33',
      opening_balance_date: '2026-11-23',
    });
    expect(put[0]?.headers['content-type']).toBe('application/json');
    // The overview shows the new balance at once.
    const o = financeOverviewSchema.parse((await s.req('GET', '/api/finance/overview')).json());
    expect(o.accounts.find((a) => a.id === '1')?.balanceCents).toBe(500_000);

    // Again, lower: the existing opening balance and its date are adjusted, not replaced.
    const again = await s.req('POST', path, { balanceCents: -1_050 });
    expect(again.statusCode, again.body).toBe(200);
    const r2 = accountBalanceResultSchema.parse(again.json());
    expect(r2.balanceCents).toBe(-1_050);
    expect(r2.openingBalanceCents).toBe(-1_050 - 234_567);
    expect(r2.openingBalanceDate).toBe('2026-11-23');
    const last = ff.requests.filter((r) => r.method === 'PUT').at(-1);
    expect(JSON.parse(last?.body ?? '{}')).toMatchObject({ opening_balance: '-2356.17' });
  });

  it('refuses unknown or non-asset accounts and bad input', async () => {
    const data = defaultFireflyData(T0);
    const ff = await fake(fireflyHandler(data));
    s = await withFinance();
    await s.configure({ firefly: { url: ff.url, token: FF_TOKEN } });
    await s.svc.idle();
    await s.stepUp();
    expect(
      (await s.req('POST', '/api/finance/accounts/42/balance', { balanceCents: 1 })).statusCode,
    ).toBe(404);
    for (const [path, body] of [
      ['/api/finance/accounts/1/balance', { balanceCents: 1.5 }],
      ['/api/finance/accounts/1/balance', { balanceCents: '100' }],
      ['/api/finance/accounts/1/balance', { balanceCents: 1, extra: true }],
      ['/api/finance/accounts/..%2F1/balance', { balanceCents: 1 }],
      ['/api/finance/accounts/1a/balance', { balanceCents: 1 }],
    ] as const) {
      expect((await s.req('POST', path, body)).statusCode, path).toBe(400);
    }
    // Listed as asset by the list, but the account itself says otherwise: never written.
    const acc = data.accounts[0];
    if (acc) acc.type = 'expense';
    const res = await s.req('POST', '/api/finance/accounts/1/balance', { balanceCents: 1 });
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain(FF_TOKEN);
    expect(ff.requests.some((r) => r.method === 'PUT')).toBe(false);
  });
});

describe('finance goals', () => {
  it('a Motorrad goal with a Firefly piggy bank fills with its amount', async () => {
    const { s: x } = await setupFull();
    const g = await createGoal(x, {
      name: 'Motorrad',
      targetCents: 1_290_000,
      source: { kind: 'firefly_piggy', piggyBankId: '7' },
      preset: 'motorrad',
      monthlyCents: 50_000,
    });
    expect(g.id).toMatch(/^g_[a-z0-9]{12}$/);
    expect(g.currentCents).toBe(485_050);
    expect(g.progress).toBeCloseTo(485_050 / 1_290_000, 10);
    expect(g.forecastMonth).toBe('2028-04');
    expect(g.sourceError).toBeNull();
    const acc = await createGoal(x, {
      name: 'Sparkonto voll',
      targetCents: 2_000_000,
      source: { kind: 'firefly_account', accountId: '2' },
      preset: 'haus',
    });
    expect(acc.currentCents).toBe(1_000_001);
    const pf = await createGoal(x, {
      name: 'Depot 20k',
      targetCents: 2_000_000,
      source: { kind: 'portfolio' },
      preset: 'sparschwein',
    });
    expect(pf.currentCents).toBe(1_843_025);
    const missing = await createGoal(x, {
      name: 'Weg',
      targetCents: 100,
      source: { kind: 'firefly_piggy', piggyBankId: '999' },
      preset: 'geschenk',
    });
    expect(missing.currentCents).toBeNull();
    expect(missing.sourceError).toBe('bad_response');
    const list = goalListSchema.parse((await x.req('GET', '/api/finance/goals')).json());
    expect(list.goals.map((v) => v.name)).toEqual([
      'Motorrad',
      'Sparkonto voll',
      'Depot 20k',
      'Weg',
    ]);
  });

  it('a manual goal takes deposits, forecasts and announces 100 % once', async () => {
    s = await withFinance();
    const g = await createGoal(s, {
      name: 'Urlaub',
      targetCents: 100_000,
      source: { kind: 'manual', savedCents: 0 },
      preset: 'reise',
      deadline: '2027-01-31',
    });
    expect(g).toMatchObject({ currentCents: 0, progress: 0, forecastMonth: null, deposits: [] });
    let res = await s.req('POST', `/api/finance/goals/${g.id}/deposit`, {
      amountCents: 10_000,
      note: 'Juli',
    });
    expect(res.statusCode).toBe(200);
    res = await s.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: 10_000 });
    const v = goalViewSchema.parse(res.json());
    expect(v.source).toEqual({ kind: 'manual', savedCents: 20_000 });
    expect(v.currentCents).toBe(20_000);
    expect(v.progress).toBe(0.2);
    expect(v.deposits.map((d) => [d.amountCents, d.note])).toEqual([
      [10_000, null],
      [10_000, 'Juli'],
    ]);
    // 200 € in the first month: 80 000 left = 4 months.
    expect(v.forecastMonth).toBe('2027-03');
    expect([v.paceCents, v.paceSource]).toEqual([20_000, 'deposits']);
    expect(v.neededPerMonthCents).toBe(40_000);
    // Withdrawal.
    res = await s.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: -5_000 });
    expect(goalViewSchema.parse(res.json()).currentCents).toBe(15_000);
    // More than saved, zero, garbage.
    for (const body of [
      { amountCents: -20_000 },
      { amountCents: 0 },
      { amountCents: 1.5 },
      {},
      { amountCents: 1, note: '<b>' },
    ]) {
      const r = await s.req('POST', `/api/finance/goals/${g.id}/deposit`, body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    // Full: reachedAt and one alert.
    res = await s.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: 85_000 });
    const full = goalViewSchema.parse(res.json());
    expect(full.progress).toBe(1);
    expect(full.reachedAt).not.toBeNull();
    const alerts = s.t.app.hzCore.alerts;
    const alert = alerts.active(financeGoalAlertKey(g.id));
    expect(alert?.title).toBe('Sparziel erreicht: Urlaub');
    alerts.resolveById(alert?.id ?? '');
    await s.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: 1_000 });
    expect(alerts.active(financeGoalAlertKey(g.id))).toBeNull();
    // Only the last 24 deposits are kept.
    for (let i = 0; i < 25; i += 1)
      await s.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: 1 });
    const last = goalViewSchema.parse(
      (await s.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: 1 })).json(),
    );
    expect(last.deposits).toHaveLength(24);
  });

  it('deposits only for manual goals', async () => {
    const { s: x } = await setupFull();
    const g = await createGoal(x, {
      name: 'Motorrad',
      targetCents: 1_290_000,
      source: { kind: 'firefly_piggy', piggyBankId: '7' },
      preset: 'motorrad',
    });
    expect(
      (await x.req('POST', `/api/finance/goals/${g.id}/deposit`, { amountCents: 100 })).statusCode,
    ).toBe(409);
  });

  it('PATCH, archive, order and DELETE', async () => {
    s = await withFinance();
    const g = await createGoal(s, {
      name: 'Laptop',
      targetCents: 150_000,
      source: { kind: 'manual', savedCents: 50_000 },
      preset: 'laptop',
    });
    const res = await s.req('PATCH', `/api/finance/goals/${g.id}`, {
      name: 'Neuer Laptop',
      archived: true,
      order: 5,
    });
    expect(res.statusCode).toBe(200);
    expect(goalViewSchema.parse(res.json())).toMatchObject({
      name: 'Neuer Laptop',
      archived: true,
      order: 5,
    });
    for (const bad of [
      {},
      { name: '' },
      { name: '<script>' },
      { targetCents: 0 },
      { preset: 'yacht' },
      { id: 'g_xxxxxxxxxxxx' },
    ]) {
      const r = await s.req('PATCH', `/api/finance/goals/${g.id}`, bad);
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(
      (await s.req('PATCH', '/api/finance/goals/g_aaaaaaaaaaaa', { name: 'x' })).statusCode,
    ).toBe(404);
    expect((await s.req('DELETE', `/api/finance/goals/${g.id}`)).statusCode).toBe(204);
    expect((await s.req('DELETE', `/api/finance/goals/${g.id}`)).statusCode).toBe(404);
    expect(goalListSchema.parse((await s.req('GET', '/api/finance/goals')).json()).goals).toEqual(
      [],
    );
  });

  it(`rejects invalid goals and more than ${FINANCE_MAX_GOALS}`, async () => {
    s = await withFinance();
    for (const bad of [
      {},
      { name: 'x', targetCents: 100, preset: 'auto' },
      { name: 'x', targetCents: -1, source: { kind: 'manual', savedCents: 0 }, preset: 'auto' },
      { name: 'x', targetCents: 100, source: { kind: 'manual', savedCents: -1 }, preset: 'auto' },
      {
        name: 'x',
        targetCents: 100,
        source: { kind: 'firefly_piggy', piggyBankId: '../1' },
        preset: 'auto',
      },
      { name: 'x', targetCents: 100, source: { kind: 'shell' }, preset: 'auto' },
      {
        name: 'x',
        targetCents: 100,
        source: { kind: 'portfolio' },
        preset: 'auto',
        deadline: '31.12.2027',
      },
      {
        name: 'x',
        targetCents: 100,
        source: { kind: 'portfolio' },
        preset: 'auto',
        hasImage: true,
      },
    ]) {
      expect((await s.req('POST', '/api/finance/goals', bad)).statusCode, JSON.stringify(bad)).toBe(
        400,
      );
    }
    for (let i = 0; i < FINANCE_MAX_GOALS; i += 1) {
      await createGoal(s, {
        name: `Ziel ${i}`,
        targetCents: 100,
        source: { kind: 'portfolio' },
        preset: 'auto',
      });
    }
    const over = await s.req('POST', '/api/finance/goals', {
      name: 'zu viel',
      targetCents: 100,
      source: { kind: 'portfolio' },
      preset: 'auto',
    });
    expect(over.statusCode).toBe(409);
  });

  it('stored goals are validated on read', async () => {
    s = await withFinance();
    const g = await createGoal(s, {
      name: 'Gut',
      targetCents: 100,
      source: { kind: 'portfolio' },
      preset: 'auto',
    });
    const row = s.t.db.sqlite
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(GOALS_SETTING) as {
      value_json: string;
    };
    const stored = JSON.parse(row.value_json) as unknown[];
    stored.push({ id: '../../etc', name: 'Böse' }, 'garbage');
    s.t.db.sqlite
      .prepare('UPDATE settings SET value_json = ? WHERE key = ?')
      .run(JSON.stringify(stored), GOALS_SETTING);
    const list = goalListSchema.parse((await s.req('GET', '/api/finance/goals')).json());
    expect(list.goals.map((v) => v.id)).toEqual([g.id]);
  });

  it('uploads a picture (png, jpeg, webp), serves it safely, replaces and removes it', async () => {
    s = await withFinance();
    const g = await createGoal(s, {
      name: 'Motorrad',
      targetCents: 100,
      source: { kind: 'portfolio' },
      preset: 'motorrad',
    });
    const res = await s.raw(`/api/finance/goals/${g.id}/image`, PNG, 'image/png');
    expect(res.statusCode, res.body).toBe(200);
    expect(goalViewSchema.parse(res.json()).hasImage).toBe(true);
    const file = join(s.dataDir, 'finance', g.id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const img = await s.req('GET', `/api/finance/goals/${g.id}/image?v=123`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
    expect(img.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(String(img.headers['cache-control'])).toContain('private');
    expect(img.rawPayload.equals(PNG)).toBe(true);
    for (const [buf, type] of [
      [JPEG, 'image/jpeg'],
      [WEBP, 'image/webp'],
    ] as const) {
      const r = await s.raw(`/api/finance/goals/${g.id}/image`, buf, `${type}; charset=binary`);
      expect(r.statusCode, type).toBe(200);
      const got = await s.req('GET', `/api/finance/goals/${g.id}/image`);
      expect(got.headers['content-type']).toBe(type);
    }
    const del = await s.req('DELETE', `/api/finance/goals/${g.id}/image`);
    expect(goalViewSchema.parse(del.json()).hasImage).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect((await s.req('GET', `/api/finance/goals/${g.id}/image`)).statusCode).toBe(404);
    // Deleting the goal deletes its picture.
    await s.raw(`/api/finance/goals/${g.id}/image`, PNG, 'image/png');
    expect(existsSync(file)).toBe(true);
    await s.req('DELETE', `/api/finance/goals/${g.id}`);
    expect(existsSync(file)).toBe(false);
  });
});

describe('finance demo (HZ_DEMO=1)', () => {
  it('shows an Austrian household without Firefly', async () => {
    s = await withFinance({ env: { HZ_DEMO: '1' } });
    const o = financeOverviewSchema.parse((await s.req('GET', '/api/finance/overview')).json());
    expect(o.firefly.ok).toBe(true);
    expect(o.incomeCents).toBeGreaterThan(0);
    expect(o.categories.map((c) => c.name)).toContain('Miete');
    expect(o.accounts.some((a) => a.stale)).toBe(true);
    expect(o.portfolio?.valueCents).toBe(1_843_025);
    const goals = goalListSchema.parse((await s.req('GET', '/api/finance/goals')).json()).goals;
    expect(goals.map((g) => g.name)).toEqual(['Motorrad', 'Notgroschen', 'Neuer Laptop']);
    expect(goals[0]?.currentCents).toBe(485_000);
    // Demo never raises alerts and never writes a status for the real service.
    await s.svc.poll();
    expect(s.t.app.hzCore.alerts.active(financeStaleAlertKey('3'))).toBeNull();
    const st = financeSettingsSchema.parse((await s.req('GET', '/api/finance/settings')).json());
    expect(st.firefly).toEqual({
      url: null,
      tokenSet: false,
      caCertSet: false,
      lastOkAt: null,
      lastError: null,
    });
  });

  it('without HZ_DEMO there are no demo goals', async () => {
    s = await withFinance();
    expect(goalListSchema.parse((await s.req('GET', '/api/finance/goals')).json()).goals).toEqual(
      [],
    );
  });
});

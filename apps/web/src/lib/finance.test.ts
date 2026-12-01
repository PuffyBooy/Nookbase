import { beforeAll, describe, expect, it } from 'vitest';
import { goal, overview, service } from '../test-finance.js';
import {
  averageSurplus,
  buildGoal,
  categorySlices,
  cumulativeSurplus,
  etaFromPace,
  monthsBetween,
  monthsFromNowText,
  whatIfMax,
  whatIfStart,
  buildGoalUpdate,
  buildServicePatch,
  categoryChange,
  checkGoalImage,
  currentMonth,
  dropsToken,
  emptyGoalForm,
  formatMoney,
  formatMoneyWhole,
  formatRate,
  goalAmountText,
  goalForecast,
  goalStatus,
  goalToForm,
  hintText,
  monthLong,
  monthShort,
  monthTitle,
  parseEuro,
  serviceStatus,
  shiftMonth,
} from './finance.js';
import { setDisplayTimeZone } from './format.js';

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

describe('money', () => {
  it('formats Austrian amounts, cents only when there are some', () => {
    expect(formatMoney(800_000)).toBe('8.000 €');
    expect(formatMoney(342_050)).toBe('3.420,50 €');
    expect(formatMoney(-12_000)).toBe('-120 €');
    expect(formatMoney(7)).toBe('0,07 €');
    expect(formatMoney(120_000, 'USD')).toBe('1.200 USD');
    expect(formatMoneyWhole(342_050)).toBe('3.421 €');
  });

  it('parses euro input without float errors', () => {
    expect(parseEuro('8.000')).toBe(800_000);
    expect(parseEuro('3.420,50')).toBe(342_050);
    expect(parseEuro('12,5')).toBe(1_250);
    expect(parseEuro('12.50')).toBe(1_250);
    expect(parseEuro('0,1')).toBe(10);
    expect(parseEuro('1234')).toBe(123_400);
    expect(parseEuro('-50')).toBe(-5_000);
    expect(parseEuro('8.000 €')).toBe(800_000);
    expect(parseEuro('')).toBeNull();
    expect(parseEuro('1,2,3')).toBeNull();
    expect(parseEuro('12,345')).toBeNull();
    expect(parseEuro('abc')).toBeNull();
    expect(parseEuro('1.23.4')).toBeNull();
    expect(parseEuro('999999999999')).toBeNull();
  });

  it('shows the savings rate and category changes with text', () => {
    expect(formatRate(0.2405)).toBe('24 %');
    expect(formatRate(null)).toBe('—');
    expect(categoryChange(54_020, 45_000)).toMatchObject({ text: '▲ +20 %', tone: 'warn' });
    expect(categoryChange(12_000, 16_000)).toMatchObject({ text: '▼ -25 %', tone: 'ok' });
    expect(categoryChange(100, 100).text).toBe('±0 %');
    expect(categoryChange(100, 0).text).toBe('neu');
  });
});

describe('months', () => {
  it('names months the Austrian way', () => {
    expect(monthTitle('2026-11')).toBe('Nov. 2026');
    expect(monthTitle('2027-01')).toBe('Jän. 2027');
    expect(monthShort('2027-03')).toBe('Mär');
    expect(monthLong('2027-03')).toBe('März 2027');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
    expect(shiftMonth('2026-11', -13)).toBe('2025-10');
  });

  it('takes the current month in the display zone', () => {
    // 23:30 UTC on 30 Nov is already December in Vienna.
    expect(currentMonth(new Date('2026-11-30T23:30:00Z'))).toBe('2026-12');
  });
});

describe('hints', () => {
  it('builds German sentences, status first', () => {
    expect(
      hintText(
        { kind: 'category_up', subject: 'Lebensmittel', amountCents: 9_020, ratio: 20 },
        '2026-11',
      ),
    ).toBe('Lebensmittel ist teurer als im Vormonat: 90,20 € mehr (+20 %).');
    expect(
      hintText(
        { kind: 'savings_rate', subject: null, amountCents: 70_950, ratio: 0.24 },
        '2026-11',
      ),
    ).toBe('Sparquote im Nov. 2026: 24 %, 709,50 € gespart.');
    expect(
      hintText(
        { kind: 'negative_month', subject: null, amountCents: -21_000, ratio: null },
        '2026-11',
      ),
    ).toBe('Minus im Nov. 2026: 210 € mehr ausgegeben als eingenommen.');
    expect(
      hintText(
        { kind: 'stale_account', subject: 'Erste Girokonto', amountCents: null, ratio: null },
        '2026-11',
      ),
    ).toContain('Bank-Abgleich prüfen: Erste Girokonto');
    expect(
      hintText(
        { kind: 'goal_reached', subject: 'Ring', amountCents: 300_000, ratio: null },
        '2026-11',
      ),
    ).toBe('Ziel Ring erreicht: 3.000 €.');
  });
});

describe('goals', () => {
  it('says amount and forecast', () => {
    expect(goalAmountText(goal())).toBe('3.420 € von 8.000 €');
    expect(goalForecast(goal())).toEqual(['Erreicht ca. März 2027.']);
    expect(
      goalForecast(
        goal({ deadline: '2027-06-30', neededPerMonthCents: 41_000, forecastMonth: '2027-09' }),
      ),
    ).toEqual(['Noch 410 € pro Monat bis Juni 2027.', 'Erreicht ca. September 2027.']);
    expect(goalStatus(goal({ deadline: '2027-06-30', forecastMonth: '2027-09' }))).toEqual({
      status: 'warn',
      label: 'im Verzug',
    });
    expect(
      goalStatus(goal({ progress: 1, reachedAt: Date.parse('2026-11-02T10:00:00Z') }))?.status,
    ).toBe('ok');
    expect(goalForecast(goal({ sourceError: 'unreachable', currentCents: null }))[0]).toContain(
      'Nicht erreichbar',
    );
    expect(goalAmountText(goal({ currentCents: null }))).toBe('– von 8.000 €');
  });

  it('validates the form and builds the request', () => {
    const empty = buildGoal(emptyGoalForm());
    expect(empty.body).toBeUndefined();
    expect(empty.errors.name).toBe('Name fehlt');
    expect(empty.errors.target).toBeDefined();
    const ok = buildGoal({
      ...emptyGoalForm(),
      name: ' Motorrad ',
      target: '8.000',
      saved: '1.250,50',
      monthly: '300',
      deadline: '2027-06-30',
    });
    expect(ok.body).toEqual({
      name: 'Motorrad',
      targetCents: 800_000,
      source: { kind: 'manual', savedCents: 125_050 },
      preset: 'motorrad',
      deadline: '2027-06-30',
      monthlyCents: 30_000,
    });
    const piggy = buildGoal({
      ...emptyGoalForm(),
      name: 'X',
      target: '10',
      sourceKind: 'firefly_piggy',
    });
    expect(piggy.errors.piggyBankId).toBe('Sparschwein auswählen');
    expect(buildGoal({ ...emptyGoalForm(), name: '<b>', target: '10' }).errors.name).toBeDefined();
  });

  it('sends only changed fields on edit', () => {
    const g = goal();
    expect(buildGoalUpdate(g, goalToForm(g))).toEqual({ errors: {} });
    expect(buildGoalUpdate(g, { ...goalToForm(g), target: '9.000', preset: 'auto' }).body).toEqual({
      targetCents: 900_000,
      preset: 'auto',
    });
    expect(buildGoalUpdate(g, { ...goalToForm(g), sourceKind: 'portfolio' }).body).toEqual({
      source: { kind: 'portfolio' },
    });
  });

  it('checks images by magic bytes and size, never by name', async () => {
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]);
    expect(await checkGoalImage(png)).toEqual({ ok: true, type: 'image/png' });
    const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], { type: 'image/png' });
    expect(await checkGoalImage(svg)).toEqual({ ok: false, error: 'Nur PNG, JPEG oder WebP.' });
    const big = new Blob([new Uint8Array([0xff, 0xd8, 0xff]), new Uint8Array(1024 * 1024)]);
    const r = await checkGoalImage(big);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('erlaubt ist 1 MB');
    expect(await checkGoalImage(new Blob([]))).toEqual({ ok: false, error: 'Datei ist leer.' });
  });
});

describe('connections', () => {
  it('has a status with text', () => {
    expect(serviceStatus(service({ url: null, tokenSet: false })).status).toBe('off');
    expect(serviceStatus(service({ lastError: 'unauthorized' }))).toEqual({
      status: 'crit',
      label: 'Token abgelehnt',
    });
    expect(serviceStatus(service()).status).toBe('ok');
  });

  it('builds the patch, warns when the origin changes without a token', () => {
    const s = service();
    expect(buildServicePatch('firefly', s, { url: s.url ?? '', token: '', caCert: '' })).toEqual({
      errors: {},
    });
    const moved = { url: 'https://other.tail1234.ts.net', token: '', caCert: '' };
    expect(dropsToken(s, moved)).toBe(true);
    expect(dropsToken(s, { ...moved, token: 'x'.repeat(20) })).toBe(false);
    expect(buildServicePatch('firefly', s, moved).body).toEqual({
      firefly: { url: 'https://other.tail1234.ts.net' },
    });
    expect(
      buildServicePatch('ghostfolio', s, { url: s.url ?? '', token: 'tok en', caCert: '' }).errors
        .token,
    ).toBeDefined();
    expect(
      buildServicePatch('firefly', s, { url: 'ftp://x', token: '', caCert: '' }).errors.url,
    ).toBeDefined();
    expect(
      buildServicePatch('firefly', s, { url: 'http://169.254.169.254', token: '', caCert: '' })
        .errors.url,
    ).toBeDefined();
    expect(buildServicePatch('firefly', s, { url: '', token: '', caCert: '' }).body).toEqual({
      firefly: { url: null },
    });
  });
});

describe('forecasts and chart data', () => {
  it('counts months like the core and gives up after 100 years', () => {
    expect(monthsBetween('2026-12', '2027-03')).toBe(3);
    expect(monthsBetween('2026-12', '2026-12')).toBe(0);
    expect(etaFromPace(90_000, 30_000, '2026-12')).toBe('2027-03');
    expect(etaFromPace(90_001, 30_000, '2026-12')).toBe('2027-04');
    expect(etaFromPace(0, null, '2026-12')).toBe('2026-12');
    expect(etaFromPace(100, null, '2026-12')).toBeNull();
    expect(etaFromPace(100, 0, '2026-12')).toBeNull();
    expect(etaFromPace(1_000_000, 1, '2026-12')).toBeNull();
    expect(monthsFromNowText(0)).toBe('diesen Monat');
    expect(monthsFromNowText(1)).toBe('in 1 Monat');
    expect(monthsFromNowText(4)).toBe('in 4 Monaten');
  });

  it('averages the surplus of finished months only, never a negative one', () => {
    const m = (month: string, inc: number, exp: number) => ({
      month,
      incomeCents: inc,
      expenseCents: exp,
    });
    const months = [
      m('2026-08', 100, 0),
      m('2026-09', 300, 100),
      m('2026-10', 300, 100),
      m('2026-11', 500, 100),
      m('2026-12', 0, 900),
    ];
    expect(averageSurplus(months, '2026-12')).toBe(267);
    expect(averageSurplus([m('2026-11', 0, 100)], '2026-12')).toBeNull();
    expect(averageSurplus([], '2026-12')).toBeNull();
    expect(cumulativeSurplus(months)).toEqual([100, 300, 500, 900, 0]);
  });

  it('sets up the what-if slider in 10 € steps up to twice a monthly twelfth', () => {
    expect(whatIfMax(1_200_000)).toBe(200_000);
    expect(whatIfMax(100)).toBe(1_000);
    expect(whatIfStart(goal({ paceCents: 31_234 }), null)).toBe(31_000);
    expect(whatIfStart(goal({ paceCents: null }), 45_000)).toBe(45_000);
    expect(whatIfStart(goal({ paceCents: 999_999 }), null)).toBe(whatIfMax(800_000));
  });

  it('keeps five categories and folds the rest and the unlisted part into Sonstige', () => {
    const cats = Array.from({ length: 8 }, (_, i) => ({
      name: `K${i + 1}`,
      expenseCents: 1_000 - i * 100,
      prevExpenseCents: 500,
    }));
    const listed = cats.reduce((a, c) => a + c.expenseCents, 0);
    const s = categorySlices(overview({ categories: cats, expenseCents: listed + 50 }));
    expect(s.map((c) => c.name)).toEqual(['K1', 'K2', 'K3', 'K4', 'K5', 'Sonstige']);
    expect(s[5]).toMatchObject({ expenseCents: 500 + 400 + 300 + 50, rest: true });
    const few = categorySlices(overview());
    expect(few.filter((c) => c.rest)).toHaveLength(1);
    expect(categorySlices(overview({ categories: [], expenseCents: 0 }))).toEqual([]);
  });
});

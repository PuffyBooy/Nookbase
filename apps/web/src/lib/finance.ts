import {
  FINANCE_ERROR_TEXT,
  FINANCE_IMAGE_MAX_BYTES,
  FINANCE_IMAGE_TYPES,
  FINANCE_MAX_CENTS,
  FINANCE_STALE_DAYS,
  caCertSchema,
  detectGoalImageType,
  financeOverviewSchema,
  financeSettingsSchema,
  financeSourcesSchema,
  financeTestResultSchema,
  financeTokenSchema,
  goalCreateSchema,
  goalListSchema,
  goalNameSchema,
  goalViewSchema,
  integrationUrlSchema,
  parseAmountToCents,
  urlOrigin,
  type FinanceAccount,
  type FinanceError,
  type FinanceHint,
  type FinanceOverview,
  type FinanceService,
  type FinanceServiceSettings,
  type FinanceSettings,
  type FinanceSettingsUpdate,
  type FinanceSources,
  type FinanceTestResult,
  type GoalCreate,
  type GoalDeposit,
  type GoalPreset,
  type GoalSource,
  type GoalUpdate,
  type GoalView,
} from '@hz/shared';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { Status } from '@hz/ui';
import { api, isApiError } from './api.js';
import { errorText } from './errors.js';
import { displayTimeZone, formatAgo, formatGrouped, formatNumber } from './format.js';

/**
 * Finanzen (M43, module finance). Routes and types: packages/shared/src/api/finance.ts.
 * The hub reads Firefly III and Ghostfolio, the goals live in the hub. Amounts are
 * integer cents everywhere; only the display divides by 100.
 */

export const financeKey = ['finance'] as const;
export const financeSettingsKey = ['finance', 'settings'] as const;
export const financeGoalsKey = ['finance', 'goals'] as const;
export const financeSourcesKey = ['finance', 'sources'] as const;
export const financeOverviewKey = (month: string | null) =>
  ['finance', 'overview', month ?? 'current'] as const;

/** The core polls every 15 min; the page asks the cache every 2 min. */
export const FINANCE_REFETCH_MS = 120_000;

const enc = encodeURIComponent;
const noBody = { parse: (d: unknown): unknown => d };

// ---------------------------------------------------------------------------
// REST calls

export function fetchFinanceSettings(signal?: AbortSignal): Promise<FinanceSettings> {
  return api('/api/finance/settings', { schema: financeSettingsSchema, signal });
}

/** Every change needs step-up (financeSettingsNeedsStepUp); api() asks and retries. */
export function saveFinanceSettings(body: FinanceSettingsUpdate): Promise<FinanceSettings> {
  return api('/api/finance/settings', { method: 'PUT', body, schema: financeSettingsSchema });
}

/** Forgets URL, token and CA of one service (step-up); answers the new settings. */
export function deleteFinanceService(service: FinanceService): Promise<FinanceSettings> {
  return api(`/api/finance/settings/${enc(service)}`, {
    method: 'DELETE',
    schema: financeSettingsSchema,
  });
}

export function testFinanceService(service: FinanceService): Promise<FinanceTestResult> {
  return api(`/api/finance/test/${enc(service)}`, {
    method: 'POST',
    body: {},
    schema: financeTestResultSchema,
  });
}

export function fetchFinanceOverview(
  month: string | null,
  signal?: AbortSignal,
): Promise<FinanceOverview> {
  const q = month ? `?month=${enc(month)}` : '';
  return api(`/api/finance/overview${q}`, { schema: financeOverviewSchema, signal });
}

export function fetchFinanceSources(signal?: AbortSignal): Promise<FinanceSources> {
  return api('/api/finance/sources', { schema: financeSourcesSchema, signal });
}

export async function fetchGoals(signal?: AbortSignal): Promise<GoalView[]> {
  const r = await api('/api/finance/goals', { schema: goalListSchema, signal });
  return r.goals;
}

const goalPath = (id: string): string => `/api/finance/goals/${enc(id)}`;

export function createGoal(body: GoalCreate): Promise<GoalView> {
  return api('/api/finance/goals', { method: 'POST', body, schema: goalViewSchema });
}

export function updateGoal(id: string, body: GoalUpdate): Promise<GoalView> {
  return api(goalPath(id), { method: 'PATCH', body, schema: goalViewSchema });
}

export async function deleteGoal(id: string): Promise<void> {
  await api(goalPath(id), { method: 'DELETE', schema: noBody });
}

export function depositGoal(id: string, body: GoalDeposit): Promise<GoalView> {
  return api(`${goalPath(id)}/deposit`, { method: 'POST', body, schema: goalViewSchema });
}

export function uploadGoalImage(id: string, file: Blob, type: GoalImageType): Promise<GoalView> {
  return api(`${goalPath(id)}/image`, {
    method: 'PUT',
    raw: { data: file, contentType: type },
    schema: goalViewSchema,
  });
}

export function deleteGoalImage(id: string): Promise<GoalView> {
  return api(`${goalPath(id)}/image`, { method: 'DELETE', schema: goalViewSchema });
}

/** Same-origin image URL; `v` changes when the image changes, so the browser reloads it. */
export function goalImageUrl(id: string, v: number): string {
  return `${goalPath(id)}/image?v=${v}`;
}

// ---------------------------------------------------------------------------
// Queries

export function useFinanceSettings(): UseQueryResult<FinanceSettings> {
  return useQuery({
    queryKey: financeSettingsKey,
    queryFn: ({ signal }) => fetchFinanceSettings(signal),
    staleTime: 30_000,
  });
}

export function useFinanceOverview(
  month: string | null,
  enabled: boolean,
): UseQueryResult<FinanceOverview> {
  return useQuery({
    queryKey: financeOverviewKey(month),
    queryFn: ({ signal }) => fetchFinanceOverview(month, signal),
    enabled,
    refetchInterval: FINANCE_REFETCH_MS,
    staleTime: 30_000,
    placeholderData: (prev) => prev,
  });
}

export function useGoals(): UseQueryResult<GoalView[]> {
  return useQuery({
    queryKey: financeGoalsKey,
    queryFn: ({ signal }) => fetchGoals(signal),
    refetchInterval: FINANCE_REFETCH_MS,
    staleTime: 30_000,
  });
}

export function useFinanceSources(enabled: boolean): UseQueryResult<FinanceSources> {
  return useQuery({
    queryKey: financeSourcesKey,
    queryFn: ({ signal }) => fetchFinanceSources(signal),
    enabled,
    staleTime: 60_000,
  });
}

// ---------------------------------------------------------------------------
// Money

/**
 * "8.000 €", "3.420,50 €", "-120 €": cents only when there are some. Other currencies
 * with their code ("1.200 USD").
 */
export function formatMoney(cents: number, currency = 'EUR'): string {
  const unit = currency === 'EUR' ? '€' : currency;
  const whole = cents % 100 === 0;
  const v = formatGrouped(cents / 100, whole ? 0 : 2, whole ? 0 : 2);
  return `${v} ${unit}`;
}

/** Number part only, for Metric (value + unit). */
export function moneyValue(cents: number): string {
  const whole = cents % 100 === 0;
  return formatGrouped(cents / 100, whole ? 0 : 2, whole ? 0 : 2);
}

export function moneyUnit(currency = 'EUR'): string {
  return currency === 'EUR' ? '€' : currency;
}

/** Whole euros rounded, for goals ("3.420 € von 8.000 €"). */
export function formatMoneyWhole(cents: number, currency = 'EUR'): string {
  return `${formatGrouped(Math.round(cents / 100), 0, 0)} ${moneyUnit(currency)}`;
}

/** "+18 %", "-25 %", "0 %". */
export function formatSignedPercent(fraction: number): string {
  const p = Math.round(fraction * 100);
  return `${p > 0 ? '+' : ''}${formatNumber(p, 0)} %`;
}

/**
 * Euro input -> cents. Comma is the decimal sign ("3.420,50", "12,5"); dots group
 * thousands ("8.000"). A single dot with one or two digits at the end counts as decimal
 * ("12.50"). Null for anything else or out of range. No float math (parseAmountToCents).
 */
export function parseEuro(input: string): number | null {
  let s = input.trim().replace(/\s|€/g, '');
  if (!s) return null;
  if (s.includes(',')) {
    if (s.indexOf(',') !== s.lastIndexOf(',')) return null;
    s = s.replace(/\./g, '').replace(',', '.');
  } else if (!/^[+-]?\d+\.\d{1,2}$/.test(s)) {
    if (!/^[+-]?\d{1,3}(\.\d{3})*$/.test(s) && !/^[+-]?\d+$/.test(s)) return null;
    s = s.replace(/\./g, '');
  }
  if (!/^[+-]?\d+(\.\d{1,2})?$/.test(s)) return null;
  const c = parseAmountToCents(s);
  if (c === null || Math.abs(c) > FINANCE_MAX_CENTS) return null;
  return c;
}

/** Cents back into the input format ("3420,5" -> "3.420,50", whole: "8.000"). */
export function centsToInput(cents: number | null | undefined): string {
  if (cents == null) return '';
  return moneyValue(cents);
}

// ---------------------------------------------------------------------------
// Months ("2026-11")

export const MONTH_SHORT = [
  'Jän',
  'Feb',
  'Mär',
  'Apr',
  'Mai',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Okt',
  'Nov',
  'Dez',
] as const;

const MONTH_TITLE = [
  'Jän.',
  'Feb.',
  'März',
  'Apr.',
  'Mai',
  'Juni',
  'Juli',
  'Aug.',
  'Sep.',
  'Okt.',
  'Nov.',
  'Dez.',
] as const;

export const MONTH_LONG = [
  'Jänner',
  'Februar',
  'März',
  'April',
  'Mai',
  'Juni',
  'Juli',
  'August',
  'September',
  'Oktober',
  'November',
  'Dezember',
] as const;

function parts(month: string): { y: number; m: number } | null {
  const r = /^(\d{4})-(\d{2})$/.exec(month);
  if (!r) return null;
  const m = Number(r[2]);
  return m >= 1 && m <= 12 ? { y: Number(r[1]), m } : null;
}

/** "Nov. 2026". */
export function monthTitle(month: string): string {
  const p = parts(month);
  return p ? `${MONTH_TITLE[p.m - 1]} ${p.y}` : month;
}

/** "Nov". */
export function monthShort(month: string): string {
  const p = parts(month);
  return p ? (MONTH_SHORT[p.m - 1] ?? month) : month;
}

/** "März 2027". */
export function monthLong(month: string): string {
  const p = parts(month);
  return p ? `${MONTH_LONG[p.m - 1]} ${p.y}` : month;
}

export function shiftMonth(month: string, delta: number): string {
  const p = parts(month);
  if (!p) return month;
  const idx = p.y * 12 + (p.m - 1) + delta;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

/** Current month in the display zone (HZ_TIMEZONE of the core). */
export function currentMonth(now: Date = new Date()): string {
  const zone = displayTimeZone();
  const f = new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    ...(zone ? { timeZone: zone } : {}),
  });
  let y = '';
  let m = '';
  for (const p of f.formatToParts(now)) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
  }
  return `${y}-${m}`;
}

/** "2027-06-30" -> "Juni 2027". */
export function dateMonthLong(date: string): string {
  return monthLong(date.slice(0, 7));
}

/** "2027-06-30" -> "30.06.2027". */
export function formatIsoDate(date: string): string {
  const r = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  return r ? `${r[3]}.${r[2]}.${r[1]}` : date;
}

// ---------------------------------------------------------------------------
// Overview texts

export function financeErrorText(err: FinanceError | null | undefined): string {
  return err ? FINANCE_ERROR_TEXT[err] : 'Unbekannter Fehler';
}

/** Status of one connection, for StatusDot and the setup tile. */
export function serviceStatus(s: FinanceServiceSettings): { status: Status; label: string } {
  if (!s.url || !s.tokenSet) return { status: 'off', label: 'nicht eingerichtet' };
  if (s.lastError) return { status: 'crit', label: financeErrorText(s.lastError) };
  if (s.lastOkAt === null) return { status: 'info', label: 'noch nicht geprüft' };
  return { status: 'ok', label: 'verbunden' };
}

export const SERVICE_TITLE: Record<FinanceService, string> = {
  firefly: 'Firefly III',
  ghostfolio: 'Ghostfolio',
};

export function serviceStatusText(
  service: FinanceService,
  s: FinanceServiceSettings,
  now: Date,
): string {
  const name = SERVICE_TITLE[service];
  const last = s.lastOkAt ? new Date(s.lastOkAt) : null;
  if (!s.url || !s.tokenSet)
    return `${name} ist noch nicht eingerichtet. Adresse und Token eintragen, speichern, testen.`;
  if (s.lastError)
    return `${name}: ${financeErrorText(s.lastError)}${last ? `. Zuletzt ok ${formatAgo(last, now)}` : ''}.`;
  if (!last) return `${name} gespeichert, noch nicht abgefragt. „Verbindung testen“ prüft sofort.`;
  return `${name} verbunden, zuletzt abgefragt ${formatAgo(last, now)}.`;
}

/** Sparquote: "24 %", "—" without income. */
export function formatRate(rate: number | null): string {
  if (rate === null) return '—';
  return `${formatNumber(Math.round(rate * 100), 0)} %`;
}

/** Change of a category against the month before. */
export function categoryChange(
  cur: number,
  prev: number,
): { text: string; tone: 'ok' | 'warn' | undefined; sr: string } {
  if (prev <= 0) return { text: 'neu', tone: undefined, sr: 'im Vormonat nichts' };
  const f = (cur - prev) / prev;
  const p = Math.round(f * 100);
  if (p === 0) return { text: '±0 %', tone: undefined, sr: 'gleich wie im Vormonat' };
  const arrow = p > 0 ? '▲' : '▼';
  return {
    text: `${arrow} ${formatSignedPercent(f)}`,
    tone: p >= 20 ? 'warn' : p < 0 ? 'ok' : undefined,
    sr: `${formatSignedPercent(f)} zum Vormonat`,
  };
}

/** "••1234". */
export function ibanText(end: string | null): string {
  return end ? `••${end}` : '';
}

export function accountStatus(a: FinanceAccount): { status: Status; label: string } {
  return a.stale
    ? { status: 'warn', label: 'Abgleich prüfen' }
    : { status: 'ok', label: 'aktuell' };
}

export function accountSub(a: FinanceAccount, now: Date): string {
  const iban = ibanText(a.ibanEnd);
  const last = a.lastTransactionAt
    ? `letzte Buchung ${formatAgo(new Date(a.lastTransactionAt), now)}`
    : 'noch keine Buchung';
  return [iban, last].filter(Boolean).join(' · ');
}

/** Tone of a hint: StatusDot form plus text. */
export function hintStatus(h: FinanceHint): Status {
  switch (h.kind) {
    case 'goal_reached':
    case 'category_down':
      return 'ok';
    case 'savings_rate':
      return h.ratio !== null && h.ratio < 0 ? 'warn' : 'info';
    default:
      return 'warn';
  }
}

/**
 * German sentence of a rule based hint. `ratio` of a category is the change in percent
 * (rounded, capped at ±100), of the savings rate the share 0..1.
 */
export function hintText(h: FinanceHint, month: string, currency = 'EUR'): string {
  const subject = h.subject ?? '';
  const amount = h.amountCents !== null ? formatMoney(Math.abs(h.amountCents), currency) : null;
  // Categories: change in percent (20 = +20 %); savings rate: share 0..1.
  const pct =
    h.ratio !== null ? `${h.ratio > 0 ? '+' : ''}${formatNumber(Math.round(h.ratio), 0)} %` : null;
  switch (h.kind) {
    case 'category_up':
      return `${subject || 'Eine Kategorie'} ist teurer als im Vormonat${amount ? `: ${amount} mehr` : ''}${pct ? ` (${pct})` : ''}.`;
    case 'category_down':
      return `${subject || 'Eine Kategorie'} ist günstiger als im Vormonat${amount ? `: ${amount} weniger` : ''}${pct ? ` (${pct})` : ''}.`;
    case 'savings_rate':
      return `Sparquote im ${monthTitle(month)}: ${formatRate(h.ratio)}${amount ? `, ${amount} ${h.amountCents !== null && h.amountCents < 0 ? 'mehr ausgegeben' : 'gespart'}` : ''}.`;
    case 'negative_month':
      return `Minus im ${monthTitle(month)}${amount ? `: ${amount} mehr ausgegeben als eingenommen` : ''}.`;
    case 'goal_reached':
      return `Ziel ${subject} erreicht${amount ? `: ${amount}` : ''}.`;
    case 'goal_behind':
      return `${subject || 'Ein Ziel'} liegt hinter dem Plan${amount ? `: ${amount} pro Monat nötig bis zur Frist` : ''}.`;
    case 'stale_account':
      return `Bank-Abgleich prüfen: ${subject || 'ein Konto'} hat seit ${FINANCE_STALE_DAYS} Tagen keine neue Buchung. Die Freigabe bei der Bank ist vermutlich abgelaufen.`;
  }
}

// ---------------------------------------------------------------------------
// Goals

export const PRESET_LABEL: Record<GoalPreset, string> = {
  motorrad: 'Motorrad',
  auto: 'Auto',
  fahrrad: 'Fahrrad',
  reise: 'Reise',
  haus: 'Haus',
  laptop: 'Laptop',
  konsole: 'Konsole',
  kamera: 'Kamera',
  notgroschen: 'Notgroschen',
  geschenk: 'Geschenk',
  ring: 'Ring',
  sparschwein: 'Sparschwein',
};

export type GoalSourceKind = GoalSource['kind'];

export const SOURCE_LABEL: Record<GoalSourceKind, string> = {
  manual: 'Manuell (Einzahlungen hier)',
  firefly_piggy: 'Firefly-Sparschwein',
  firefly_account: 'Firefly-Konto',
  portfolio: 'Depot (Ghostfolio)',
};

/** "3.420 € von 8.000 €"; unknown amount: "? von 8.000 €". */
export function goalAmountText(g: GoalView, currency = 'EUR'): string {
  const cur = g.currentCents === null ? '–' : formatMoneyWhole(g.currentCents, currency);
  return `${cur} von ${formatMoneyWhole(g.targetCents, currency)}`;
}

export function goalReached(g: GoalView): boolean {
  return g.reachedAt !== null || g.progress >= 1;
}

/** Status of the tile: reached, behind plan, source broken, or on track. */
export function goalStatus(g: GoalView): { status: Status; label: string } | null {
  if (g.sourceError) return { status: 'off', label: 'Stand veraltet' };
  if (goalReached(g)) return { status: 'ok', label: 'erreicht' };
  if (g.deadline && g.forecastMonth && g.forecastMonth > g.deadline.slice(0, 7))
    return { status: 'warn', label: 'im Verzug' };
  return null;
}

/** Forecast lines under a goal, most important first. */
export function goalForecast(g: GoalView, currency = 'EUR'): string[] {
  if (g.sourceError)
    return [
      `Stand nicht abrufbar: ${financeErrorText(g.sourceError)}. Angezeigt wird der letzte Wert.`,
    ];
  if (goalReached(g)) {
    const at = g.reachedAt ? new Date(g.reachedAt) : null;
    return [at ? `Erreicht im ${monthLong(currentMonth(at))}.` : 'Erreicht.'];
  }
  const out: string[] = [];
  if (g.deadline && g.neededPerMonthCents !== null && g.neededPerMonthCents > 0)
    out.push(
      `Noch ${formatMoneyWhole(g.neededPerMonthCents, currency)} pro Monat bis ${dateMonthLong(g.deadline)}.`,
    );
  if (g.forecastMonth) out.push(`Erreicht ca. ${monthLong(g.forecastMonth)}.`);
  if (out.length === 0)
    out.push(
      g.monthlyCents === null
        ? 'Noch keine Prognose. Eine Sparrate pro Monat hilft.'
        : 'Noch keine Prognose.',
    );
  return out;
}

export interface GoalForm {
  name: string;
  target: string;
  preset: GoalPreset;
  sourceKind: GoalSourceKind;
  piggyBankId: string;
  accountId: string;
  /** Only manual goals: amount already saved. */
  saved: string;
  deadline: string;
  monthly: string;
}

export type GoalFormErrors = Partial<Record<keyof GoalForm, string>>;

export function emptyGoalForm(): GoalForm {
  return {
    name: '',
    target: '',
    preset: 'motorrad',
    sourceKind: 'manual',
    piggyBankId: '',
    accountId: '',
    saved: '',
    deadline: '',
    monthly: '',
  };
}

export function goalToForm(g: GoalView): GoalForm {
  return {
    name: g.name,
    target: centsToInput(g.targetCents),
    preset: g.preset,
    sourceKind: g.source.kind,
    piggyBankId: g.source.kind === 'firefly_piggy' ? g.source.piggyBankId : '',
    accountId: g.source.kind === 'firefly_account' ? g.source.accountId : '',
    saved: g.source.kind === 'manual' ? centsToInput(g.source.savedCents) : '',
    deadline: g.deadline ?? '',
    monthly: centsToInput(g.monthlyCents),
  };
}

function sourceOf(f: GoalForm, errors: GoalFormErrors, savedCents: number): GoalSource | undefined {
  switch (f.sourceKind) {
    case 'manual':
      return { kind: 'manual', savedCents };
    case 'firefly_piggy':
      if (!/^\d{1,12}$/.test(f.piggyBankId)) {
        errors.piggyBankId = 'Sparschwein auswählen';
        return undefined;
      }
      return { kind: 'firefly_piggy', piggyBankId: f.piggyBankId };
    case 'firefly_account':
      if (!/^\d{1,12}$/.test(f.accountId)) {
        errors.accountId = 'Konto auswählen';
        return undefined;
      }
      return { kind: 'firefly_account', accountId: f.accountId };
    case 'portfolio':
      return { kind: 'portfolio' };
  }
}

/** Form -> GoalCreate, with German field errors. */
export function buildGoal(f: GoalForm): { body?: GoalCreate; errors: GoalFormErrors } {
  const errors: GoalFormErrors = {};
  const name = goalNameSchema.safeParse(f.name);
  if (!name.success)
    errors.name = f.name.trim() ? 'Höchstens 60 Zeichen, keine spitzen Klammern' : 'Name fehlt';
  const target = parseEuro(f.target);
  if (target === null || target < 1) errors.target = 'Betrag in €, z. B. 8.000';
  let saved = 0;
  if (f.sourceKind === 'manual' && f.saved.trim()) {
    const s = parseEuro(f.saved);
    if (s === null || s < 0) errors.saved = 'Betrag in €, z. B. 1.250,50';
    else saved = s;
  }
  let monthly: number | null = null;
  if (f.monthly.trim()) {
    monthly = parseEuro(f.monthly);
    if (monthly === null || monthly < 1) errors.monthly = 'Betrag in €, z. B. 250';
  }
  const deadline = f.deadline.trim() || null;
  if (deadline !== null && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) errors.deadline = 'Datum wählen';
  const source = sourceOf(f, errors, saved);
  if (Object.keys(errors).length || !name.success || target === null || !source) return { errors };
  const parsed = goalCreateSchema.safeParse({
    name: name.data,
    targetCents: target,
    source,
    preset: f.preset,
    deadline,
    monthlyCents: monthly,
  });
  if (!parsed.success) return { errors: { name: 'Eingabe prüfen' } };
  return { body: parsed.data, errors };
}

/** Only the changed fields; a manual goal keeps its amount (deposits change it). */
export function buildGoalUpdate(
  g: GoalView,
  f: GoalForm,
): { body?: GoalUpdate; errors: GoalFormErrors } {
  const res = buildGoal(f);
  if (!res.body) return { errors: res.errors };
  const b = res.body;
  const out: GoalUpdate = {};
  if (b.name !== g.name) out.name = b.name;
  if (b.targetCents !== g.targetCents) out.targetCents = b.targetCents;
  if (b.preset !== g.preset) out.preset = b.preset;
  if ((b.deadline ?? null) !== g.deadline) out.deadline = b.deadline ?? null;
  if ((b.monthlyCents ?? null) !== g.monthlyCents) out.monthlyCents = b.monthlyCents ?? null;
  const sameSource =
    b.source.kind === g.source.kind &&
    (b.source.kind !== 'firefly_piggy' ||
      (g.source.kind === 'firefly_piggy' && g.source.piggyBankId === b.source.piggyBankId)) &&
    (b.source.kind !== 'firefly_account' ||
      (g.source.kind === 'firefly_account' && g.source.accountId === b.source.accountId)) &&
    (b.source.kind !== 'manual' ||
      (g.source.kind === 'manual' && g.source.savedCents === b.source.savedCents));
  if (!sameSource) out.source = b.source;
  return Object.keys(out).length ? { body: out, errors: {} } : { errors: {} };
}

// ---------------------------------------------------------------------------
// Image upload

export type GoalImageType = (typeof FINANCE_IMAGE_TYPES)[number];

export function isGoalImageType(t: string): t is GoalImageType {
  return (FINANCE_IMAGE_TYPES as readonly string[]).includes(t);
}

/**
 * Client-side check before the upload: PNG, JPEG or WebP by magic bytes (not by the file
 * name), at most 1 MB. The core checks again.
 */
export async function checkGoalImage(
  file: Blob,
): Promise<{ ok: true; type: GoalImageType } | { ok: false; error: string }> {
  if (file.size === 0) return { ok: false, error: 'Datei ist leer.' };
  if (file.size > FINANCE_IMAGE_MAX_BYTES)
    return {
      ok: false,
      error: `Bild ist ${formatNumber(file.size / 1024 / 1024, 1)} MB groß, erlaubt ist 1 MB. Kleiner speichern und erneut wählen.`,
    };
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const type = detectGoalImageType(head);
  if (!type) return { ok: false, error: 'Nur PNG, JPEG oder WebP.' };
  return { ok: true, type };
}

// ---------------------------------------------------------------------------
// Connection form

export interface ServiceForm {
  url: string;
  token: string;
  caCert: string;
}

export type ServiceFormErrors = Partial<Record<keyof ServiceForm, string>>;

export function serviceToForm(s: FinanceServiceSettings, suggestion?: string): ServiceForm {
  return { url: s.url ?? suggestion ?? '', token: '', caCert: '' };
}

/** True when the new URL has another origin and no new token: the core drops the old one. */
export function dropsToken(s: FinanceServiceSettings, f: ServiceForm): boolean {
  if (!s.tokenSet || !s.url || f.token.trim()) return false;
  const next = f.url.trim();
  if (!next) return true;
  const a = urlOrigin(s.url);
  const b = urlOrigin(next);
  return a !== null && b !== null && a !== b;
}

export function buildServicePatch(
  service: FinanceService,
  s: FinanceServiceSettings,
  f: ServiceForm,
): { body?: FinanceSettingsUpdate; errors: ServiceFormErrors } {
  const errors: ServiceFormErrors = {};
  const patch: { url?: string | null; token?: string; caCert?: string | null } = {};
  const url = f.url.trim();
  if (url !== (s.url ?? '')) {
    if (!url) patch.url = null;
    else {
      const r = integrationUrlSchema.safeParse(url);
      if (r.success) patch.url = r.data;
      else
        errors.url =
          r.error.issues[0]?.message && !r.error.issues[0].message.startsWith('Invalid')
            ? r.error.issues[0].message
            : 'Adresse mit http:// oder https://, z. B. https://firefly.tailnet.ts.net';
    }
  }
  const token = f.token.trim();
  if (token) {
    const r = financeTokenSchema.safeParse(token);
    if (r.success) patch.token = r.data;
    else errors.token = 'Token ohne Leerzeichen, mindestens 16 Zeichen';
  }
  const ca = f.caCert.trim();
  if (ca) {
    const r = caCertSchema.safeParse(ca);
    if (r.success) patch.caCert = r.data;
    else errors.caCert = 'PEM-Zertifikat erwartet (-----BEGIN CERTIFICATE-----)';
  }
  if (Object.keys(errors).length) return { errors };
  if (Object.keys(patch).length === 0) return { errors };
  return { body: { [service]: patch } as FinanceSettingsUpdate, errors };
}

/** Texts for the fixed answers of the goal routes (upload, deposit, limit). */
export function goalErrorText(err: unknown, action: 'save' | 'image' | 'deposit'): string {
  if (isApiError(err) && !err.hint) {
    if (action === 'image' && err.status === 413) return 'Bild ist größer als 1 MB.';
    if (action === 'image' && (err.status === 415 || err.status === 400))
      return 'Nur PNG, JPEG oder WebP. Die Datei passt nicht zu ihrem Typ.';
    if (action === 'deposit' && err.status === 400)
      return 'So viel ist nicht angespart. Betrag prüfen.';
    if (action === 'deposit' && err.status === 409)
      return 'Einzahlungen gehen nur bei manuellen Zielen.';
    if (action === 'save' && err.status === 409)
      return 'Höchstens 30 Sparziele. Ein altes löschen oder archivieren.';
  }
  return errorText(err);
}

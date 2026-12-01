import { and, like, ne } from 'drizzle-orm';
import {
  FINANCE_ERROR_TEXT,
  FINANCE_MAX_CENTS,
  FINANCE_MAX_GOALS,
  FINANCE_SERVICES,
  FINANCE_STALE_DAYS,
  FINANCE_SYNC_ALERT_KEY,
  detectGoalImageType,
  financeGoalAlertKey,
  financeStaleAlertKey,
  goalSchema,
  type FinanceAccount,
  type FinanceError,
  type FinanceHint,
  type FinanceOverview,
  type FinanceService as FinanceServiceId,
  type FinanceSettings,
  type FinanceSettingsUpdate,
  type FinanceSources,
  type FinanceTestResult,
  type Goal,
  type GoalCreate,
  type GoalDeposit,
  type GoalUpdate,
  type GoalView,
} from '@hz/shared';
import type { AppService } from '../appstore/service.js';
import { alerts as alertsTable } from '../db/schema.js';
import type { FeatureContext } from '../features.js';
import { HttpError } from '../http/errors.js';
import { IntegrationHttp, type IntegrationHttpOptions } from '../integrations/http.js';
import { DemoFirefly, DemoGhostfolio, demoGoals } from './demo.js';
import {
  FireflyClient,
  NotAssetError,
  type FfAccount,
  type FfBalanceResult,
  type FfCategory,
  type FfPiggy,
  type FfSummary,
  type FireflyApi,
} from './firefly.js';
import { GhostfolioClient, type GfPortfolio, type GhostfolioApi } from './ghostfolio.js';
import { financeErrorOf } from './http.js';
import { GoalImages, type GoalImageType } from './images.js';
import { GoalStore, goalBehind, goalView, newGoalId, type SourceValue } from './goals.js';
import { addMonths, currentMonth, monthRange, monthsEnding, todayDate } from './months.js';
import { FinanceStore, type ServiceUpdateResult } from './store.js';

const DAY = 24 * 60 * 60_000;
export const FINANCE_POLL_JOB = 'finance.poll';
/** Firefly failures in a row before `finance:sync` opens. */
export const FINANCE_SYNC_STREAK = 3;
/** Months besides the current one kept on demand (LRU). */
export const FINANCE_MONTH_CACHE = 6;
/** A failed on-demand month is retried after this. */
const MONTH_ERROR_TTL_MS = 60_000;
/** Most accounts whose last booking is asked for in one poll. */
const MAX_ACCOUNTS = 100;
/** Category change that makes a hint: at least 20 % and 50 €. */
const HINT_MIN_PCT = 20;
const HINT_MIN_CENTS = 5_000;

export interface FinanceServiceOptions {
  pollMs: number;
  httpOptions?: IntegrationHttpOptions;
}

interface AccountData extends FfAccount {
  lastTransactionAt: number | null;
}

/** Summaries of the 12 months ending with `month` plus categories of it and the month before. */
interface MonthBundle {
  month: string;
  at: number;
  summaries: Map<string, FfSummary[]>;
  categories: FfCategory[];
  prevCategories: FfCategory[];
}

interface FireflyState {
  /** Data of the last good poll (kept on errors, with `error` set). */
  accounts: AccountData[] | null;
  piggies: FfPiggy[] | null;
  bundle: MonthBundle | null;
  error: FinanceError | null;
}

interface GhostfolioState {
  portfolio: GfPortfolio | null;
  error: FinanceError | null;
}

interface MonthCacheEntry {
  at: number;
  bundle: MonthBundle | null;
  error: FinanceError | null;
}

const clampCents = (c: number): number =>
  Math.max(-FINANCE_MAX_CENTS, Math.min(FINANCE_MAX_CENTS, c));

function pick(list: readonly FfSummary[] | undefined, currency: string): FfSummary {
  return (
    list?.find((s) => s.currency === currency) ?? { currency, incomeCents: 0, expenseCents: 0 }
  );
}

function byCategory(list: readonly FfCategory[], currency: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of list) {
    if (c.currency !== currency) continue;
    out.set(c.name, (out.get(c.name) ?? 0) + c.expenseCents);
  }
  return out;
}

const emptyFirefly = (error: FinanceError | null): FireflyState => ({
  accounts: null,
  piggies: null,
  bundle: null,
  error,
});

/**
 * M43 Finanzen (api/finance.ts). Reads Firefly III and Ghostfolio (read only)
 * every FINANCE_POLL_MS while the module is on, keeps the current month in
 * memory and other months on demand (small LRU). Goals live in `settings`,
 * their pictures in `<HZ_DATA_DIR>/finance/`. With HZ_DEMO=1 an unconfigured
 * service is replaced by demo data.
 */
export class FinanceService {
  readonly http: IntegrationHttp;
  readonly stores: Record<FinanceServiceId, FinanceStore>;
  readonly goals: GoalStore;
  readonly images: GoalImages;
  private ff: FireflyState = emptyFirefly(null);
  private gf: GhostfolioState = { portfolio: null, error: null };
  private gfClient: { key: string; client: GhostfolioClient } | null = null;
  private readonly months = new Map<string, MonthCacheEntry>();
  private readonly inflight = new Map<string, Promise<MonthCacheEntry>>();
  private running: Promise<void> | null = null;
  /** Bumped on every settings change: results of older polls are dropped. */
  private gen = 0;
  private polledGen = -1;
  private ffFailures = 0;
  private removeJob: (() => void) | null = null;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly apps: Pick<AppService, 'list'> | null,
    private readonly opts: FinanceServiceOptions,
  ) {
    this.http = new IntegrationHttp(opts.httpOptions);
    this.stores = {
      firefly: new FinanceStore('firefly', ctx.db, ctx.box, ctx.now),
      ghostfolio: new FinanceStore('ghostfolio', ctx.db, ctx.box, ctx.now),
    };
    this.goals = new GoalStore(ctx.db, ctx.now);
    this.images = new GoalImages(ctx.config.dataDir);
  }

  get enabled(): boolean {
    return this.ctx.modules.enabled('finance');
  }

  /** HZ_DEMO=1: writes the demo goals once when none are stored. */
  seedDemo(): void {
    if (!this.ctx.config.demo) return;
    if (this.goals.list().length > 0) return;
    this.goals.save(demoGoals(this.ctx.now()));
  }

  // ---- lifecycle --------------------------------------------------------------------

  start(): void {
    if (this.removeJob) return;
    this.removeJob = this.ctx.scheduler.every(
      FINANCE_POLL_JOB,
      this.opts.pollMs,
      () => {
        // In the background: a slow Firefly never holds up other jobs.
        void this.poll();
      },
      { immediate: true },
    );
  }

  stop(): void {
    this.removeJob?.();
    this.removeJob = null;
  }

  /** Module switched off: no polls, no alerts, no cached bank data in memory. */
  disable(): void {
    this.stop();
    this.gen += 1;
    this.ff = emptyFirefly(null);
    this.gf = { portfolio: null, error: null };
    this.gfClient = null;
    this.months.clear();
    this.ffFailures = 0;
    this.ctx.alerts.resolveAllWithPrefix('finance:');
  }

  async idle(): Promise<void> {
    while (this.running || this.inflight.size > 0) {
      await this.running;
      await Promise.all([...this.inflight.values()]);
    }
  }

  // ---- clients ----------------------------------------------------------------------

  private fireflyApi(): { api: FireflyApi; real: boolean } | null {
    const cfg = this.stores.firefly.config();
    if (cfg) {
      return {
        api: new FireflyClient(this.http, { url: cfg.url, ca: cfg.ca }, cfg.token),
        real: true,
      };
    }
    return this.ctx.config.demo ? { api: new DemoFirefly(this.ctx.now), real: false } : null;
  }

  private ghostfolioApi(): { api: GhostfolioApi; real: boolean } | null {
    const cfg = this.stores.ghostfolio.config();
    if (cfg) {
      // Same client while URL/token/CA stay, so its short JWT is reused.
      const key = `${this.gen}`;
      if (this.gfClient?.key !== key) {
        this.gfClient = {
          key,
          client: new GhostfolioClient(
            this.http,
            { url: cfg.url, ca: cfg.ca },
            cfg.token,
            this.ctx.now,
          ),
        };
      }
      return { api: this.gfClient.client, real: true };
    }
    return this.ctx.config.demo ? { api: new DemoGhostfolio(), real: false } : null;
  }

  // ---- poll -------------------------------------------------------------------------

  poll(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.runPoll().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Waits for a poll of the current settings (first request after start or a change). */
  private async ensureFresh(): Promise<void> {
    for (let i = 0; i < 3 && this.polledGen !== this.gen && this.enabled; i += 1) {
      await this.poll();
    }
  }

  private async fetchBundle(api: FireflyApi, month: string): Promise<MonthBundle> {
    const summaries = new Map<string, FfSummary[]>();
    for (const m of monthsEnding(month, 12)) {
      const r = monthRange(m);
      summaries.set(m, await api.summary(r.start, r.end));
    }
    const cur = monthRange(month);
    const prev = monthRange(addMonths(month, -1));
    return {
      month,
      at: this.ctx.now(),
      summaries,
      categories: await api.categories(cur.start, cur.end),
      prevCategories: await api.categories(prev.start, prev.end),
    };
  }

  private async runPoll(): Promise<void> {
    const gen = this.gen;
    if (!this.enabled) return;
    const month = currentMonth(this.ctx.now());
    const ff = this.fireflyApi();
    const gf = this.ghostfolioApi();

    let ffNext: FireflyState;
    if (!ff) {
      ffNext = emptyFirefly('not_configured');
    } else {
      try {
        const accounts: AccountData[] = [];
        for (const a of (await ff.api.accounts()).slice(0, MAX_ACCOUNTS)) {
          accounts.push({ ...a, lastTransactionAt: await ff.api.lastTransactionAt(a.id) });
        }
        const piggies = await ff.api.piggyBanks();
        const bundle = await this.fetchBundle(ff.api, month);
        ffNext = { accounts, piggies, bundle, error: null };
      } catch (err) {
        ffNext = { ...this.ff, error: financeErrorOf(err) };
      }
    }

    let gfNext: GhostfolioState;
    if (!gf) {
      gfNext = { portfolio: null, error: 'not_configured' };
    } else {
      try {
        gfNext = { portfolio: await gf.api.portfolio(), error: null };
      } catch (err) {
        gfNext = { portfolio: this.gf.portfolio, error: financeErrorOf(err) };
      }
    }

    // Settings changed or module switched off meanwhile: these results belong to old settings.
    if (gen !== this.gen || !this.enabled) return;
    this.ff = ffNext;
    this.gf = gfNext;
    this.polledGen = gen;
    if (ff?.real) {
      this.stores.firefly.markResult(ffNext.error);
      this.syncAlert(ffNext.error);
      if (ffNext.error === null) this.staleAlerts(ffNext.accounts ?? []);
    }
    if (gf?.real) this.stores.ghostfolio.markResult(gfNext.error);
    this.checkReached();
  }

  private syncAlert(error: FinanceError | null): void {
    if (error === null) {
      this.ffFailures = 0;
      this.ctx.alerts.resolve(FINANCE_SYNC_ALERT_KEY, {
        title: 'Finanzen: Firefly III wieder erreichbar',
        body: 'Die Abfrage funktioniert wieder.',
      });
      return;
    }
    this.ffFailures += 1;
    if (this.ffFailures < FINANCE_SYNC_STREAK) return;
    this.ctx.alerts.raise(
      FINANCE_SYNC_ALERT_KEY,
      'warn',
      'Finanzen: Firefly III nicht erreichbar',
      `${FINANCE_ERROR_TEXT[error]}. Seit ${this.ffFailures} Abfragen keine neuen Daten.`,
      null,
      'system',
    );
  }

  private isStale(a: AccountData): boolean {
    return (
      a.iban !== null &&
      a.lastTransactionAt !== null &&
      this.ctx.now() - a.lastTransactionAt >= FINANCE_STALE_DAYS * DAY
    );
  }

  /** Accounts with an IBAN (fed by the bank import) and no booking for FINANCE_STALE_DAYS. */
  private staleAlerts(accounts: AccountData[]): void {
    const stale = new Set<string>();
    for (const a of accounts) {
      if (!this.isStale(a) || a.lastTransactionAt === null) continue;
      stale.add(financeStaleAlertKey(a.id));
      const days = Math.floor((this.ctx.now() - a.lastTransactionAt) / DAY);
      this.ctx.alerts.raise(
        financeStaleAlertKey(a.id),
        'info',
        `Bank-Abgleich prüfen: ${a.name}`,
        `Seit ${days} Tagen keine neue Buchung. Die Freigabe bei der Bank ist vermutlich abgelaufen.`,
        null,
        'system',
      );
    }
    const open = this.ctx.db
      .select({ key: alertsTable.key })
      .from(alertsTable)
      .where(and(like(alertsTable.key, 'finance:stale:%'), ne(alertsTable.state, 'resolved')))
      .all();
    for (const { key } of open) {
      if (!stale.has(key)) {
        this.ctx.alerts.resolve(key, {
          title: 'Bank-Abgleich wieder aktuell',
          body: 'Es kommen wieder neue Buchungen.',
        });
      }
    }
  }

  /** Drops everything that belongs to the old settings of a service. */
  private invalidate(service: FinanceServiceId): void {
    this.gen += 1;
    if (service === 'firefly') {
      this.ff = emptyFirefly(null);
      this.months.clear();
      this.ffFailures = 0;
      this.ctx.alerts.resolveAllWithPrefix('finance:stale:');
      this.ctx.alerts.resolve(FINANCE_SYNC_ALERT_KEY);
    } else {
      this.gf = { portfolio: null, error: null };
      this.gfClient = null;
    }
  }

  /** Background poll after a settings change (errors are in the state, never thrown). */
  private kick(): void {
    if (!this.enabled) return;
    void this.ensureFresh();
  }

  // ---- settings ---------------------------------------------------------------------

  settings(): FinanceSettings {
    return {
      firefly: this.stores.firefly.view(),
      ghostfolio: this.stores.ghostfolio.view(),
      suggestions: this.suggestions(),
    };
  }

  private suggestions(): FinanceSettings['suggestions'] {
    if (!this.apps || !this.ctx.modules.enabled('apps')) return [];
    const map: Record<string, FinanceServiceId> = {
      'firefly-iii': 'firefly',
      ghostfolio: 'ghostfolio',
    };
    try {
      return this.apps
        .list()
        .flatMap((a) => {
          const service = a.source === 'builtin' ? map[a.templateId] : undefined;
          if (service === undefined || a.url === null || a.url.length > 200) return [];
          return [{ service, appId: a.appId.slice(0, 64), url: a.url }];
        })
        .slice(0, 20);
    } catch {
      return [];
    }
  }

  updateSettings(
    body: FinanceSettingsUpdate,
  ): Partial<Record<FinanceServiceId, ServiceUpdateResult>> {
    const out: Partial<Record<FinanceServiceId, ServiceUpdateResult>> = {};
    for (const s of FINANCE_SERVICES) {
      const patch = body[s];
      if (patch === undefined) continue;
      const r = this.stores[s].update(patch);
      out[s] = r;
      if (r.urlChanged || r.tokenChanged || r.tokenDropped || r.caChanged) this.invalidate(s);
    }
    this.kick();
    return out;
  }

  clearSettings(service: FinanceServiceId): void {
    this.stores[service].clear();
    this.invalidate(service);
    this.kick();
  }

  /** Tries the stored (real) connection now. */
  async test(service: FinanceServiceId): Promise<FinanceTestResult> {
    const store = this.stores[service];
    const cfg = store.config();
    if (!cfg) return { ok: false, error: 'not_configured', version: null };
    const ep = { url: cfg.url, ca: cfg.ca };
    const api =
      service === 'firefly'
        ? new FireflyClient(this.http, ep, cfg.token)
        : new GhostfolioClient(this.http, ep, cfg.token, this.ctx.now);
    try {
      const version = await api.version();
      store.markResult(null);
      return { ok: true, error: null, version: version === null ? null : version.slice(0, 40) };
    } catch (err) {
      const error = financeErrorOf(err);
      store.markResult(error);
      return { ok: false, error, version: null };
    }
  }

  /**
   * Sets the opening balance of one Firefly asset account so that its balance is
   * the real one from the bank. Only an account the last poll listed; afterwards
   * a new poll, so the page shows the new balance at once.
   */
  async setAccountBalance(accountId: string, balanceCents: number): Promise<FfBalanceResult> {
    await this.ensureFresh();
    const ff = this.fireflyApi();
    if (!ff) throw new HttpError(409, 'conflict', undefined, 'Firefly III ist nicht eingerichtet');
    if (!(this.ff.accounts ?? []).some((a) => a.id === accountId)) {
      throw new HttpError(404, 'not_found');
    }
    let r: FfBalanceResult;
    try {
      r = await ff.api.setBalance(accountId, balanceCents, todayDate(this.ctx.now()));
    } catch (err) {
      if (err instanceof NotAssetError) {
        throw new HttpError(409, 'conflict', undefined, 'Nur Bestandskonten');
      }
      throw new HttpError(
        502,
        'internal',
        undefined,
        `Firefly III: ${FINANCE_ERROR_TEXT[financeErrorOf(err)]}`,
      );
    }
    // Drop cached months (the opening balance can fall into any of them) and poll again.
    this.months.clear();
    await this.running;
    await this.poll();
    return r;
  }

  // ---- overview ---------------------------------------------------------------------

  currentMonth(): string {
    return currentMonth(this.ctx.now());
  }

  private async monthBundle(month: string): Promise<MonthCacheEntry> {
    const now = this.ctx.now();
    const hit = this.months.get(month);
    if (hit) {
      const ttl = hit.error === null ? this.opts.pollMs : MONTH_ERROR_TTL_MS;
      if (now - hit.at < ttl) {
        this.months.delete(month);
        this.months.set(month, hit);
        return hit;
      }
    }
    const pending = this.inflight.get(month);
    if (pending) return pending;
    const gen = this.gen;
    const load = (async (): Promise<MonthCacheEntry> => {
      const ff = this.fireflyApi();
      if (!ff) return { at: now, bundle: null, error: 'not_configured' };
      try {
        return { at: now, bundle: await this.fetchBundle(ff.api, month), error: null };
      } catch (err) {
        return { at: now, bundle: null, error: financeErrorOf(err) };
      }
    })().then((entry) => {
      this.inflight.delete(month);
      if (gen === this.gen) {
        this.months.delete(month);
        this.months.set(month, entry);
        while (this.months.size > FINANCE_MONTH_CACHE) {
          const oldest = this.months.keys().next().value;
          if (oldest === undefined) break;
          this.months.delete(oldest);
        }
      }
      return entry;
    });
    this.inflight.set(month, load);
    return load;
  }

  private ffConfigured(): boolean {
    return this.stores.firefly.config() !== null || this.ctx.config.demo;
  }

  private gfConfigured(): boolean {
    return this.stores.ghostfolio.config() !== null || this.ctx.config.demo;
  }

  async overview(month: string): Promise<FinanceOverview> {
    await this.ensureFresh();
    let bundle: MonthBundle | null;
    let ffError: FinanceError | null;
    if (!this.ffConfigured()) {
      bundle = null;
      ffError = 'not_configured';
    } else if (this.ff.bundle?.month === month) {
      bundle = this.ff.bundle;
      ffError = this.ff.error;
    } else {
      const entry = await this.monthBundle(month);
      bundle = entry.bundle;
      ffError = entry.error ?? this.ff.error;
    }
    const gfError = this.gfConfigured() ? this.gf.error : 'not_configured';
    const portfolio = this.gfConfigured() ? this.gf.portfolio : null;
    const accounts = this.ffConfigured() ? (this.ff.accounts ?? []) : [];

    const all = [
      ...accounts.map((a) => a.currency),
      ...(bundle?.summaries.get(month) ?? []).map((s) => s.currency),
    ];
    const currency = all.includes('EUR') ? 'EUR' : (all[0] ?? 'EUR');

    const months = bundle
      ? monthsEnding(month, 12).map((m) => {
          const s = pick(bundle.summaries.get(m), currency);
          return {
            month: m,
            incomeCents: clampCents(s.incomeCents),
            expenseCents: clampCents(s.expenseCents),
          };
        })
      : [];
    const cur = months[months.length - 1];
    const incomeCents = cur?.incomeCents ?? 0;
    const expenseCents = cur?.expenseCents ?? 0;
    const netCents = clampCents(incomeCents - expenseCents);
    const savingsRate =
      incomeCents > 0 ? Math.max(-100, Math.min(1, netCents / incomeCents)) : null;

    const curCats = bundle ? byCategory(bundle.categories, currency) : new Map<string, number>();
    const prevCats = bundle
      ? byCategory(bundle.prevCategories, currency)
      : new Map<string, number>();
    const categories = [...curCats.entries()]
      .filter(([, c]) => c > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'de'))
      .slice(0, 8)
      .map(([name, c]) => ({
        name,
        expenseCents: clampCents(c),
        prevExpenseCents: clampCents(Math.max(0, prevCats.get(name) ?? 0)),
      }));

    const accountViews: FinanceAccount[] = accounts.slice(0, 100).map((a) => ({
      id: a.id,
      name: a.name,
      balanceCents: clampCents(a.balanceCents),
      currency: a.currency,
      ibanEnd: a.iban === null ? null : a.iban.slice(-4),
      lastTransactionAt: a.lastTransactionAt,
      stale: this.isStale(a),
    }));
    const balanceCents = clampCents(
      accountViews.filter((a) => a.currency === currency).reduce((s, a) => s + a.balanceCents, 0),
    );
    const portfolioView = portfolio
      ? {
          valueCents: clampCents(portfolio.valueCents),
          investedCents: clampCents(portfolio.investedCents),
          performance: portfolio.performance,
          currency: portfolio.currency,
        }
      : null;
    const netWorthCents = clampCents(
      balanceCents +
        (portfolioView && portfolioView.currency === currency ? portfolioView.valueCents : 0),
    );

    const goalViews = this.views();
    const hints: FinanceHint[] = [];
    if (bundle) {
      if (netCents < 0)
        hints.push({ kind: 'negative_month', subject: null, amountCents: netCents, ratio: null });
      for (const a of accountViews.filter((x) => x.stale)) {
        hints.push({ kind: 'stale_account', subject: a.name, amountCents: null, ratio: null });
      }
      for (const g of goalViews.filter(goalBehind)) {
        hints.push({
          kind: 'goal_behind',
          subject: g.name,
          amountCents: g.neededPerMonthCents,
          ratio: null,
        });
      }
      const changes = categories
        .filter((c) => c.prevExpenseCents > 0)
        .map((c) => ({ c, diff: c.expenseCents - c.prevExpenseCents }))
        .map((x) => ({ ...x, pct: (x.diff / x.c.prevExpenseCents) * 100 }));
      const ratio = (pct: number): number => Math.max(-100, Math.min(100, Math.round(pct)));
      for (const x of changes
        .filter((v) => v.pct >= HINT_MIN_PCT && v.diff >= HINT_MIN_CENTS)
        .sort((a, b) => b.diff - a.diff)
        .slice(0, 2)) {
        hints.push({
          kind: 'category_up',
          subject: x.c.name,
          amountCents: clampCents(x.diff),
          ratio: ratio(x.pct),
        });
      }
      for (const g of goalViews) {
        if (g.archived || g.reachedAt === null || currentMonth(g.reachedAt) !== month) continue;
        hints.push({
          kind: 'goal_reached',
          subject: g.name,
          amountCents: g.targetCents,
          ratio: null,
        });
      }
      for (const x of changes
        .filter((v) => v.pct <= -HINT_MIN_PCT && -v.diff >= HINT_MIN_CENTS)
        .sort((a, b) => a.diff - b.diff)
        .slice(0, 2)) {
        hints.push({
          kind: 'category_down',
          subject: x.c.name,
          amountCents: clampCents(x.diff),
          ratio: ratio(x.pct),
        });
      }
      if (savingsRate !== null) {
        hints.push({
          kind: 'savings_rate',
          subject: null,
          amountCents: netCents,
          ratio: savingsRate,
        });
      }
    }

    return {
      month,
      currency,
      firefly: { ok: ffError === null && this.ffConfigured(), error: ffError },
      ghostfolio: { ok: gfError === null && portfolio !== null, error: gfError },
      incomeCents,
      expenseCents,
      netCents,
      savingsRate,
      balanceCents,
      netWorthCents,
      months,
      categories,
      accounts: accountViews,
      portfolio: portfolioView,
      hints: hints.slice(0, 10),
      fetchedAt: bundle?.at ?? null,
    };
  }

  async sources(): Promise<FinanceSources> {
    await this.ensureFresh();
    if (!this.ffConfigured()) return { accounts: [], piggyBanks: [] };
    return {
      accounts: (this.ff.accounts ?? []).slice(0, 100).map((a) => ({
        id: a.id,
        name: a.name,
        balanceCents: clampCents(a.balanceCents),
      })),
      piggyBanks: (this.ff.piggies ?? []).slice(0, 100).map((p) => ({
        id: p.id,
        name: p.name,
        currentCents: clampCents(p.currentCents),
        targetCents: p.targetCents === null ? null : clampCents(p.targetCents),
      })),
    };
  }

  // ---- goals ------------------------------------------------------------------------

  private sourceValue(goal: Goal): SourceValue {
    const src = goal.source;
    switch (src.kind) {
      case 'manual':
        return { cents: src.savedCents, error: null };
      case 'portfolio': {
        if (!this.gfConfigured()) return { cents: null, error: 'not_configured' };
        if (this.gf.error !== null) return { cents: null, error: this.gf.error };
        return { cents: this.gf.portfolio?.valueCents ?? null, error: null };
      }
      case 'firefly_piggy':
      case 'firefly_account': {
        if (!this.ffConfigured()) return { cents: null, error: 'not_configured' };
        if (this.ff.error !== null) return { cents: null, error: this.ff.error };
        if (this.ff.accounts === null || this.ff.piggies === null)
          return { cents: null, error: null };
        const cents =
          src.kind === 'firefly_piggy'
            ? this.ff.piggies.find((p) => p.id === src.piggyBankId)?.currentCents
            : this.ff.accounts.find((a) => a.id === src.accountId)?.balanceCents;
        return cents === undefined
          ? { cents: null, error: 'bad_response' }
          : { cents, error: null };
      }
    }
  }

  private viewOf(goal: Goal): GoalView {
    return goalView(goal, this.sourceValue(goal), this.ctx.now());
  }

  private views(): GoalView[] {
    return this.goals.list().map((g) => this.viewOf(g));
  }

  /** Sets reachedAt once and raises `finance:goal:<id>` (info) the first time a goal is full. */
  private checkReached(): void {
    const reached = this.views().filter(
      (v) =>
        !v.archived &&
        v.reachedAt === null &&
        v.currentCents !== null &&
        v.currentCents >= v.targetCents,
    );
    if (reached.length === 0) return;
    const now = this.ctx.now();
    const ids = new Set(reached.map((v) => v.id));
    this.goals.save(this.goals.list().map((g) => (ids.has(g.id) ? { ...g, reachedAt: now } : g)));
    for (const v of reached) {
      this.ctx.alerts.raise(
        financeGoalAlertKey(v.id),
        'info',
        `Sparziel erreicht: ${v.name}`,
        `${v.name} ist zu 100 % angespart.`,
        null,
        'system',
      );
    }
  }

  private requireGoal(id: string): Goal {
    const g = this.goals.get(id);
    if (!g) throw new HttpError(404, 'not_found');
    return g;
  }

  async goalList(): Promise<GoalView[]> {
    await this.ensureFresh();
    return this.views();
  }

  async goal(id: string): Promise<GoalView> {
    await this.ensureFresh();
    return this.viewOf(this.requireGoal(id));
  }

  /** After a change: reached check, then the stored goal as view. */
  private async afterChange(id: string): Promise<GoalView> {
    await this.ensureFresh();
    this.checkReached();
    return this.viewOf(this.requireGoal(id));
  }

  createGoal(body: GoalCreate): Goal {
    const list = this.goals.list();
    if (list.length >= FINANCE_MAX_GOALS) {
      throw new HttpError(409, 'conflict', undefined, `Höchstens ${FINANCE_MAX_GOALS} Sparziele`);
    }
    if (body.source.kind === 'manual' && body.source.savedCents < 0) {
      throw new HttpError(
        400,
        'invalid_input',
        undefined,
        'Gesparter Betrag darf nicht negativ sein',
      );
    }
    const goal = goalSchema.parse({
      id: newGoalId(),
      name: body.name,
      targetCents: body.targetCents,
      source: body.source,
      preset: body.preset,
      deadline: body.deadline ?? null,
      monthlyCents: body.monthlyCents ?? null,
      hasImage: false,
      archived: false,
      order: Math.min(
        1000,
        list.reduce((m, g) => Math.max(m, g.order + 1), 0),
      ),
      createdAt: this.ctx.now(),
      reachedAt: null,
      deposits: [],
    } satisfies Goal);
    this.goals.save([...list, goal]);
    return goal;
  }

  async createGoalView(body: GoalCreate): Promise<GoalView> {
    return this.afterChange(this.createGoal(body).id);
  }

  async updateGoal(id: string, patch: GoalUpdate): Promise<GoalView> {
    const prev = this.requireGoal(id);
    if (patch.source?.kind === 'manual' && patch.source.savedCents < 0) {
      throw new HttpError(
        400,
        'invalid_input',
        undefined,
        'Gesparter Betrag darf nicht negativ sein',
      );
    }
    const next: Goal = { ...prev };
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.targetCents !== undefined) next.targetCents = patch.targetCents;
    if (patch.preset !== undefined) next.preset = patch.preset;
    if (patch.deadline !== undefined) next.deadline = patch.deadline;
    if (patch.monthlyCents !== undefined) next.monthlyCents = patch.monthlyCents;
    if (patch.archived !== undefined) next.archived = patch.archived;
    if (patch.order !== undefined) next.order = patch.order;
    if (patch.source !== undefined) {
      next.source = patch.source;
      if (patch.source.kind !== 'manual' || prev.source.kind !== 'manual') next.deposits = [];
    }
    // A new target or source can be reached (and announced) again.
    if (
      next.targetCents !== prev.targetCents ||
      JSON.stringify(next.source) !== JSON.stringify(prev.source)
    ) {
      next.reachedAt = null;
      this.ctx.alerts.resolve(financeGoalAlertKey(id));
    }
    this.goals.put(goalSchema.parse(next));
    return this.afterChange(id);
  }

  async deleteGoal(id: string): Promise<void> {
    this.requireGoal(id);
    await this.images.remove(id);
    this.goals.remove(id);
    this.ctx.alerts.resolve(financeGoalAlertKey(id));
  }

  async deposit(id: string, body: GoalDeposit): Promise<GoalView> {
    const goal = this.requireGoal(id);
    if (goal.source.kind !== 'manual') {
      throw new HttpError(409, 'conflict', undefined, 'Einzahlungen nur bei manuellen Zielen');
    }
    const saved = goal.source.savedCents + body.amountCents;
    if (saved < 0)
      throw new HttpError(400, 'invalid_input', undefined, 'Mehr abgehoben als gespart');
    if (saved > FINANCE_MAX_CENTS)
      throw new HttpError(400, 'invalid_input', undefined, 'Betrag zu hoch');
    const note = body.note === undefined || body.note === '' ? null : body.note;
    this.goals.put(
      goalSchema.parse({
        ...goal,
        source: { kind: 'manual', savedCents: saved },
        deposits: [
          { at: this.ctx.now(), amountCents: body.amountCents, note },
          ...goal.deposits,
        ].slice(0, 24),
      } satisfies Goal),
    );
    return this.afterChange(id);
  }

  async setImage(id: string, data: Buffer, declared: GoalImageType): Promise<GoalView> {
    const goal = this.requireGoal(id);
    if (data.length === 0 || detectGoalImageType(data) !== declared) {
      throw new HttpError(400, 'invalid_input', undefined, 'Nur PNG, JPEG oder WebP');
    }
    await this.images.write(id, data);
    this.goals.put({ ...goal, hasImage: true });
    return this.goal(id);
  }

  async deleteImage(id: string): Promise<GoalView> {
    const goal = this.requireGoal(id);
    await this.images.remove(id);
    this.goals.put({ ...goal, hasImage: false });
    return this.goal(id);
  }

  async readImage(id: string): Promise<{ data: Buffer; type: GoalImageType } | null> {
    const goal = this.requireGoal(id);
    if (!goal.hasImage) return null;
    return this.images.read(id);
  }
}

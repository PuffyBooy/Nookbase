import type { FinanceAccount, FinanceOverview, GoalView } from '@hz/shared';
import { useState, type ReactElement } from 'react';
import {
  Alert,
  Badge,
  Button,
  Donut,
  Metric,
  MonthBars,
  SplitBar,
  StatusDot,
  Tile,
  TrendArea,
  vizClass,
  vizSlot,
  type DonutSegment,
  type VizColor,
} from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import {
  accountSub,
  categoryChange,
  categorySlices,
  cumulativeSurplus,
  currentMonth,
  financeErrorText,
  formatMoney,
  formatMoneyWhole,
  formatRate,
  formatSignedPercent,
  hintStatus,
  hintText,
  monthShort,
  monthTitle,
  moneyUnit,
  moneyValue,
  shiftMonth,
  useFinanceOverview,
  useFinanceSettings,
  useGoals,
} from '../../lib/finance.js';
import { formatNumber, formatTime } from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';
import { BalanceDialog } from './BalanceDialog.js';
import { DepositDialog } from './DepositDialog.js';
import { FinanceSetupTile } from './FinanceSetupTile.js';
import { GoalDialog } from './GoalDialog.js';
import { GoalsTile } from './GoalsTile.js';
import { useT } from '../../i18n/dict.js';
import { financeDict } from './i18n.js';

type GoalEdit = { kind: 'new' } | { kind: 'edit'; goal: GoalView } | null;

/**
 * /finance (M43, module finance; graphical since 2026-12): connection problems first,
 * then the month as one ring (spent and left over), the savings goals with forecast,
 * the 12 months with the running surplus, categories as a ring, the accounts as one
 * split bar, the depot, hints and at the end the connections. Without Firefly the
 * setup guide comes first.
 */
export function FinancePage(): ReactElement | null {
  const now = useNow(60_000);
  const settings = useFinanceSettings();
  const configured = !!settings.data?.firefly.url && !!settings.data.firefly.tokenSet;
  const [month, setMonth] = useState<string | null>(null);
  // Always asked: with HZ_DEMO=1 the core answers with demo data while nothing is set up.
  const overview = useFinanceOverview(month, !!settings.data);
  // Goal estimates always use the 12 months up to now, not the month browsed to.
  const currentOverview = useFinanceOverview(null, !!settings.data);
  const goals = useGoals();
  const [edit, setEdit] = useState<GoalEdit>(null);
  const [deposit, setDeposit] = useState<GoalView | null>(null);

  if (settings.isError && !settings.data) return <FormError title={errorText(settings.error)} />;
  if (!settings.data) return null;
  const s = settings.data;
  const ov = overview.data;
  // Numbers exist once Firefly is set up, or the core answers anyway (demo data).
  const hasData = configured || !!ov?.firefly.ok;
  const sourcesOn = {
    firefly: hasData,
    ghostfolio: (!!s.ghostfolio.url && s.ghostfolio.tokenSet) || !!ov?.portfolio,
  };
  const shown = ov?.month ?? month ?? currentMonth(now);
  const latest = currentMonth(now);

  const goalsTile = (
    <GoalsTile
      goals={goals.data}
      error={goals.isError ? errorText(goals.error) : null}
      currency={ov?.currency ?? 'EUR'}
      overview={currentOverview.data}
      month={latest}
      onNew={() => setEdit({ kind: 'new' })}
      onEdit={(goal) => setEdit({ kind: 'edit', goal })}
      onDeposit={setDeposit}
    />
  );

  return (
    <>
      <div className="hz-grid app-grid" data-testid="finance">
        {!hasData ? (
          <>
            <FinanceSetupTile settings={s} now={now} guideOpen />
            {goalsTile}
          </>
        ) : (
          <>
            {ov ? <ConnectionAlerts overview={ov} /> : null}
            {overview.isError && !ov ? (
              <div className="hz-span-4">
                <FormError title={errorText(overview.error)} />
              </div>
            ) : null}
            <MonthTile
              overview={ov}
              month={shown}
              canNext={shown < latest}
              onMonth={(m) => setMonth(m === latest ? null : m)}
            />
            {goalsTile}
            {ov ? (
              <>
                <YearTile overview={ov} onMonth={(m) => setMonth(m === latest ? null : m)} />
                <CategoriesTile overview={ov} />
                <AccountsTile overview={ov} now={now} />
                {ov.portfolio ? <PortfolioTile overview={ov} /> : null}
                <HintsTile overview={ov} />
              </>
            ) : null}
            <FinanceSetupTile settings={s} now={now} guideOpen={false} />
          </>
        )}
      </div>
      {edit ? (
        <GoalDialog
          goal={edit.kind === 'edit' ? edit.goal : null}
          sourcesOn={sourcesOn}
          onClose={() => setEdit(null)}
        />
      ) : null}
      {deposit ? <DepositDialog goal={deposit} onClose={() => setDeposit(null)} /> : null}
    </>
  );
}

/** Firefly or Ghostfolio not reachable: a crit line on top, the numbers below are older. */
function ConnectionAlerts({ overview: ov }: { overview: FinanceOverview }): ReactElement | null {
  const t = useT(financeDict);
  const lines: string[] = [];
  if (!ov.firefly.ok)
    lines.push(t('fireflyIii', { financeErrorText: financeErrorText(ov.firefly.error) }));
  if (!ov.ghostfolio.ok && ov.ghostfolio.error && ov.ghostfolio.error !== 'not_configured')
    lines.push(t('ghostfolio', { financeErrorText: financeErrorText(ov.ghostfolio.error) }));
  if (!lines.length) return null;
  return (
    <div className="hz-span-4 app-stack" data-testid="finance-problems">
      {lines.map((l) => (
        <Alert key={l} tone="crit" title={l}>
          {t('theNumbersBelowAre')}
        </Alert>
      ))}
    </div>
  );
}

function MonthSwitch({
  month,
  canNext,
  onMonth,
}: {
  month: string;
  canNext: boolean;
  onMonth: (m: string) => void;
}): ReactElement {
  const t = useT(financeDict);
  return (
    <div className="app-month" role="group" aria-label={t('chooseMonth')}>
      <Button
        size="sm"
        variant="ghost"
        aria-label={t('previousMonth', { monthTitle: monthTitle(shiftMonth(month, -1)) })}
        onClick={() => onMonth(shiftMonth(month, -1))}
      >
        ←
      </Button>
      <span className="app-month-name" aria-live="polite" data-testid="finance-month">
        {monthTitle(month)}
      </span>
      <Button
        size="sm"
        variant="ghost"
        aria-label={t('nextMonth', { monthTitle: monthTitle(shiftMonth(month, 1)) })}
        disabled={!canNext}
        onClick={() => onMonth(shiftMonth(month, 1))}
      >
        →
      </Button>
    </div>
  );
}

/** Legend entry: coloured key, label in ink, value in mono. */
function Figure({
  color,
  label,
  value,
  tone,
}: {
  color?: VizColor | undefined;
  label: string;
  value: string;
  tone?: 'crit' | undefined;
}): ReactElement {
  return (
    <div className="app-fin-fig">
      <span className="hz-label app-fin-fig-label">
        {color ? <i className={`hz-viz-key ${vizClass(color)}`} aria-hidden="true" /> : null}
        {label}
      </span>
      <span className={`app-fin-fig-val hz-mono${tone ? ` hz-delta-${tone}` : ''}`}>{value}</span>
    </div>
  );
}

function MonthTile({
  overview: ov,
  month,
  canNext,
  onMonth,
}: {
  overview: FinanceOverview | undefined;
  month: string;
  canNext: boolean;
  onMonth: (m: string) => void;
}): ReactElement {
  const t = useT(financeDict);
  const cur = ov?.currency ?? 'EUR';
  const unit = moneyUnit(cur);
  const money = (c: number): string => formatMoney(c, cur);
  let ring: DonutSegment[] = [];
  if (ov) {
    ring =
      ov.netCents >= 0
        ? [
            { label: t('leftOver'), value: ov.netCents, tone: 'ok' },
            { label: t('expenses'), value: ov.expenseCents, tone: 'muted' },
          ]
        : [
            { label: t('deficit'), value: -ov.netCents, tone: 'crit' },
            { label: t('coveredByIncome'), value: ov.incomeCents, tone: 'muted' },
          ];
  }
  return (
    <Tile
      title={monthTitle(month)}
      icon="cpu"
      span={4}
      actions={<MonthSwitch month={month} canNext={canNext} onMonth={onMonth} />}
      footer={
        ov?.fetchedAt ? (
          <span>{t('asOfFireflyIii', { time: formatTime(new Date(ov.fetchedAt)) })}</span>
        ) : undefined
      }
    >
      {ov ? (
        <div className="app-fin-hero" data-testid="finance-metrics">
          <div className="app-fin-hero-main">
            <div className="app-fin-hero-top">
              {ov.portfolio ? (
                <Metric
                  label={t('netWorth')}
                  value={moneyValue(ov.netWorthCents)}
                  unit={unit}
                  hint={t('accountsPortfolio')}
                />
              ) : null}
              <Metric
                className={ov.portfolio ? 'app-fin-sub' : undefined}
                label={t('balance')}
                value={moneyValue(ov.balanceCents)}
                unit={unit}
              />
            </div>
            <div className="app-fin-figs">
              <Figure label={t('income')} value={money(ov.incomeCents)} />
              <Figure
                color={{ tone: 'muted' }}
                label={t('expenses')}
                value={money(ov.expenseCents)}
              />
              {ov.netCents >= 0 ? (
                <Figure
                  color={{ tone: 'ok' }}
                  label={t('leftOver')}
                  value={`+${money(ov.netCents)}`}
                />
              ) : (
                <Figure
                  color={{ tone: 'crit' }}
                  label={t('deficit')}
                  value={money(ov.netCents)}
                  tone="crit"
                />
              )}
            </div>
          </div>
          <Donut
            className="app-fin-ring"
            size={156}
            thickness={14}
            segments={ring}
            formatValue={money}
            centerValue={formatRate(ov.savingsRate)}
            centerLabel={t('savingsRate')}
            label={t(ov.netCents >= 0 ? 'savingsRing' : 'savingsRingDeficit', {
              month: monthTitle(ov.month),
            })}
          />
        </div>
      ) : (
        <p className="app-empty">{t('loadingNumbersFromFirefly')}</p>
      )}
    </Tile>
  );
}

function YearTile({
  overview: ov,
  onMonth,
}: {
  overview: FinanceOverview;
  onMonth: (m: string) => void;
}): ReactElement {
  const t = useT(financeDict);
  const idx = ov.months.findIndex((m) => m.month === ov.month);
  const sums = cumulativeSurplus(ov.months);
  const total = sums[sums.length - 1] ?? 0;
  const n = formatNumber(ov.months.length, 0);
  return (
    <Tile title={t('history')} icon="cpu" span={2}>
      {ov.months.length ? (
        <div className="app-fin-year">
          <MonthBars
            months={ov.months.map((m) => ({
              label: monthShort(m.month),
              title: monthTitle(m.month),
              income: m.incomeCents,
              expense: m.expenseCents,
            }))}
            activeIndex={idx >= 0 ? idx : undefined}
            onSelect={(i) => {
              const m = ov.months[i];
              if (m) onMonth(m.month);
            }}
            formatValue={(c) => formatMoney(c, ov.currency)}
            incomeLabel={t('income')}
            expenseLabel={t('expenses')}
          />
          <div className="app-fin-trend">
            <p className="app-fin-caption">
              {total >= 0
                ? t('savedOverMonths', { n, amount: formatMoneyWhole(total, ov.currency) })
                : t('lostOverMonths', { n, amount: formatMoneyWhole(-total, ov.currency) })}
            </p>
            <TrendArea
              height={72}
              points={ov.months.map((m, i) => ({
                label: monthShort(m.month),
                title: monthTitle(m.month),
                value: sums[i] ?? 0,
              }))}
              formatValue={(c) => formatMoneyWhole(c, ov.currency)}
              label={t('cumulativeSurplus')}
              nameHeader={t('month')}
              valueHeader={t('cumulativeSurplus')}
            />
          </div>
        </div>
      ) : (
        <p className="app-empty">{t('noTransactionsYet')}</p>
      )}
    </Tile>
  );
}

function CategoriesTile({ overview: ov }: { overview: FinanceOverview }): ReactElement {
  const t = useT(financeDict);
  const slices = categorySlices(ov);
  const money = (c: number): string => formatMoney(c, ov.currency);
  const colorOf = (i: number, rest: boolean): VizColor => ({
    slot: rest ? 'rest' : vizSlot(i),
  });
  return (
    <Tile title={t('expensesByCategory')} icon="cpu" span={2} count={slices.length}>
      {slices.length ? (
        <div className="app-fin-split">
          <Donut
            size={168}
            thickness={18}
            segments={slices.map((c, i) => ({
              label: c.name,
              value: c.expenseCents,
              ...colorOf(i, c.rest),
            }))}
            formatValue={money}
            centerValue={formatMoneyWhole(ov.expenseCents, ov.currency)}
            centerLabel={t('expenses')}
            label={t('expensesByCategory')}
            nameHeader={t('category')}
            valueHeader={t('amountCol')}
          />
          <ul className="app-cats" data-testid="finance-categories">
            {slices.map((c, i) => {
              const ch = c.rest ? null : categoryChange(c.expenseCents, c.prevExpenseCents);
              return (
                <li key={c.name} className="app-cat">
                  <i className={`hz-viz-key ${vizClass(colorOf(i, c.rest))}`} aria-hidden="true" />
                  <span className="app-cat-name">{c.name}</span>
                  <span className="app-cat-val hz-mono">{money(c.expenseCents)}</span>
                  {ch ? (
                    <span
                      className={`app-cat-delta hz-delta${ch.tone ? ` hz-delta-${ch.tone}` : ''}`}
                      title={ch.sr}
                    >
                      <span aria-hidden="true">{ch.text}</span>
                      <span className="hz-sr">{ch.sr}</span>
                    </span>
                  ) : (
                    <span className="app-cat-delta" />
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <p className="app-empty">{t('noExpensesIn', { monthTitle: monthTitle(ov.month) })}</p>
      )}
    </Tile>
  );
}

function AccountsTile({
  overview: ov,
  now,
}: {
  overview: FinanceOverview;
  now: Date;
}): ReactElement {
  const t = useT(financeDict);
  const [fix, setFix] = useState<FinanceAccount | null>(null);
  const stale = ov.accounts.filter((a) => a.stale).length;
  // Largest first; only positive balances in the main currency are part of the bar.
  const sorted = [...ov.accounts].sort((a, b) => {
    const ia = a.currency === ov.currency ? 0 : 1;
    const ib = b.currency === ov.currency ? 0 : 1;
    return ia - ib || b.balanceCents - a.balanceCents;
  });
  const colors = new Map<string, VizColor>();
  let slot = 0;
  for (const a of sorted) {
    if (a.currency === ov.currency && a.balanceCents > 0)
      colors.set(a.id, { slot: vizSlot(slot++) });
  }
  const inBar = sorted.filter((a) => colors.has(a.id));
  const money = (c: number): string => formatMoney(c, ov.currency);
  return (
    <Tile
      title={t('accounts')}
      icon="lock"
      span={2}
      count={ov.accounts.length}
      status={stale ? 'warn' : undefined}
      statusLabel={stale ? t('checkSync', { stale }) : undefined}
    >
      {ov.accounts.length ? (
        <div className="app-fin-accounts">
          <Metric
            label={t('totalBalance')}
            value={moneyValue(ov.balanceCents)}
            unit={moneyUnit(ov.currency)}
          />
          <SplitBar
            label={t('accountShares')}
            formatValue={money}
            parts={inBar.map((a) => ({
              label: a.name,
              value: a.balanceCents,
              ...colors.get(a.id),
            }))}
          />
          <ul className="app-accounts" data-testid="finance-accounts">
            {sorted.map((a) => {
              const color = colors.get(a.id) ?? { tone: 'muted' as const };
              return (
                <li key={a.id} className="app-account">
                  <i className={`hz-viz-key ${vizClass(color)}`} aria-hidden="true" />
                  <span className="app-account-main">
                    <span className="app-account-name">{a.name}</span>
                    <span className="app-account-sub">
                      {accountSub(a, now)}
                      {a.currency !== ov.currency ? ` · ${t('notSummed')}` : ''}
                    </span>
                    {a.stale ? (
                      <span className="app-account-badge">
                        <Badge tone="warn">{t('checkSync2')}</Badge>
                      </span>
                    ) : null}
                  </span>
                  <span className="app-account-end">
                    <span className="app-account-val hz-mono">
                      {formatMoney(a.balanceCents, a.currency)}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('fixBalanceAria', { name: a.name })}
                      onClick={() => setFix(a)}
                    >
                      {t('fixBalance')}
                    </Button>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : (
        <p className="app-empty">{t('noAccountsInFirefly')}</p>
      )}
      {fix ? <BalanceDialog account={fix} onClose={() => setFix(null)} /> : null}
    </Tile>
  );
}

function HintsTile({ overview: ov }: { overview: FinanceOverview }): ReactElement {
  const t = useT(financeDict);
  return (
    <Tile title={t('hints')} icon="bell" span={2} count={ov.hints.length || undefined}>
      {ov.hints.length ? (
        <ul className="app-hints" data-testid="finance-hints">
          {ov.hints.map((h, i) => {
            const st = hintStatus(h);
            return (
              <li key={`${h.kind}-${h.subject ?? ''}-${i}`} className="app-hint">
                <StatusDot status={st} />
                <span>{hintText(h, ov.month, ov.currency)}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="app-empty">{t('nothingUnusualIn', { monthTitle: monthTitle(ov.month) })}</p>
      )}
    </Tile>
  );
}

function PortfolioTile({ overview: ov }: { overview: FinanceOverview }): ReactElement | null {
  const t = useT(financeDict);
  const p = ov.portfolio;
  if (!p) return null;
  const gain = p.valueCents - p.investedCents;
  const money = (c: number): string => formatMoney(c, p.currency);
  const sign = gain > 0 ? '+' : '';
  return (
    <Tile
      title={t('portfolio')}
      icon="cpu"
      span={2}
      status={ov.ghostfolio.ok ? undefined : 'off'}
      statusLabel={ov.ghostfolio.ok ? undefined : t('stateOutdated')}
      footer={<span>{t('ghostfolioPricesViaYahoo')}</span>}
    >
      <div className="app-fin-accounts" data-testid="finance-portfolio">
        <Metric
          label={t('portfolioValue')}
          value={moneyValue(p.valueCents)}
          unit={moneyUnit(p.currency)}
          delta={p.performance === null ? undefined : formatSignedPercent(p.performance)}
          deltaTone={gain >= 0 ? 'ok' : 'crit'}
          hint={p.performance === null ? undefined : t('sinceStart')}
        />
        <SplitBar
          label={t('portfolioSplit')}
          formatValue={money}
          parts={
            gain >= 0
              ? [
                  { label: t('paidIn'), value: p.investedCents, tone: 'muted' },
                  { label: t('gain'), value: gain, tone: 'ok' },
                ]
              : [
                  { label: t('portfolioValue'), value: p.valueCents, tone: 'muted' },
                  { label: t('loss'), value: -gain, tone: 'crit' },
                ]
          }
        />
        <div className="app-fin-figs">
          <Figure color={{ tone: 'muted' }} label={t('paidIn')} value={money(p.investedCents)} />
          {gain >= 0 ? (
            <Figure color={{ tone: 'ok' }} label={t('gain')} value={`${sign}${money(gain)}`} />
          ) : (
            <Figure color={{ tone: 'crit' }} label={t('loss')} value={money(gain)} tone="crit" />
          )}
        </div>
      </div>
    </Tile>
  );
}

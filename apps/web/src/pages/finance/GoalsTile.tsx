import { FINANCE_MAX_GOALS, type FinanceOverview, type GoalView } from '@hz/shared';
import { useId, useState, type ReactElement } from 'react';
import { Button, GoalFill, SplitBar, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import {
  SOURCE_LABEL,
  averageSurplus,
  dateMonthLong,
  etaFromPace,
  formatMoneyWhole,
  goalAmountText,
  goalForecast,
  goalImageUrl,
  goalReached,
  goalStatus,
  monthLong,
  monthsBetween,
  monthsFromNowText,
  whatIfMax,
  whatIfStart,
} from '../../lib/finance.js';
import { useImageVersion } from './imageVersion.js';
import { useT } from '../../i18n/dict.js';
import { financeDict } from './i18n.js';

/**
 * Sparziele: one card per goal with the picture that fills up, a bar with what is saved
 * and what is missing, when it is reached (pace of the goal or, without one, the average
 * surplus of the last months) and a collapsed "what if" slider.
 */
export function GoalsTile({
  goals,
  error,
  currency,
  overview,
  month,
  onNew,
  onEdit,
  onDeposit,
}: {
  goals: GoalView[] | undefined;
  error: string | null;
  currency: string;
  /** For the estimate from the average surplus; may still be loading. */
  overview: FinanceOverview | undefined;
  /** Current month ("2026-12"): forecasts count from here. */
  month: string;
  onNew: () => void;
  onEdit: (g: GoalView) => void;
  onDeposit: (g: GoalView) => void;
}): ReactElement {
  const t = useT(financeDict);
  const active = (goals ?? []).filter((g) => !g.archived).sort((a, b) => a.order - b.order);
  const full = (goals?.length ?? 0) >= FINANCE_MAX_GOALS;
  const surplus = overview ? averageSurplus(overview.months, month) : null;
  return (
    <Tile
      title={t('savingsGoals')}
      icon="check"
      span={4}
      count={goals ? active.length : undefined}
      actions={
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          onClick={onNew}
          disabled={!goals || full}
          title={full ? t('atMostGoals', { FINANCE_MAX_GOALS }) : undefined}
        >
          {t('newGoal')}
        </Button>
      }
    >
      {error ? <FormError title={error} /> : null}
      {goals && active.length === 0 ? <p className="app-empty">{t('noSavingsGoalYet')}</p> : null}
      {active.length ? (
        <ul className="app-goals" data-testid="finance-goals">
          {active.map((g) => (
            <GoalCard
              key={g.id}
              goal={g}
              currency={currency}
              month={month}
              surplus={surplus}
              onEdit={() => onEdit(g)}
              onDeposit={() => onDeposit(g)}
            />
          ))}
        </ul>
      ) : null}
    </Tile>
  );
}

function GoalCard({
  goal: g,
  currency,
  month,
  surplus,
  onEdit,
  onDeposit,
}: {
  goal: GoalView;
  currency: string;
  month: string;
  surplus: number | null;
  onEdit: () => void;
  onDeposit: () => void;
}): ReactElement {
  const t = useT(financeDict);
  const version = useImageVersion(g.id);
  const st = goalStatus(g);
  const money = (c: number): string => formatMoneyWhole(c, currency);
  const reached = goalReached(g);
  const current = g.currentCents;
  const remaining = current === null ? null : Math.max(0, g.targetCents - current);
  const open = current !== null && !reached && g.sourceError === null;

  // Forecast: the core's pace first, else the average surplus of the last months.
  let eta: { main: string; why: string } | null = null;
  if (open && remaining !== null) {
    if (g.forecastMonth && g.paceCents !== null) {
      eta = {
        main: t('etaExpected', {
          month: monthLong(g.forecastMonth),
          when: monthsFromNowText(monthsBetween(month, g.forecastMonth)),
        }),
        why: t(g.paceSource === 'deposits' ? 'paceDeposits' : 'pacePlan', {
          amount: money(g.paceCents),
        }),
      };
    } else if (g.forecastMonth) {
      eta = {
        main: t('etaExpected', {
          month: monthLong(g.forecastMonth),
          when: monthsFromNowText(monthsBetween(month, g.forecastMonth)),
        }),
        why: '',
      };
    } else {
      const est = etaFromPace(remaining, surplus, month);
      if (est && surplus !== null)
        eta = {
          main: t('etaEstimated', {
            month: monthLong(est),
            when: monthsFromNowText(monthsBetween(month, est)),
          }),
          why: t('paceSurplus', { amount: money(surplus) }),
        };
    }
  }
  const notes: string[] = [];
  if (!open) notes.push(...goalForecast(g, currency));
  else {
    if (!eta) notes.push(g.monthlyCents === null ? t('noForecastYetA') : t('noForecastYet'));
    if (g.deadline && g.neededPerMonthCents !== null && g.neededPerMonthCents > 0)
      notes.push(
        t('stillPerMonthUntil', {
          moneyWhole: money(g.neededPerMonthCents),
          dateMonthLong: dateMonthLong(g.deadline),
        }),
      );
  }

  return (
    <li className="app-goal" data-testid={`goal-${g.id}`}>
      <div className="app-goal-head">
        <h3 className="app-goal-name">{g.name}</h3>
        {st ? <StatusDot status={st.status} label={st.label} /> : null}
      </div>
      <GoalFill
        progress={g.progress}
        preset={g.preset}
        imageUrl={g.hasImage ? goalImageUrl(g.id, version) : undefined}
        label={g.name}
        stale={g.sourceError !== null}
      />
      <SplitBar
        className="app-goal-bar"
        label={t('goalProgress', { name: g.name })}
        formatValue={money}
        parts={[
          {
            label: t('saved'),
            value: Math.min(current ?? 0, g.targetCents),
            tone: g.sourceError ? 'muted' : 'ok',
          },
          { label: t('missing'), value: remaining ?? g.targetCents, tone: 'muted' },
        ]}
      />
      <div className="app-goal-money">
        {open && remaining !== null ? (
          <p className="app-goal-left hz-mono">{t('goalLeft', { amount: money(remaining) })}</p>
        ) : null}
        <p className="app-goal-amount hz-mono">{goalAmountText(g, currency)}</p>
      </div>
      <div className="app-goal-notes">
        {eta ? (
          <>
            <p className="app-goal-eta">{eta.main}</p>
            {eta.why ? <p className="app-goal-note">{eta.why}</p> : null}
          </>
        ) : null}
        {notes.map((l) => (
          <p key={l} className="app-goal-note">
            {l}
          </p>
        ))}
        <p className="app-goal-source">{SOURCE_LABEL[g.source.kind]}</p>
      </div>
      {open && remaining !== null ? (
        <WhatIf
          key={`${g.id}-${surplus ?? 'none'}`}
          goal={g}
          remaining={remaining}
          month={month}
          surplus={surplus}
          money={money}
        />
      ) : null}
      <div className="app-goal-actions">
        {g.source.kind === 'manual' ? (
          <Button size="sm" icon="plus" onClick={onDeposit} aria-label={`${g.name}: Einzahlen`}>
            {t('deposit')}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`${g.name} bearbeiten`}>
          {t('edit')}
        </Button>
      </div>
    </li>
  );
}

/** "Was wäre wenn": a slider for the saving per month, the month it would be reached. */
function WhatIf({
  goal: g,
  remaining,
  month,
  surplus,
  money,
}: {
  goal: GoalView;
  remaining: number;
  month: string;
  surplus: number | null;
  money: (c: number) => string;
}): ReactElement {
  const t = useT(financeDict);
  const id = useId();
  const [rate, setRate] = useState(() => whatIfStart(g, surplus));
  const eta = etaFromPace(remaining, rate, month);
  const amount = money(rate);
  const result =
    rate <= 0
      ? t('whatIfNever', { amount })
      : eta
        ? t('whatIfResult', {
            amount,
            month: monthLong(eta),
            when: monthsFromNowText(monthsBetween(month, eta)),
          })
        : t('whatIfTooFar', { amount });
  return (
    <details className="app-goal-whatif">
      <summary>{t('whatIf')}</summary>
      <div className="app-goal-whatif-body">
        <input
          id={id}
          className="app-range"
          type="range"
          min={0}
          max={whatIfMax(g.targetCents)}
          step={1_000}
          value={rate}
          aria-label={t('whatIfRate', { name: g.name })}
          aria-valuetext={amount}
          onChange={(e) => setRate(Number(e.currentTarget.value))}
        />
        <output htmlFor={id} className="app-goal-whatif-out" aria-live="polite">
          {result}
        </output>
      </div>
    </details>
  );
}

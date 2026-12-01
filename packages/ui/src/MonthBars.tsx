import type { ReactElement } from 'react';
import { cx } from './cx.js';
import { uiText } from './i18n.js';

export interface MonthBarsEntry {
  /** Short label under the pair ("Nov"). */
  label: string;
  /** Full name for screen readers and the button ("Nov. 2026"). */
  title: string;
  income: number;
  expense: number;
}

export interface MonthBarsProps {
  months: MonthBarsEntry[];
  /** Highlighted month (the one shown above). */
  activeIndex?: number | undefined;
  /** Makes every month a button (keyboard: Tab and Enter). */
  onSelect?: ((index: number) => void) | undefined;
  /** Formats amounts for the hidden table ("2.840 €"). */
  formatValue?: ((v: number) => string) | undefined;
  incomeLabel?: string | undefined;
  expenseLabel?: string | undefined;
  className?: string | undefined;
}

function pct(v: number, max: number): string {
  if (max <= 0 || v <= 0) return '0%';
  return `${Math.max(2, Math.round((v / max) * 1000) / 10)}%`;
}

/**
 * Pairs of bars per month, income (solid) next to expense (outlined), no axes
 * (M43, proposed in docs/QUESTIONS.md). Form tells the two apart, not only colour; the
 * legend says which is which, and a hidden table carries the numbers.
 */
export function MonthBars({
  months,
  activeIndex,
  onSelect,
  formatValue = String,
  incomeLabel = 'Einnahmen',
  expenseLabel = 'Ausgaben',
  className,
}: MonthBarsProps): ReactElement {
  const txt = uiText();
  const max = Math.max(0, ...months.map((m) => Math.max(m.income, m.expense)));
  return (
    <div className={cx('hz-mbars', className)}>
      <div className="hz-mbars-legend" aria-hidden={true}>
        <span className="hz-mbars-key">
          <i className="hz-mbars-in" />
          {incomeLabel}
        </span>
        <span className="hz-mbars-key">
          <i className="hz-mbars-out" />
          {expenseLabel}
        </span>
      </div>
      <div className="hz-mbars-plot" aria-hidden={onSelect ? undefined : true}>
        {months.map((m, i) => {
          const active = i === activeIndex;
          const bars = (
            <>
              <span className="hz-mbars-pair">
                <i className="hz-mbars-in" style={{ height: pct(m.income, max) }} />
                <i className="hz-mbars-out" style={{ height: pct(m.expense, max) }} />
              </span>
              <span className="hz-mbars-label">{m.label}</span>
            </>
          );
          return onSelect ? (
            <button
              key={m.title}
              type="button"
              className={cx('hz-mbars-col', active && 'hz-mbars-active')}
              aria-pressed={active}
              aria-label={`${m.title}: ${incomeLabel} ${formatValue(m.income)}, ${expenseLabel} ${formatValue(m.expense)}`}
              onClick={() => onSelect(i)}
            >
              {bars}
            </button>
          ) : (
            <span key={m.title} className={cx('hz-mbars-col', active && 'hz-mbars-active')}>
              {bars}
            </span>
          );
        })}
      </div>
      {onSelect ? null : (
        <table className="hz-sr">
          <thead>
            <tr>
              <th>{txt.month}</th>
              <th>{incomeLabel}</th>
              <th>{expenseLabel}</th>
            </tr>
          </thead>
          <tbody>
            {months.map((m) => (
              <tr key={m.title}>
                <td>{m.title}</td>
                <td>{formatValue(m.income)}</td>
                <td>{formatValue(m.expense)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

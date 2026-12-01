import type { ReactElement } from 'react';
import { cx } from './cx.js';
import { vizClass, type VizSlot, type VizTone } from './viz.js';

export interface SplitPart {
  label: string;
  value: number;
  slot?: VizSlot | undefined;
  tone?: VizTone | undefined;
}

export interface SplitBarProps {
  parts: SplitPart[];
  formatValue?: ((v: number) => string) | undefined;
  /** Caption of the hidden table. */
  label: string;
  className?: string | undefined;
}

/**
 * One horizontal bar split into parts of a whole, 2 px gaps, rounded ends (proposed,
 * docs/QUESTIONS.md). The caller renders the legend with the values; the bar itself is
 * hidden from screen readers and a hidden table carries the numbers.
 */
export function SplitBar({
  parts,
  formatValue = String,
  label,
  className,
}: SplitBarProps): ReactElement {
  const shown = parts.filter((p) => p.value > 0 && Number.isFinite(p.value));
  return (
    <div className={cx('hz-split', className)}>
      <div className="hz-split-bar" aria-hidden={true}>
        {shown.length ? (
          shown.map((p, i) => (
            <i
              key={`${p.label}-${i}`}
              className={cx('hz-split-part', vizClass(p))}
              style={{ flexGrow: p.value }}
              title={`${p.label}: ${formatValue(p.value)}`}
            />
          ))
        ) : (
          <i className="hz-split-part hz-viz-muted" style={{ flexGrow: 1 }} />
        )}
      </div>
      <table className="hz-sr">
        <caption>{label}</caption>
        <tbody>
          {parts.map((p, i) => (
            <tr key={`${p.label}-${i}`}>
              <td>{p.label}</td>
              <td>{formatValue(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

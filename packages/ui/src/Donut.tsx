import type { ReactElement } from 'react';
import { cx } from './cx.js';
import { vizClass, type VizSlot, type VizTone } from './viz.js';

export interface DonutSegment {
  label: string;
  value: number;
  /** Categorical colour slot (1..6, `rest`). */
  slot?: VizSlot | undefined;
  /** Meaning instead of a category (`ok`, `crit`, `muted`). */
  tone?: VizTone | undefined;
}

export interface DonutProps {
  segments: DonutSegment[];
  /** Outer diameter in px. */
  size?: number | undefined;
  /** Ring thickness in px. */
  thickness?: number | undefined;
  /** Big text in the middle ("24 %"). */
  centerValue?: string | undefined;
  /** Small text under it ("Sparquote"). */
  centerLabel?: string | undefined;
  /** Formats values for the tooltips and the hidden table. */
  formatValue?: ((v: number) => string) | undefined;
  /** Caption of the hidden table (what the ring shows). */
  label: string;
  /** Column headers of the hidden table. */
  nameHeader?: string | undefined;
  valueHeader?: string | undefined;
  className?: string | undefined;
}

const VB = 100;
const C = VB / 2;

function pt(r: number, a: number): string {
  // 0 = top, clockwise.
  const x = C + r * Math.sin(a);
  const y = C - r * Math.cos(a);
  return `${Math.round(x * 1000) / 1000} ${Math.round(y * 1000) / 1000}`;
}

/** Annular sector from angle a0 to a1 (radians). */
function sector(ro: number, ri: number, a0: number, a1: number): string {
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return (
    `M${pt(ro, a0)} A${ro} ${ro} 0 ${large} 1 ${pt(ro, a1)} ` +
    `L${pt(ri, a1)} A${ri} ${ri} 0 ${large} 0 ${pt(ri, a0)} Z`
  );
}

/** Full ring (one segment only): two circles, filled even-odd. */
function ring(ro: number, ri: number): string {
  return (
    `M${C - ro} ${C} A${ro} ${ro} 0 1 1 ${C + ro} ${C} A${ro} ${ro} 0 1 1 ${C - ro} ${C} Z ` +
    `M${C - ri} ${C} A${ri} ${ri} 0 1 0 ${C + ri} ${C} A${ri} ${ri} 0 1 0 ${C - ri} ${C} Z`
  );
}

/**
 * Ring of parts of a whole (proposed, docs/QUESTIONS.md). Plain arcs with a 2 px gap,
 * no labels on the ring: the caller shows a legend with the values next to it. Every
 * segment has a tooltip; the ring is hidden from screen readers and a hidden table
 * carries the numbers.
 */
export function Donut({
  segments,
  size = 160,
  thickness = 16,
  centerValue,
  centerLabel,
  formatValue = String,
  label,
  nameHeader = '',
  valueHeader = '',
  className,
}: DonutProps): ReactElement {
  const scale = VB / size;
  const ro = C - 0.5;
  const ri = Math.max(1, ro - thickness * scale);
  const rm = (ro + ri) / 2;
  const parts = segments.filter((s) => s.value > 0 && Number.isFinite(s.value));
  const total = parts.reduce((a, s) => a + s.value, 0);
  const gap = parts.length > 1 ? (2 * scale) / rm : 0;
  let a = 0;
  const paths: ReactElement[] = [];
  parts.forEach((s, i) => {
    const sweep = (s.value / total) * Math.PI * 2;
    const a0 = a + gap / 2;
    const a1 = a + sweep - gap / 2;
    a += sweep;
    if (parts.length > 1 && a1 - a0 <= 0.001) return;
    paths.push(
      <path
        key={`${s.label}-${i}`}
        className={cx('hz-donut-seg', vizClass(s))}
        d={parts.length === 1 ? ring(ro, ri) : sector(ro, ri, a0, a1)}
        fillRule="evenodd"
      >
        <title>{`${s.label}: ${formatValue(s.value)}`}</title>
      </path>,
    );
  });
  return (
    <div className={cx('hz-donut', className)} style={{ width: size, height: size }}>
      <svg
        className="hz-donut-svg"
        viewBox={`0 0 ${VB} ${VB}`}
        width={size}
        height={size}
        aria-hidden={true}
      >
        {total > 0 ? (
          paths
        ) : (
          <path className="hz-donut-seg hz-donut-empty" d={ring(ro, ri)} fillRule="evenodd" />
        )}
      </svg>
      {centerValue || centerLabel ? (
        <div className="hz-donut-center">
          {centerValue ? <span className="hz-donut-value">{centerValue}</span> : null}
          {centerLabel ? <span className="hz-donut-label">{centerLabel}</span> : null}
        </div>
      ) : null}
      <table className="hz-sr">
        <caption>{label}</caption>
        {nameHeader || valueHeader ? (
          <thead>
            <tr>
              <th>{nameHeader}</th>
              <th>{valueHeader}</th>
            </tr>
          </thead>
        ) : null}
        <tbody>
          {segments.map((s, i) => (
            <tr key={`${s.label}-${i}`}>
              <td>{s.label}</td>
              <td>{formatValue(s.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

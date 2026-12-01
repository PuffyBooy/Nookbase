import type { ReactElement } from 'react';
import { cx } from './cx.js';
import { vizClass, type VizSlot } from './viz.js';

export interface TrendPoint {
  /** Short label for the first and last point ("Dez"). */
  label: string;
  /** Full name for the tooltip and the hidden table ("Dez. 2025"). */
  title: string;
  value: number;
}

export interface TrendAreaProps {
  points: TrendPoint[];
  /** Height of the plot in px; the width follows the container. */
  height?: number | undefined;
  /** Colour slot of the line (default 1). */
  slot?: VizSlot | undefined;
  formatValue?: ((v: number) => string) | undefined;
  /** Caption of the hidden table. */
  label: string;
  /** Column headers of the hidden table. */
  nameHeader?: string | undefined;
  valueHeader?: string | undefined;
  className?: string | undefined;
}

const W = 1000;
const PAD = 6;

function r(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * One series as a 2 px line with a soft area down to the zero line (proposed,
 * docs/QUESTIONS.md). No axes: only a recessive zero line and the first and last label.
 * Values below zero work (the area hangs from the zero line). Each point has a hover
 * target with a tooltip; a hidden table carries the numbers.
 */
export function TrendArea({
  points,
  height = 96,
  slot = 1,
  formatValue = String,
  label,
  nameHeader = '',
  valueHeader = '',
  className,
}: TrendAreaProps): ReactElement | null {
  if (points.length === 0) return null;
  const vals = points.map((p) => (Number.isFinite(p.value) ? p.value : 0));
  const lo = Math.min(0, ...vals);
  const hi = Math.max(0, ...vals);
  const span = hi - lo || 1;
  const h = height;
  const y = (v: number): number => PAD + ((hi - v) / span) * (h - 2 * PAD);
  const n = points.length;
  // Point centres sit in the middle of equal columns, so hit targets line up.
  const xPct = (i: number): number => ((i + 0.5) / n) * 100;
  const x = (i: number): number => (xPct(i) / 100) * W;
  const y0 = r(y(0));
  const line = vals.map((v, i) => `${i ? 'L' : 'M'}${r(x(i))} ${r(y(v))}`).join(' ');
  const area = `M${r(x(0))} ${y0} ${line.replace(/^M/, 'L')} L${r(x(n - 1))} ${y0} Z`;
  const first = points[0];
  const last = points[n - 1];
  return (
    <div className={cx('hz-trend', vizClass({ slot }), className)}>
      <svg
        className="hz-trend-svg"
        width="100%"
        height={h}
        aria-hidden={true}
        style={{ height: h }}
      >
        <svg viewBox={`0 0 ${W} ${h}`} preserveAspectRatio="none" width="100%" height={h}>
          <path className="hz-trend-area" d={area} />
          <line
            className="hz-trend-zero"
            x1={0}
            x2={W}
            y1={y0}
            y2={y0}
            vectorEffect="non-scaling-stroke"
          />
          <path className="hz-trend-line" d={line} vectorEffect="non-scaling-stroke" />
        </svg>
        {points.map((p, i) => (
          <g key={p.title} className="hz-trend-hit">
            <rect x={`${(i / n) * 100}%`} y={0} width={`${100 / n}%`} height={h} />
            <circle className="hz-trend-dot" cx={`${r(xPct(i))}%`} cy={r(y(vals[i] ?? 0))} r={4} />
            <title>{`${p.title}: ${formatValue(p.value)}`}</title>
          </g>
        ))}
      </svg>
      {first && last ? (
        <div className="hz-trend-axis" aria-hidden={true}>
          <span>{first.label}</span>
          {n > 1 ? <span>{last.label}</span> : null}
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
          {points.map((p) => (
            <tr key={p.title}>
              <td>{p.title}</td>
              <td>{formatValue(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

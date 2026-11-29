import type { CSSProperties, ReactElement } from 'react';
import { cx } from './cx.js';
import { GOAL_PICTURES, type GoalPicture } from './goal-pictures.js';

export interface GoalFillProps {
  /** Share saved, 0..1 (clamped). */
  progress: number;
  /** Built-in picture; used when there is no `imageUrl`. */
  preset?: GoalPicture | undefined;
  /** Own photo (same origin): greyed out, the saved part in colour from the bottom. */
  imageUrl?: string | undefined;
  /** Name of the goal, for the accessible name ("Motorrad, 43 % gespart"). */
  label: string;
  /** Source not reachable: the last value is shown greyed out. */
  stale?: boolean | undefined;
  size?: 'default' | 'wall' | undefined;
  /** Picture only (e.g. inside a labelled picker): no caption, hidden from screen readers. */
  decorative?: boolean | undefined;
  className?: string | undefined;
}

const VIEW = '0 0 120 80';

/** Whole percent, rounded down so 99,6 % never reads "100 %" before the goal is reached. */
export function goalPercent(progress: number): number {
  const p = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  return Math.floor(p * 100 + 1e-9);
}

function Picture({ preset, tone }: { preset: GoalPicture; tone: 'empty' | 'full' }): ReactElement {
  const pic = GOAL_PICTURES[preset];
  return (
    <svg
      className={cx('hz-goal-svg', 'hz-goal-' + tone)}
      viewBox={VIEW}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden={true}
      focusable="false"
    >
      <path className="hz-goal-ground" d="M6 72.5 H114" />
      {pic.body.map((d, i) => (
        <path key={i} className="hz-goal-body" d={d} fillRule="evenodd" />
      ))}
      {pic.line ? <path className="hz-goal-line" d={pic.line} /> : null}
      {pic.detail ? <path className="hz-goal-detail" d={pic.detail} /> : null}
    </svg>
  );
}

/**
 * Picture of a savings goal that fills from the bottom (M43, proposed in docs/QUESTIONS.md).
 * Two layers: the muted picture and the same picture in `ok`, clipped from the top by
 * `--hz-goal-p`. The percentage always stands next to it as text (never colour alone).
 * The fill moves in 600 ms, static with prefers-reduced-motion.
 */
export function GoalFill({
  progress,
  preset,
  imageUrl,
  label,
  stale,
  size,
  decorative,
  className,
}: GoalFillProps): ReactElement {
  const pct = goalPercent(progress);
  const done = pct >= 100;
  const style = { '--hz-goal-p': String(pct / 100) } as CSSProperties;
  const name = `${label}, ${pct} % gespart${stale ? ', Stand nicht aktuell' : ''}`;
  // Only same-origin API paths and blob: previews, never other schemes.
  const src = imageUrl !== undefined && /^(?:\/api\/|blob:)/.test(imageUrl) ? imageUrl : undefined;
  return (
    <figure
      className={cx(
        'hz-goal',
        size === 'wall' && 'hz-goal-wall',
        done && 'hz-goal-done',
        stale && 'hz-goal-stale',
        src && 'hz-goal-photo',
        className,
      )}
      style={style}
      aria-hidden={decorative ? true : undefined}
    >
      <div
        className="hz-goal-pic"
        role={decorative ? undefined : 'img'}
        aria-label={decorative ? undefined : name}
      >
        {src ? (
          <>
            <img className="hz-goal-img hz-goal-empty" src={src} alt="" draggable={false} />
            <img className="hz-goal-img hz-goal-full" src={src} alt="" draggable={false} />
          </>
        ) : (
          <>
            <Picture preset={preset ?? 'sparschwein'} tone="empty" />
            <Picture preset={preset ?? 'sparschwein'} tone="full" />
          </>
        )}
        {done ? null : <span className="hz-goal-level" aria-hidden={true} />}
      </div>
      {decorative ? null : (
        <figcaption className="hz-goal-cap" aria-hidden={true}>
          <span className="hz-goal-pct">{pct} %</span>
          {done ? <span className="hz-goal-tag">ERREICHT</span> : null}
        </figcaption>
      )}
    </figure>
  );
}

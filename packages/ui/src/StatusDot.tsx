import type { ReactElement } from 'react';
import { cx } from './cx.js';
import { uiText } from './i18n.js';
import type { Status } from './types.js';

export interface StatusDotProps {
  status?: Status | undefined;
  label?: string | undefined;
  hideLabel?: boolean | undefined;
  pulse?: boolean | undefined;
  className?: string | undefined;
}

/** Short mono tag shown next to the dot. */
export const STATUS_TAG: Record<Status, string> = {
  ok: 'UP',
  warn: 'WARN',
  crit: 'DOWN',
  off: 'OFF',
  info: 'INFO',
  busy: 'BOOT',
};

/** German long form for tooltip and screen readers (English: i18n.ts, M42). */
export const STATUS_LONG: Record<Status, string> = {
  ok: 'Läuft',
  warn: 'Warnung',
  crit: 'Ausgefallen',
  off: 'Gestoppt',
  info: 'Info',
  busy: 'Startet',
};

/** 1:1 port of StatusDot from design/reference/bundle.js. */
export function StatusDot({
  status,
  label,
  hideLabel,
  pulse,
  className,
}: StatusDotProps): ReactElement {
  const s = status || 'ok';
  const long = uiText().status[s];
  return (
    <span className={cx('hz-status', 'hz-status-' + s, className)} title={label || long}>
      <span
        className={cx(
          'hz-dot',
          (s === 'crit' || s === 'busy') && pulse !== false && 'hz-dot-pulse',
        )}
        aria-hidden={true}
      />
      {hideLabel ? (
        <span className="hz-sr">{label || long}</span>
      ) : (
        <span className="hz-status-label">{label || STATUS_TAG[s]}</span>
      )}
    </span>
  );
}

import { CLOUD_WEEKDAY_SHORT } from '@hz/shared';
import { useId, type ReactElement } from 'react';
import { Button } from '@hz/ui';
import { Field } from '../../components/Field.js';

const DAY_LONG = [
  'Montag',
  'Dienstag',
  'Mittwoch',
  'Donnerstag',
  'Freitag',
  'Samstag',
  'Sonntag',
] as const;

export function toggleOffDay(days: readonly number[], day: number): number[] {
  return days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort((a, b) => a - b);
}

/**
 * M33 auto-off: time (HH:MM, empty = never) and weekdays (none = every day). At that time
 * the machine goes to sleep, also with players on it.
 */
export function AutoOffFields({
  offAt,
  offDays,
  error,
  disabled,
  onChange,
}: {
  offAt: string;
  offDays: readonly number[];
  error?: string | null | undefined;
  disabled?: boolean | undefined;
  onChange: (next: { offAt?: string; offDays?: number[] }) => void;
}): ReactElement {
  const daysId = useId();
  return (
    <div className="app-stack">
      <Field
        label="Ausschalten um (HH:MM)"
        mono
        inputMode="numeric"
        value={offAt}
        onChange={(e) => onChange({ offAt: e.target.value })}
        placeholder="nie"
        hint="Legt den Server schlafen, auch wenn noch jemand spielt. Leer = nie."
        error={error}
        maxLength={5}
        autoComplete="off"
        disabled={disabled}
      />
      <span className="hz-field-label" id={daysId}>
        An diesen Tagen (keiner gewählt = täglich)
      </span>
      <div className="app-days" role="group" aria-labelledby={daysId}>
        {CLOUD_WEEKDAY_SHORT.map((label, i) => {
          const day = i + 1;
          const on = offDays.includes(day);
          return (
            <Button
              key={label}
              size="sm"
              variant={on ? 'secondary' : 'ghost'}
              aria-pressed={on}
              title={DAY_LONG[i]}
              disabled={disabled}
              onClick={() => onChange({ offDays: toggleOffDay(offDays, day) })}
            >
              {label}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

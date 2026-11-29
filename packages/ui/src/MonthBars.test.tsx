import { describe, expect, it } from 'vitest';
import { MonthBars, type MonthBarsEntry } from './MonthBars.js';
import { countClass, html } from './test-utils.js';

const months: MonthBarsEntry[] = [
  { label: 'Okt', title: 'Okt. 2026', income: 2000, expense: 1000 },
  { label: 'Nov', title: 'Nov. 2026', income: 1000, expense: 0 },
];

describe('MonthBars', () => {
  it('scales to the largest value and keeps zero at zero', () => {
    const out = html(<MonthBars months={months} activeIndex={1} formatValue={(v) => `${v} €`} />);
    expect(countClass(out, 'hz-mbars-col')).toBe(2);
    expect(out).toContain('<i class="hz-mbars-in" style="height:100%"></i>');
    expect(out).toContain('<i class="hz-mbars-out" style="height:50%"></i>');
    expect(out).toContain('<i class="hz-mbars-out" style="height:0%"></i>');
    expect(out).toContain('hz-mbars-col hz-mbars-active');
    // Hidden table with the numbers, legend in words.
    expect(out).toContain('<table class="hz-sr">');
    expect(out).toContain('<td>Okt. 2026</td><td>2000 €</td><td>1000 €</td>');
    expect(out).toContain('Einnahmen');
    expect(out).toContain('Ausgaben');
  });

  it('turns months into buttons with a label when selectable', () => {
    const out = html(<MonthBars months={months} activeIndex={0} onSelect={() => undefined} />);
    expect(countClass(out, 'hz-mbars-col')).toBe(2);
    expect(out).toContain('type="button"');
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain('aria-label="Okt. 2026: Einnahmen 2000, Ausgaben 1000"');
    expect(out).not.toContain('<table');
  });

  it('draws nothing tall without data', () => {
    const out = html(
      <MonthBars months={[{ label: 'Jän', title: 'Jän. 2027', income: 0, expense: 0 }]} />,
    );
    expect(out).not.toContain('NaN');
    expect(out).not.toContain('Infinity');
  });
});

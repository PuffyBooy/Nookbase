import { describe, expect, it } from 'vitest';
import { SplitBar } from './SplitBar.js';
import { countClass, html } from './test-utils.js';
import { foldRest, vizClass, vizSlot } from './viz.js';

describe('SplitBar', () => {
  it('sizes parts by value, skips empty ones and keeps them in the table', () => {
    const out = html(
      <SplitBar
        label="Konten"
        parts={[
          { label: 'Giro', value: 300, slot: 1 },
          { label: 'Spar', value: 700, slot: 2 },
          { label: 'Leer', value: 0, slot: 3 },
        ]}
        formatValue={(v) => `${v} €`}
      />,
    );
    expect(countClass(out, 'hz-split-part')).toBe(2);
    expect(out).toContain('style="flex-grow:700"');
    expect(out).toContain('title="Giro: 300 €"');
    expect(out).toContain('<td>Leer</td><td>0 €</td>');
    expect(out).toContain('aria-hidden="true"');
  });

  it('shows a muted bar without data', () => {
    const out = html(<SplitBar label="x" parts={[]} />);
    expect(out).toContain('hz-split-part hz-viz-muted');
  });
});

describe('viz slots', () => {
  it('assigns five slots in order, then rest, never cycling', () => {
    expect([0, 1, 4, 5, 9].map(vizSlot)).toEqual([1, 2, 5, 'rest', 'rest']);
    expect(vizClass({ slot: 3 })).toBe('hz-viz-3');
    expect(vizClass({ slot: 3, tone: 'ok' })).toBe('hz-viz-ok');
  });

  it('folds everything after max - 1 into one item', () => {
    const sum = (r: number[]): number => r.reduce((a, b) => a + b, 0);
    expect(foldRest([1, 2, 3], 6, sum)).toEqual([1, 2, 3]);
    expect(foldRest([1, 2, 3, 4, 5, 6, 7, 8], 6, sum)).toEqual([1, 2, 3, 4, 5, 6 + 7 + 8]);
  });
});

import { describe, expect, it } from 'vitest';
import { TrendArea, type TrendPoint } from './TrendArea.js';
import { countClass, html } from './test-utils.js';

const pts = (vals: number[]): TrendPoint[] =>
  vals.map((value, i) => ({ label: `M${i + 1}`, title: `Monat ${i + 1}`, value }));

describe('TrendArea', () => {
  it('draws line, area, zero line, a hover target per point and a hidden table', () => {
    const out = html(
      <TrendArea label="Gespart" points={pts([100, 300, 250])} formatValue={(v) => `${v} €`} />,
    );
    expect(countClass(out, 'hz-trend-line')).toBe(1);
    expect(countClass(out, 'hz-trend-area')).toBe(1);
    expect(countClass(out, 'hz-trend-zero')).toBe(1);
    expect(countClass(out, 'hz-trend-hit')).toBe(3);
    expect(out).toContain('<title>Monat 2: 300 €</title>');
    expect(out).toContain('r="4"');
    expect(out).toContain('<span>M1</span><span>M3</span>');
    expect(out).toContain('<td>Monat 3</td><td>250 €</td>');
    expect(out).toContain('hz-viz-1');
  });

  it('puts the zero line between negative and positive values', () => {
    const out = html(<TrendArea label="x" height={100} points={pts([-100, 100])} />);
    // Domain -100..100 over 100 px with 6 px padding: zero in the middle.
    expect(out).toContain('y1="50" y2="50"');
    expect(out).not.toContain('NaN');
  });

  it('keeps zero at the bottom for positive values and renders nothing without points', () => {
    const out = html(<TrendArea label="x" height={100} points={pts([0, 50])} />);
    expect(out).toContain('y1="94" y2="94"');
    expect(html(<TrendArea label="x" points={[]} />)).toBe('');
  });
});

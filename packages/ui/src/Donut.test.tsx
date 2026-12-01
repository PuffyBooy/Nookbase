import { describe, expect, it } from 'vitest';
import { Donut } from './Donut.js';
import { countClass, html } from './test-utils.js';

describe('Donut', () => {
  it('draws one arc per part with a tooltip and a hidden table', () => {
    const out = html(
      <Donut
        label="Ausgaben nach Kategorie"
        segments={[
          { label: 'Miete', value: 980, slot: 1 },
          { label: 'Lebensmittel', value: 460, slot: 2 },
          { label: 'Sonstige', value: 120, slot: 'rest' },
        ]}
        formatValue={(v) => `${v} €`}
        centerValue="1.560 €"
        centerLabel="Ausgaben"
      />,
    );
    expect(countClass(out, 'hz-donut-seg')).toBe(3);
    expect(out).toContain('hz-donut-seg hz-viz-1');
    expect(out).toContain('hz-donut-seg hz-viz-rest');
    expect(out).toContain('<title>Lebensmittel: 460 €</title>');
    expect(out).toContain('aria-hidden="true"');
    expect(out).toContain('<table class="hz-sr"><caption>Ausgaben nach Kategorie</caption>');
    expect(out).toContain('<td>Miete</td><td>980 €</td>');
    expect(out).toContain('<span class="hz-donut-value">1.560 €</span>');
    expect(out).not.toContain('NaN');
  });

  it('draws a full ring for a single part and a muted ring without data', () => {
    const one = html(<Donut label="x" segments={[{ label: 'a', value: 5, tone: 'ok' }]} />);
    expect(countClass(one, 'hz-viz-ok')).toBe(1);
    expect(one).toContain('fill-rule="evenodd"');
    const none = html(<Donut label="x" segments={[{ label: 'a', value: 0 }]} />);
    expect(none).toContain('hz-donut-empty');
    expect(none).not.toContain('NaN');
    // Zero parts stay in the table.
    expect(none).toContain('<td>a</td><td>0</td>');
  });
});

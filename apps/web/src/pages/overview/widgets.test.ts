import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WIDGETS,
  greetingOf,
  moveWidget,
  nextSize,
  parseWidgets,
  updateWidget,
  WIDGET_IDS,
} from './widgets.js';

describe('start page widgets', () => {
  it('fall back to the default layout, which fills the four-column grid', () => {
    expect(parseWidgets(null)).toEqual(DEFAULT_WIDGETS);
    expect(parseWidgets('not json')).toEqual(DEFAULT_WIDGETS);
    const cells = DEFAULT_WIDGETS.filter((w) => !w.hidden).reduce(
      (n, w) => n + (w.size === 'l' ? 4 : w.size === 'w' ? 2 : 1),
      0,
    );
    expect(cells % 4).toBe(0);
  });

  it('keep a stored layout, drop unknown or doubled entries and add new widgets', () => {
    const raw = JSON.stringify([
      { id: 'rack', size: 'l', hidden: true },
      { id: 'rack', size: 's' },
      { id: 'evil', size: 'l' },
      { id: 'map', size: 'huge' },
    ]);
    const out = parseWidgets(raw);
    expect(out[0]).toEqual({ id: 'rack', size: 'l', hidden: true });
    expect(out[1]).toEqual({ id: 'map', size: 'l', hidden: false });
    expect(out.map((w) => w.id).sort()).toEqual([...WIDGET_IDS].sort());
  });

  it('move, resize and hide', () => {
    const moved = moveWidget(DEFAULT_WIDGETS, 'alerts', -1);
    expect(moved.slice(0, 2).map((w) => w.id)).toEqual(['alerts', 'games']);
    expect(moveWidget(DEFAULT_WIDGETS, 'games', -1)).toEqual(DEFAULT_WIDGETS);
    expect([nextSize('s'), nextSize('w'), nextSize('l')]).toEqual(['w', 'l', 's']);
    expect(
      updateWidget(DEFAULT_WIDGETS, 'alerts', { hidden: true }).find((w) => w.id === 'alerts')
        ?.hidden,
    ).toBe(true);
  });

  it('greet by the time of day', () => {
    expect([greetingOf(6), greetingOf(12), greetingOf(20), greetingOf(2)]).toEqual([
      'morning',
      'day',
      'evening',
      'evening',
    ]);
  });
});

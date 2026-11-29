import { describe, expect, it } from 'vitest';
import { GoalFill, goalPercent } from './GoalFill.js';
import { GOAL_PICTURES, goalPictureNames } from './goal-pictures.js';
import { countClass, html } from './test-utils.js';

describe('GoalFill', () => {
  it('rounds down and clamps the percentage', () => {
    expect(goalPercent(0.4275)).toBe(42);
    expect(goalPercent(0.996)).toBe(99);
    expect(goalPercent(1)).toBe(100);
    expect(goalPercent(1.7)).toBe(100);
    expect(goalPercent(-0.2)).toBe(0);
    expect(goalPercent(Number.NaN)).toBe(0);
    expect(goalPercent(0.29)).toBe(29);
  });

  it('draws the preset twice (muted and filled) and says the share as text', () => {
    const out = html(<GoalFill progress={0.4275} preset="motorrad" label="Motorrad" />);
    expect(out).toContain('class="hz-goal"');
    expect(out).toContain('style="--hz-goal-p:0.42"');
    expect(countClass(out, 'hz-goal-empty')).toBe(1);
    expect(countClass(out, 'hz-goal-full')).toBe(1);
    expect(out).toContain('role="img" aria-label="Motorrad, 42 % gespart"');
    expect(out).toContain('<span class="hz-goal-pct">42 %</span>');
    expect(out).toContain('hz-goal-level');
    expect(out).not.toContain('ERREICHT');
    // Same paths in both layers.
    const bodies = GOAL_PICTURES.motorrad.body.length;
    expect(countClass(out, 'hz-goal-body')).toBe(2 * bodies);
  });

  it('marks a reached goal with text, not only colour', () => {
    const out = html(<GoalFill progress={1} preset="ring" label="Ring" />);
    expect(out).toContain('hz-goal-done');
    expect(out).toContain('<span class="hz-goal-tag">ERREICHT</span>');
    expect(out).not.toContain('hz-goal-level');
  });

  it('uses the photo for both layers, decorative alt', () => {
    const out = html(
      <GoalFill progress={0.5} imageUrl="/api/finance/goals/g_abc/image?v=1" label="Vespa" />,
    );
    expect(out).toContain('hz-goal-photo');
    expect(countClass(out, 'hz-goal-img')).toBe(2);
    expect(out).toContain('alt=""');
    expect(out).not.toContain('<svg');
  });

  it('ignores image URLs that are not same-origin API paths or blob: previews', () => {
    for (const bad of [
      'javascript:alert(1)',
      'data:image/svg+xml,<svg/>',
      'https://evil.example/x.png',
    ]) {
      const out = html(<GoalFill progress={0.5} imageUrl={bad} preset="auto" label="X" />);
      expect(countClass(out, 'hz-goal-img')).toBe(0);
      expect(out).toContain('<svg');
    }
  });

  it('can be a plain picture inside a labelled control', () => {
    const out = html(<GoalFill progress={0.6} preset="auto" label="Auto" decorative />);
    expect(out).toContain('aria-hidden="true"');
    expect(out).not.toContain('role="img"');
    expect(out).not.toContain('hz-goal-pct');
  });

  it('greys a stale value and says so', () => {
    const out = html(<GoalFill progress={0.3} preset="haus" label="Haus" stale />);
    expect(out).toContain('hz-goal-stale');
    expect(out).toContain('aria-label="Haus, 30 % gespart, Stand nicht aktuell"');
  });

  it('has a picture for every preset, without colours or gradients', () => {
    expect(goalPictureNames).toHaveLength(12);
    for (const name of goalPictureNames) {
      const out = html(<GoalFill progress={0.5} preset={name} label={name} size="wall" />);
      expect(out).toContain('hz-goal-wall');
      expect(out).not.toMatch(/#[0-9a-f]{3,6}|gradient|rgb|NaN/i);
    }
  });
});

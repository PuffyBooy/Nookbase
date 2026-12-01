import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { otherLook, parseStoredLook } from './theme.js';

const css = (file: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../../design/${file}`, import.meta.url)), 'utf8');
const tokens = css('tokens.css');
const glass = css('glass.css');

/** Variables of one CSS rule, found by its exact selector. */
function block(source: string, selector: string): Record<string, string> {
  const start = source.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const body = source.slice(source.indexOf('{', start) + 1, source.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g))
    out[m[1] ?? ''] = (m[2] ?? '').trim();
  return out;
}

type Rgba = [number, number, number, number];

function color(v: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1] ?? '';
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1) as Rgba;
  }
  const m = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(v);
  if (!m) throw new Error(`not a colour: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

/** `top` painted over an opaque `under`. */
function over(top: Rgba, under: Rgba): Rgba {
  const a = top[3];
  return [0, 1, 2].map((i) => (top[i] ?? 0) * a + (under[i] ?? 0) * (1 - a)).concat(1) as Rgba;
}

function lum(c: Rgba): number {
  const [r, g, b] = [0, 1, 2].map((i) => {
    const x = (c[i] ?? 0) / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function contrast(a: Rgba, b: Rgba): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return ((x ?? 0) + 0.05) / ((y ?? 0) + 0.05);
}

describe('look (glass or classic)', () => {
  it('defaults to glass; only "classic" switches it off', () => {
    expect(parseStoredLook(null)).toBe('glass');
    expect(parseStoredLook('nonsense')).toBe('glass');
    expect(parseStoredLook('classic')).toBe('classic');
    expect(otherLook('glass')).toBe('classic');
    expect(otherLook('classic')).toBe('glass');
  });

  it('never styles the wall theme', () => {
    expect(glass).not.toMatch(/data-theme='wall'/);
  });

  for (const theme of ['dark', 'light'] as const) {
    it(`keeps text at 4.5:1 on glass tiles over every colour field (${theme})`, () => {
      const base = block(
        tokens,
        theme === 'dark' ? ':root, [data-theme="dark"]' : '[data-theme="light"]',
      );
      const g = block(glass, `[data-look='glass'][data-theme='${theme}']`);
      const v = { ...base, ...g };
      const page = color(v['bg-000'] ?? '');
      // Worst case: the strongest field fully behind the tile, and the plain page.
      const behind = [
        page,
        ...['glass-field-1', 'glass-field-2', 'glass-field-3'].map((f) =>
          over(color(v[f] ?? ''), page),
        ),
      ];
      for (const b of behind) {
        const tile = over(color(v['bg-100'] ?? ''), b);
        const hover = over(color(v['bg-200'] ?? ''), tile);
        for (const ink of ['ink', 'ink-muted', 'ink-faint']) {
          expect(contrast(color(v[ink] ?? ''), tile), `${ink} on tile`).toBeGreaterThanOrEqual(4.5);
          expect(contrast(color(v[ink] ?? ''), hover), `${ink} on hover`).toBeGreaterThanOrEqual(
            4.5,
          );
        }
      }
    });
  }
});

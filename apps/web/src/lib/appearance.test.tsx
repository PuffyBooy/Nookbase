import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ACCENTS, INSTANCE_THEMES, START_LAYOUTS, type AuthState } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Brand } from '../components/Brand.js';
import { layoutOrder } from '../pages/overview/layout.js';
import { instanceNameOf, logoUrl } from './appearance.js';
import { authStateKey } from './auth.js';
import { decideGuard, WIZARD_PATH } from './guard.js';

const tokens = readFileSync(
  fileURLToPath(new URL('../../../../design/tokens.css', import.meta.url)),
  'utf8',
);

/** Variables of one CSS rule, found by its exact selector. */
function block(selector: string): Record<string, string> {
  const start = tokens.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const body = tokens.slice(tokens.indexOf('{', start) + 1, tokens.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g))
    out[m[1] ?? ''] = (m[2] ?? '').trim();
  return out;
}

function lum(hex: string): number {
  const v = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(v.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return ((x ?? 0) + 0.05) / ((y ?? 0) + 0.05);
}

const THEME_SELECTOR = {
  dark: ':root, [data-theme="dark"]',
  light: '[data-theme="light"]',
  wall: '[data-theme="wall"]',
} as const;

describe('accent presets (design/tokens.css)', () => {
  it('keep the contrast rules of the brand book in every theme', () => {
    for (const theme of INSTANCE_THEMES) {
      const base = block(THEME_SELECTOR[theme]);
      for (const accent of ACCENTS) {
        const preset =
          accent === 'amber' ? base : block(`[data-accent="${accent}"][data-theme="${theme}"]`);
        const v = { ...base, ...preset };
        const label = `${accent}/${theme}`;
        // Text on the primary button.
        expect(contrast(v['on-accent'] ?? '', v.accent ?? ''), label).toBeGreaterThanOrEqual(4.5);
        // Accent text on tiles and inputs.
        for (const bg of ['bg-100', 'bg-200', 'accent-soft']) {
          expect(
            contrast(v['accent-ink'] ?? '', v[bg] ?? ''),
            `${label} ${bg}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(v['focus-ring'], label).toBeTruthy();
        // Status colours never change with the accent.
        for (const status of ['ok', 'warn', 'crit', 'info', 'off']) {
          if (accent !== 'amber') expect(preset[status], `${label} ${status}`).toBeUndefined();
        }
      }
    }
  });

  it('are generated from design/tokens.json (tokens.css up to date)', () => {
    const script = fileURLToPath(new URL('../../../../design/build-tokens.mjs', import.meta.url));
    expect(() => execFileSync(process.execPath, [script, '--check'])).not.toThrow();
    const json = JSON.parse(
      readFileSync(
        fileURLToPath(new URL('../../../../design/tokens.json', import.meta.url)),
        'utf8',
      ),
    ) as { color: { accents: { default: string; presets: { id: string }[] } } };
    expect([json.color.accents.default, ...json.color.accents.presets.map((p) => p.id)]).toEqual([
      ...ACCENTS,
    ]);
  });
});

describe('wizard guard', () => {
  const base = { setupRequired: false, authenticated: true, username: 'admin' };
  const appearance = (wizard: 'pending' | 'done' | 'skipped'): AuthState => ({
    ...base,
    appearance: {
      instanceName: null,
      accent: 'amber',
      theme: null,
      language: 'en',
      startLayout: 'standard',
      wizard,
      logoVersion: null,
    },
  });

  it('sends a new admin to the wizard until it is done or skipped', () => {
    expect(decideGuard(appearance('pending'), 'protected')).toEqual({
      kind: 'redirect',
      to: WIZARD_PATH,
    });
    expect(decideGuard(appearance('done'), 'protected')).toEqual({ kind: 'render' });
    expect(decideGuard(appearance('skipped'), 'protected')).toEqual({ kind: 'render' });
    // Reachable again from the settings.
    expect(decideGuard(appearance('done'), 'wizard')).toEqual({ kind: 'render' });
  });

  it('never shows the wizard to a guest', () => {
    expect(decideGuard({ setupRequired: false, authenticated: false }, 'wizard')).toEqual({
      kind: 'redirect',
      to: '/login',
    });
  });
});

describe('start page presets', () => {
  it('only reorder existing blocks, each at most once', () => {
    const all = new Set(layoutOrder('standard'));
    for (const l of START_LAYOUTS) {
      const order = layoutOrder(l);
      expect(new Set(order).size, l).toBe(order.length);
      for (const id of order) expect(all.has(id), `${l}: ${id}`).toBe(true);
      // Alerts and servers are always on the start page.
      expect(order).toContain('alerts');
      expect(order).toContain('servers');
    }
  });
});

describe('instance name and logo', () => {
  it('falls back to the product name', () => {
    expect(instanceNameOf(undefined).full).toBe('Nookbase');
    expect(logoUrl(null)).toBeNull();
    expect(logoUrl(7)).toBe('/api/settings/appearance/logo?v=7');
  });

  it('renders a hostile name as text, never as markup', () => {
    const client = new QueryClient();
    const evil = '<img src=x onerror=alert(1)>';
    client.setQueryData(authStateKey, {
      setupRequired: false,
      authenticated: true,
      appearance: {
        instanceName: evil,
        accent: 'amber',
        theme: null,
        language: 'en',
        startLayout: 'standard',
        wizard: 'done',
        logoVersion: 3,
      },
    } satisfies AuthState);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Brand />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    // The logo is only ever the same-origin route, never a value from the name.
    expect(html).toContain('src="/api/settings/appearance/logo?v=3"');
  });
});

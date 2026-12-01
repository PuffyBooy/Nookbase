import { MODULE_DEFAULTS } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import { authStateKey } from '../../lib/auth.js';
import { financeGoalsKey, financeOverviewKey, financeSettingsKey } from '../../lib/finance.js';
import { setDisplayTimeZone } from '../../lib/format.js';
import { isModuleOn, modulesOfPath, visibleNavItems } from '../../lib/modules.js';
import { navItems } from '../../nav.js';
import { pageMeta } from '../../shell/pageMeta.js';
import { financeSettings, goal, overview, service } from '../../test-finance.js';
import { FinancePage } from './FinancePage.js';
import { BalanceDialog } from './BalanceDialog.js';
import { GoalDialog } from './GoalDialog.js';

function html(el: ReactElement, seed: (qc: QueryClient) => void): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(authStateKey, {
    setupRequired: false,
    authenticated: true,
    modules: { ...MODULE_DEFAULTS, finance: true, apps: true },
  });
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/finance']}>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

describe('module finance', () => {
  it('is off by default and owns /finance', () => {
    expect(isModuleOn(MODULE_DEFAULTS, 'finance')).toBe(false);
    expect(modulesOfPath('/finance')).toEqual(['finance']);
    const ids = (on: boolean) =>
      visibleNavItems(navItems, { ...MODULE_DEFAULTS, finance: on }).map((i) => i.id);
    expect(ids(false)).not.toContain('finance');
    expect(ids(true)).toContain('finance');
    expect(pageMeta('/finance', { modules: MODULE_DEFAULTS }).title.rest).toBe(
      'Finanzen ist ausgeschaltet.',
    );
    expect(
      pageMeta('/finance', { modules: { ...MODULE_DEFAULTS, finance: true } }).title.rest,
    ).toBe('Finanzen');
  });
});

describe('FinancePage', () => {
  it('without Firefly: guide first, goals still usable', () => {
    const out = html(<FinancePage />, (qc) => {
      qc.setQueryData(
        financeSettingsKey,
        financeSettings({
          firefly: service({ url: null, tokenSet: false, lastOkAt: null }),
          ghostfolio: service({ url: null, tokenSet: false, lastOkAt: null }),
          suggestions: [
            { service: 'firefly', appId: 'firefly-iii', url: 'https://ff.tail.ts.net' },
          ],
        }),
      );
      qc.setQueryData(financeGoalsKey, []);
      qc.setQueryData(
        financeOverviewKey(null),
        overview({ firefly: { ok: false, error: 'not_configured' }, portfolio: null }),
      );
    });
    expect(out).toContain('Finanzen einrichten');
    expect(out).toContain('data-testid="finance-guide"');
    expect(out).toContain('tailscale serve');
    expect(out).toContain('enablebanking.com');
    expect(out).toContain('Personal Access Token');
    expect(out).toContain('value="https://ff.tail.ts.net"');
    expect(out).toContain('Vorschlag aus Apps');
    expect(out).toContain('Noch kein Sparziel');
    expect(out).not.toContain('data-testid="finance-metrics"');
  });

  it('shows numbers, goals, 12 months, categories, accounts and hints', () => {
    const out = html(<FinancePage />, (qc) => {
      qc.setQueryData(financeSettingsKey, financeSettings());
      qc.setQueryData(financeOverviewKey(null), overview());
      qc.setQueryData(financeGoalsKey, [
        goal(),
        goal({
          id: 'g_urlaub000001',
          name: 'Urlaub',
          preset: 'reise',
          source: { kind: 'manual', savedCents: 50_000 },
          hasImage: true,
          progress: 0.25,
          currentCents: 50_000,
          targetCents: 200_000,
        }),
      ]);
    });
    expect(out).toContain('Nov. 2026');
    expect(out).toMatch(
      /Kontostand<\/div><div class="hz-metric-value"><span class="hz-num">12\.345,50<\/span><span class="hz-unit">€/,
    );
    expect(out).toContain('>2.950 €<');
    expect(out).toContain('>2.240,50 €<');
    expect(out).toContain('>+709,50 €<');
    expect(out).toContain('<span class="hz-donut-value">24 %</span>');
    expect(out).toContain('Vermögen');
    // Savings ring: left over (ok) and spent (muted), numbers in a hidden table.
    expect(out).toContain('hz-donut-seg hz-viz-ok');
    expect(out).toContain('<td>Übrig</td><td>709,50 €</td>');
    // Goals as pictures with text.
    expect(out).toContain('aria-label="Motorrad, 42 % gespart"');
    expect(out).toContain('3.420 € von 8.000 €');
    expect(out).toContain('Noch 4.580 €');
    expect(out).toContain('Erreicht voraussichtlich März 2027');
    expect(out).toContain('bei 300 €/Monat (dein Plan)');
    expect(out).toContain('Was wäre wenn');
    expect(out).toContain('type="range"');
    expect(out).toContain('/api/finance/goals/g_urlaub000001/image?v=0');
    expect(out).toContain('Urlaub: Einzahlen');
    // Month bars and categories.
    expect((out.match(/class="hz-mbars-col/g) ?? []).length).toBe(12);
    expect(out).toContain('aria-label="Nov. 2026: Einnahmen');
    expect(out).toContain('Lebensmittel');
    expect(out).toContain('▲ +20 %');
    // Category ring with the month total in the middle, the rest folds into "Sonstige".
    expect(out).toContain('<span class="hz-donut-value">2.241 €</span>');
    expect(out).toContain('Sonstige');
    // 12 months of running surplus.
    expect(out).toContain('Über 12 Monate gespart:');
    expect((out.match(/class="hz-trend-hit"/g) ?? []).length).toBe(12);
    // Accounts as one split bar, largest first.
    expect((out.match(/class="hz-split-part hz-viz-/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(out.indexOf('Bank Austria Sparkonto')).toBeLessThan(out.indexOf('Erste Girokonto'));
    // Accounts: masked IBAN and stale badge.
    expect(out).toContain('••1234');
    expect(out).not.toMatch(/AT\d{2}/);
    expect(out).toContain('<span class="hz-badge hz-badge-warn">Abgleich prüfen</span>');
    // Every account can take the balance of the banking app.
    expect(out).toContain('aria-label="Bank Austria Sparkonto: Stand korrigieren"');
    expect(out).toContain('Lebensmittel ist teurer als im Vormonat');
    // Exactly one primary action outside of the setup.
    expect((out.match(/hz-btn-primary/g) ?? []).length).toBe(1);
    expect(out).toContain('Depotwert');
  });

  it('puts a broken connection first', () => {
    const out = html(<FinancePage />, (qc) => {
      qc.setQueryData(financeSettingsKey, financeSettings());
      qc.setQueryData(
        financeOverviewKey(null),
        overview({ firefly: { ok: false, error: 'unauthorized' } }),
      );
      qc.setQueryData(financeGoalsKey, []);
    });
    const problems = out.indexOf('data-testid="finance-problems"');
    expect(problems).toBeGreaterThan(-1);
    expect(problems).toBeLessThan(out.indexOf('data-testid="finance-metrics"'));
    expect(out).toContain('Firefly III: Token abgelehnt');
  });
});

describe('FinancePage with demo data', () => {
  it('shows the numbers although nothing is set up (HZ_DEMO=1)', () => {
    const out = html(<FinancePage />, (qc) => {
      qc.setQueryData(
        financeSettingsKey,
        financeSettings({
          firefly: service({ url: null, tokenSet: false, lastOkAt: null }),
          ghostfolio: service({ url: null, tokenSet: false, lastOkAt: null }),
        }),
      );
      qc.setQueryData(financeOverviewKey(null), overview());
      qc.setQueryData(financeGoalsKey, [goal()]);
    });
    expect(out).toContain('data-testid="finance-metrics"');
    expect(out).toContain('Zugänge');
  });
});

describe('GoalDialog', () => {
  it('balance dialog shows the Firefly balance and asks for the bank balance', () => {
    const acc = overview().accounts[0];
    if (!acc) throw new Error('fixture without accounts');
    const out = html(<BalanceDialog account={acc} onClose={() => undefined} />, () => undefined);
    expect(out).toContain('Stand korrigieren');
    expect(out).toContain('Bank-Import bringt Buchungen, aber keinen Kontostand');
    expect(out).toContain('Stand in der Bank-App');
    expect(out).toContain('inputMode="decimal"');
    expect(out).toContain('Übernehmen');
  });

  it('offers every picture as a radio and blocks sources that are not set up', () => {
    const out = html(
      <GoalDialog
        goal={null}
        sourcesOn={{ firefly: true, ghostfolio: false }}
        onClose={() => undefined}
      />,
      () => undefined,
    );
    expect((out.match(/type="radio"/g) ?? []).length).toBe(12);
    expect(out).toContain('data-preset="sparschwein"');
    expect(out).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(out).toMatch(
      /<option value="portfolio" disabled="">Depot \(Ghostfolio\) · Ghostfolio fehlt/,
    );
    expect(out).toContain('Ziel anlegen');
  });
});

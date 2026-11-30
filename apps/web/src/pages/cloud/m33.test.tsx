import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import { HARD_STOP_TEXT } from '../../lib/cloud.js';
import { providerPricesKey } from '../../lib/cloud-providers.js';
import { setDisplayTimeZone } from '../../lib/format.js';
import { budget, machine, overview, provider, providerPrices } from '../../test-cloud.js';
import { BudgetTile } from './BudgetTile.js';
import { MachinesTile } from './MachinesTile.js';
import { ProviderOrderTile } from './ProviderOrderTile.js';
import { ProviderTile } from './ProviderTile.js';

const NOW = new Date('2026-11-27T22:08:00.000Z');
const noop = (): void => undefined;

function html(el: ReactElement, seed: (qc: QueryClient) => void = noop): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

describe('M33 budget tile', () => {
  it('shows forecast, per provider and the limit form with the hard stop', () => {
    const out = html(
      <BudgetTile
        editable
        budget={budget({
          forecastEur: 12.4,
          byProvider: [
            { provider: 'azure', machines: 1, monthEur: 2, forecastEur: 6 },
            { provider: 'hetzner', machines: 2, monthEur: 1.1, forecastEur: 6.4 },
          ],
        })}
      />,
    );
    expect(out).toContain('Prognose');
    expect(out).toContain('12,40');
    expect(out).toContain('Hetzner Cloud');
    expect(out).toContain('1,10 € · Prognose 6,40 € · 2 Server');
    expect(out).toContain('Budget €/Monat (alle Clouds)');
    expect(out).toContain('Harte Grenze bei 100 %');
    expect(out).toContain('aria-checked="true"');
    expect(out).toContain('Budget speichern');
  });

  it('over budget with hard stop: says machines go to sleep, not deleted', () => {
    const out = html(
      <BudgetTile budget={budget({ state: 'over', percent: 104, monthEur: 20.8 })} />,
    );
    expect(out).toContain(HARD_STOP_TEXT);
    expect(out).toContain('hz-status-crit');
    expect(out).not.toContain('Budget speichern');
  });
});

describe('M33 provider account', () => {
  it('Hetzner: token never rendered back, sizes to allow, billing note', () => {
    const out = html(<ProviderTile settings={provider()} now={NOW} />, (qc) =>
      qc.setQueryData(
        providerPricesKey('hetzner', { region: 'fsn1', publicIp: true }),
        providerPrices(),
      ),
    );
    const pw = out.match(/<input[^>]*type="password"[^>]*>/g) ?? [];
    expect(pw).toHaveLength(1);
    expect(pw[0]).toContain('value=""');
    expect(pw[0]).toContain('placeholder="gespeichert"');
    expect(out).toContain('Hetzner Cloud-Zugang');
    expect(out).toContain('Hetzner Cloud verbunden');
    expect(out).toContain('Erlaubte Größen');
    expect(out).toContain('cx33 · 4 vCPU · 8 GB RAM');
    expect(out).toContain('auch im Schlaf voll');
    expect(out).toContain('Zugang entfernen');
    expect(out).not.toContain('hz-btn-primary');
  });

  it('Oracle: identity shown, key never, fingerprint as hint', () => {
    const out = html(
      <ProviderTile
        settings={provider({
          provider: 'oracle',
          region: 'eu-frankfurt-1',
          tenancyId: 'ocid1.tenancy.oc1..aaaa',
          userId: 'ocid1.user.oc1..bbbb',
          compartmentId: 'ocid1.compartment.oc1..cccc',
          fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
          billedWhileOff: false,
          status: 'error',
          error: 'Zugangsdaten ungültig',
        })}
        now={NOW}
      />,
    );
    expect(out).toContain('value="ocid1.tenancy.oc1..aaaa"');
    expect(out).toContain('Fingerabdruck aa:bb:cc');
    expect(out).toMatch(/<textarea[^>]*placeholder="gespeichert"[^>]*><\/textarea>/);
    expect(out).toContain('Oracle Cloud (OCI)-Fehler: Zugangsdaten ungültig');
    expect(out).toContain('hz-status-crit');
    expect(out).not.toContain('auch im Schlaf voll');
  });
});

describe('M33 machines', () => {
  it('protected machine: delete disabled, protection toggle, auto-off and billing note', () => {
    const out = html(
      <MachinesTile
        machines={[
          machine({
            provider: 'hetzner',
            size: 'cx33',
            vcpus: 4,
            region: 'fsn1',
            gameIds: [],
            protected: true,
            billedWhileOff: true,
            autoOff: { offAt: '23:30', offDays: [5, 6] },
          }),
        ]}
        games={[]}
        onAction={noop}
        onIdle={noop}
        onUpdate={noop}
      />,
    );
    expect(out).toContain('Hetzner Cloud · cx33 · 4 vCPU · 8 GB RAM · Falkenstein');
    expect(out).toMatch(/disabled="" title="Löschschutz ist an"/);
    expect(out).toContain('Löschen geht erst ohne Löschschutz');
    expect(out).toContain('Fr, Sa um 23:30');
    expect(out).toContain('Ausschalten braucht einen Code');
    expect(out).toContain('value="23:30"');
    expect(out).toContain('auch im Schlaf voll');
  });
});

describe('M33 order at other providers', () => {
  it('only with a connected provider', () => {
    expect(html(<ProviderOrderTile overview={overview()} />)).toBe('');
    const off = overview({ providers: [provider({ status: 'off', secretSet: false })] });
    expect(html(<ProviderOrderTile overview={off} />)).toBe('');
    const out = html(<ProviderOrderTile overview={overview({ providers: [provider()] })} />);
    expect(out).toContain('Server bei anderen Anbietern');
    expect(out).toContain('Verbunden: Hetzner Cloud');
    expect(out).toContain('Tailscale');
  });
});

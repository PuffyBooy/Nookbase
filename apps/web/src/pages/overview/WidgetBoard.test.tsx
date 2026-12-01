import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { resetLanguageForTests } from '../../i18n/lang.js';
import { alert, check, container, game, server } from '../../test-fixtures.js';
import { WidgetBoard } from './WidgetBoard.js';
import { WIDGET_IDS } from './widgets.js';

const html = (el: React.ReactElement): string =>
  renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>).replace(/<!-- -->/g, '');

afterEach(() => resetLanguageForTests('de'));

describe('start page widget board', () => {
  const servers = [
    server({ id: 's1', name: 'heimserver', network: 'home', cpu: 27 }),
    server({ id: 's2', name: 'oracle-a1', network: 'cloud', status: 'warn' }),
  ];

  it('shows games with cover, address and the new-server action, map, rack and counters', () => {
    // Map and rack are hidden by default; this device shows every widget.
    const all = WIDGET_IDS.map((id) => ({ id, size: 'w', hidden: false }));
    const g = globalThis as { window?: unknown };
    const before = g.window;
    g.window = { localStorage: { getItem: () => JSON.stringify(all) } };
    const out = html(
      <WidgetBoard
        servers={servers}
        games={[game({ name: 'survival', address: 'mc.example.org:25565' })]}
        checks={[check()]}
        containers={[container()]}
        alerts={[alert({ level: 'crit' })]}
      />,
    );
    expect(out).toContain('Gameserver');
    expect(out).toContain('survival');
    expect(out).toContain('mc.example.org:25565');
    expect(out).toContain('href="/games/new"');
    expect(out).toContain('Live-Karte');
    expect(out).toContain('Schrank');
    // Status always with shape and text, also on the map and in the rack.
    expect(out).toContain('WARN');
    expect(out).toContain('oracle-a1');
    expect(out).toContain('Layout bearbeiten');
    expect(out).toContain('1 braucht dich.');
    g.window = before;
  });

  it('starts calm: map and rack only on request', () => {
    const out = html(
      <WidgetBoard servers={servers} games={[]} checks={[]} containers={[]} alerts={[]} />,
    );
    expect(out).not.toContain('Live-Karte');
    expect(out).toContain('Meldungen');
  });

  it('leaves the games widget out when the module is off, and speaks English', () => {
    resetLanguageForTests('en');
    const out = html(
      <WidgetBoard servers={servers} games={undefined} checks={[]} containers={[]} alerts={[]} />,
    );
    expect(out).not.toContain('Game servers');
    expect(out).toContain('All quiet.');
    expect(out).toContain('Edit layout');
    expect(out).toContain('no checks yet');
  });
});

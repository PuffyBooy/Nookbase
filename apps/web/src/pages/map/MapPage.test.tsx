import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { MAP } from '../../lib/map.test.js';
import { fitView, layoutMap } from '../../lib/map.js';
import { pageMeta } from '../../shell/pageMeta.js';
import { navItems } from '../../nav.js';
import { MapCanvas, MapDetails, MapList } from './MapPage.js';

const noop = (): void => undefined;
const html = (el: ReactElement): string =>
  renderToStaticMarkup(<MemoryRouter>{el}</MemoryRouter>).replace(/<!-- -->/g, '');

describe('map page', () => {
  const layout = layoutMap(MAP.nodes);
  const view = fitView(layout, 1200, 800);

  it('draws every node with shape and text, focusable with a name', () => {
    const out = html(
      <MapCanvas map={MAP} layout={layout} view={view} selected={null} onSelect={noop} />,
    );
    expect(out.match(/role="button"/g)).toHaveLength(MAP.nodes.length);
    expect(out.match(/tabindex="0"/g)).toHaveLength(MAP.nodes.length);
    expect(out).toContain(
      '<title>oracle-a1 DOWN Offline, Cloud-Server, Ausgefallen, Offline</title>',
    );
    // Shape and tag per status, never colour only.
    expect(out).toContain('app-map-mark-crit');
    expect(out).toContain('<rect class="app-map-mark app-map-mark-crit"');
    expect(out).toContain('app-map-mark-ring');
    expect(out).toContain('>DOWN<');
    expect(out).toContain('>WARN<');
    expect(out).toContain('>OFF<');
    expect(out).toContain('>UP<');
    // Down link is dashed (class), not only coloured.
    expect(out).toContain('app-map-edge-tailscale app-map-edge-down');
    expect(out).not.toMatch(/style="/);
  });

  it('list fallback nests children under their server', () => {
    const out = html(<MapList map={MAP} selected="server:home" onSelect={noop} />);
    expect(out).toContain('aria-label="Alle Geräte und Dienste"');
    expect(out.indexOf('heimserver')).toBeLessThan(out.indexOf('nextcloud'));
    expect(out.indexOf('nextcloud')).toBeLessThan(out.indexOf('nc-db'));
    expect(out).toContain('aria-pressed="true"');
  });

  it('details show status, connections and a link', () => {
    const out = html(<MapDetails map={MAP} id="server:home" onSelect={noop} onClose={noop} />);
    expect(out).toContain('heimserver');
    expect(out).toContain('Tailscale · verbunden');
    expect(out).toContain('Zentrale');
    expect(out).toContain('minecraft');
    expect(out).toContain('href="/servers/home"');
    expect(out).toContain('Server öffnen');
    const gone = html(<MapDetails map={MAP} id="server:gone" onSelect={noop} onClose={noop} />);
    expect(gone).toBe('');
  });

  it('has a nav item and page meta', () => {
    expect(navItems.find((i) => i.id === 'map')?.href).toBe('/map');
    expect(pageMeta('/map').sub).toContain('Karte');
  });
});

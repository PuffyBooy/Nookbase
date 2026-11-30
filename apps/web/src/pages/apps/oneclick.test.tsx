import type { OneClickInstall, OneClickRecipe } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  FRITZ_DNS_STEPS,
  manualWarning,
  PHASE_STATUS,
  PHASE_TEXT,
  validPort,
} from '../../lib/oneclick.js';
import { InstallRow, OneClickDialog } from './OneClickTile.js';

function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

function install(over: Partial<OneClickInstall> = {}): OneClickInstall {
  return {
    id: 'app-00000001',
    kind: 'pihole',
    appId: 'pihole',
    appName: 'Pi-hole',
    serverId: 'srv-home0001',
    serverName: 'heimserver',
    appStatus: 'running',
    phase: 'connected',
    error: null,
    url: 'http://100.64.0.5:8089',
    homeNetwork: false,
    hasSecrets: true,
    backup: { enabled: true, hour: 3, keep: 7, lastBackupAt: null, lastError: null },
    connectedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const RECIPE: OneClickRecipe = {
  kind: 'homeassistant',
  templateId: 'home-assistant',
  name: 'Home Assistant',
  description: 'x',
  mode: 'auto',
  target: 'homeassistant',
  available: true,
  webPort: 8123,
  exceptions: false,
  targetInUse: false,
};

describe('M34 one-click tile', () => {
  it('a connected DNS filter shows the FRITZ!Box menu path and the Tailnet note', () => {
    const out = html(<InstallRow install={install()} app={null} />);
    expect(out).toContain('Verbunden');
    expect(out).toContain('Backup täglich 03:00');
    expect(out).toContain('Heimnetz → Netzwerk → Reiter „Netzwerkeinstellungen“.');
    expect(out).toContain('Lokaler DNS-Server');
    expect(out).toContain('Auch im Heimnetz');
    expect(FRITZ_DNS_STEPS.join(' ')).not.toMatch(/automatisch/);
  });

  it('Home Assistant connected offers HACS and BTicino only as optional guides', () => {
    const out = html(
      <InstallRow install={install({ kind: 'homeassistant', appName: 'HA' })} app={null} />,
    );
    expect(out).toContain('Optional: HACS');
    expect(out).toContain('Optional: BTicino Intercom');
    expect(out).not.toContain('FRITZ!Box umstellen');
  });

  it('Kuma waits for the API key; errors show their fixed text', () => {
    const out = html(
      <InstallRow
        install={install({ kind: 'uptimekuma', phase: 'guided', error: 'Anmeldung abgelehnt' })}
        app={null}
      />,
    );
    expect(out).toContain('API-Schlüssel');
    expect(out).toContain('Dein Schritt fehlt noch: Anmeldung abgelehnt');
  });

  it('the wizard starts with the server step (3 steps for Home Assistant)', () => {
    const out = html(<OneClickDialog recipe={RECIPE} servers={[]} onClose={() => undefined} />);
    expect(out).toContain('Home Assistant mit einem Klick');
    expect(out).toContain('Schritt 1 von 3');
    expect(out).toContain('Kein Server verbunden');
  });

  it('an app that was already set up warns: remove it with its data and install again', () => {
    const out = html(
      <InstallRow install={install({ kind: 'homeassistant', phase: 'manual' })} app={null} />,
    );
    expect(out).toContain('Pi-hole war schon eingerichtet');
    expect(out).toContain(
      'Wenn du das nicht selbst warst: App mit Daten entfernen und neu installieren.',
    );
    expect(manualWarning()).toContain('App mit Daten entfernen');
    expect(out).toContain('Erneut verbinden');
  });

  it('the web port must be a number from 1024 to 65535', () => {
    expect(validPort('8123')).toBe(true);
    expect(validPort('1024')).toBe(true);
    expect(validPort('65535')).toBe(true);
    expect(validPort('1023')).toBe(false);
    expect(validPort('65536')).toBe(false);
    expect(validPort('99999')).toBe(false);
    expect(validPort('80a')).toBe(false);
  });

  it('every phase has a status shape and a text', () => {
    for (const p of Object.keys(PHASE_TEXT) as (keyof typeof PHASE_TEXT)[]) {
      expect(PHASE_TEXT[p].length).toBeGreaterThan(3);
      expect(PHASE_STATUS[p]).toBeDefined();
    }
  });
});

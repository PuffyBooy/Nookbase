import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TailscaleSettings } from '@hz/shared';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import { setDisplayTimeZone } from '../../lib/format.js';
import { TailscaleBody, tagOwnersSnippet } from './TailscaleTile.js';

function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

const base: TailscaleSettings = {
  clientId: null,
  secretSet: false,
  tag: 'tag:homelab-server',
  status: 'off',
  error: null,
  lastOkAt: null,
};

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

describe('Einstellungen → Tailscale (M11b)', () => {
  it('off: says the command shows a login link, no remove/check buttons', () => {
    const h = html(<TailscaleBody state={base} />);
    expect(h).toContain('Aus: der Befehl zeigt am neuen Server einen Login-Link');
    expect(h).toContain('hz-status-off');
    expect(h).toContain('kein Secret');
    expect(h).not.toContain('Entfernen');
    expect(h).not.toContain('Prüfen');
    expect(h).toContain('Speichern');
  });

  it('ok: status with text, secret only as "gespeichert", never as a value', () => {
    const h = html(
      <TailscaleBody
        state={{
          ...base,
          clientId: 'kAbC123CNTRL',
          secretSet: true,
          status: 'ok',
          lastOkAt: new Date().toISOString(),
        }}
      />,
    );
    expect(h).toContain('Neue Server melden sich selbst an');
    expect(h).toContain('bereit');
    expect(h).toContain('value="kAbC123CNTRL"');
    // The secret input is empty: the stored secret never reaches the browser.
    expect(h).toMatch(/type="password"[^>]*value=""/);
    expect(h).not.toMatch(/tskey-client-[A-Za-z0-9]/);
    expect(h).toContain('Entfernen');
    expect(h).toContain('Prüfen');
  });

  it('error: shows the fixed German error text', () => {
    const h = html(
      <TailscaleBody
        state={{
          ...base,
          clientId: 'kAbC123CNTRL',
          secretSet: true,
          status: 'error',
          error: 'Keine Berechtigung für Auth-Keys oder diesen Tag',
        }}
      />,
    );
    expect(h).toContain('Keine Berechtigung für Auth-Keys oder diesen Tag');
    expect(h).toContain('Fehler');
  });

  it('ACL snippet for tagOwners', () => {
    expect(tagOwnersSnippet('tag:homelab-server')).toBe(
      '"tagOwners": {\n  "tag:homelab-server": ["autogroup:admin"]\n}',
    );
    const h = html(<TailscaleBody state={base} />);
    expect(h).toContain('tag:homelab-server');
    expect(h).toContain('auf die Zentrale auf Port 443');
  });
});

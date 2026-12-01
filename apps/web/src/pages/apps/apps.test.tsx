import type { AppTemplateDetail, AppTemplateSummary, InstalledApp } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { emptyTemplateDraft } from '../../lib/apps.js';
import { appBackupsKey, appVersionsKey } from '../../lib/appstore.js';
import { AppCareBody } from './AppCareDialog.js';
import { server } from '../../test-fixtures.js';
import { CatalogTile } from './CatalogTile.js';
import { InstallForm } from './InstallDialog.js';
import { AppRow, ParamsForm, RemoveForm } from './InstalledAppsTile.js';
import { TemplateForm } from './TemplatesTile.js';

const noop = (): void => undefined;

function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

function app(over: Partial<InstalledApp> = {}): InstalledApp {
  return {
    https: [],
    importConfigs: null,
    id: 'app-00000001',
    appId: 'vaultwarden',
    name: 'Vaultwarden',
    serverId: 'srv-home0001',
    serverName: 'heimserver',
    templateId: 'vaultwarden',
    source: 'builtin',
    templateName: 'Vaultwarden',
    version: '1.32.5',
    bind: 'tailnet',
    ports: [{ port: 8081, protocol: 'tcp', label: 'Web' }],
    url: 'http://heimserver.tail1234.ts.net:8081',
    status: 'running',
    params: {},
    hasSecrets: true,
    containers: [{ name: 'vaultwarden', state: 'running', health: 'healthy' }],
    createdAt: 1,
    updatedAt: 1,
    lastError: null,
    ...over,
  };
}

const STORE: Pick<
  AppTemplateSummary,
  'keywords' | 'related' | 'exceptions' | 'added' | 'rank' | 'catalog' | 'blocked'
> = {
  keywords: [],
  related: [],
  exceptions: [],
  added: null,
  rank: 0,
  catalog: null,
  blocked: null,
};

const tpl: AppTemplateDetail = {
  source: 'builtin',
  compose: 'services: {}',
  meta: {
    id: 'vaultwarden',
    name: 'Vaultwarden',
    description: 'Passwort-Manager, kompatibel mit Bitwarden',
    category: 'sicherheit',
    version: '1.32.5',
    arch: ['amd64'],
    minRamMb: 64,
    hints: ['Braucht HTTPS: hinter einem Reverse Proxy oder über tailscale serve.'],
    keywords: [],
    steps: [],
    related: [],
    exceptions: [],
    params: [
      {
        type: 'port',
        key: 'WEB_PORT',
        label: 'Web-Port',
        default: 8081,
        protocol: 'tcp',
        web: true,
      },
      { type: 'password', key: 'ADMIN_TOKEN', label: 'Admin-Token', generate: true, minLength: 12 },
      { type: 'bool', key: 'SIGNUPS', label: 'Registrierung offen', default: false },
    ],
  },
};

describe('catalog', () => {
  it('groups by category and opens the install dialog per card', () => {
    const out = html(
      <CatalogTile
        templates={[
          {
            id: 'jellyfin',
            source: 'builtin',
            name: 'Jellyfin',
            description: 'Filme und Serien',
            category: 'medien',
            version: '10.10.3',
            arch: ['amd64', 'arm64'],
            minRamMb: 512,
            installed: 1,
            ...STORE,
          },
          {
            id: 'mein-tool',
            source: 'custom',
            name: 'Mein Tool',
            description: 'Eigene Vorlage',
            category: 'werkzeuge',
            version: '1.0',
            arch: ['amd64'],
            minRamMb: 64,
            installed: 0,
            ...STORE,
          },
        ]}
        onPick={noop}
      />,
    );
    expect(out).toContain('type="search"');
    expect(out).toContain('<h3 class="hz-label app-catalog-head">Medien</h3>');
    expect(out).toContain('<h3 class="hz-label app-catalog-head">Werkzeuge</h3>');
    expect(out).toContain('10.10.3 · amd64, arm64 · ab 512 MB RAM');
    expect(out).toContain('1× installiert');
    expect(out).toContain('eigene');
    expect(out.indexOf('Medien')).toBeLessThan(out.indexOf('Werkzeuge'));
  });
});

describe('install dialog', () => {
  const servers = [
    server({ id: 'srv-home0001', name: 'heimserver', arch: 'x64', ramPct: 40 }),
    server({ id: 'srv-pi000001', name: 'pi', arch: 'aarch64', ramPct: 10 }),
  ];

  it('step 1 explains the app and what the Zentrale does itself', () => {
    const out = html(
      <InstallForm templateId="vaultwarden" tpl={tpl} servers={servers} apps={[]} onClose={noop} />,
    );
    expect(out).toContain('Schritt 1 von 3 · Worum es geht');
    expect(out).toContain('Passwort-Manager, kompatibel mit Bitwarden');
    expect(out).toContain('Das erledigt die Zentrale für dich');
    expect(out).toContain('erzeugt sichere Passwörter');
    expect(out).toContain('Gut zu wissen');
    expect(out).toContain('Braucht HTTPS');
    expect(out).toContain('>Weiter<');
    expect(out).not.toContain('compose.yml');
  });

  it('step 2: best fitting server picked, the rest filled in under Erweitert', () => {
    const out = html(
      <InstallForm
        templateId="vaultwarden"
        tpl={tpl}
        servers={servers}
        apps={[app()]}
        onClose={noop}
        initialStep="setup"
      />,
    );
    expect(out).toContain('Schritt 2 von 3 · Einrichten');
    expect(out).toContain('Du kannst direkt weiter.');
    // pi has less RAM in use but the wrong architecture.
    expect(out).toContain('<option value="srv-home0001" selected="">heimserver · amd64</option>');
    expect(out).toContain(
      '<option value="srv-pi000001" disabled="">pi · läuft nicht auf arm64</option>',
    );
    expect(out).toContain('Erweitert: Name, Ordner, Erreichbarkeit, Ports und Passwörter');
    expect(out).toContain('value="vaultwarden-2"');
    expect(out).toContain('/opt/homelab/apps/vaultwarden-2/');
    expect(out).toContain('<option value="tailnet" selected="">Nur Tailnet (Standard)</option>');
    expect(out).toMatch(/<input type="password"[^>]*autoComplete="new-password"/);
    expect(out).toContain('Leer lassen: die Zentrale erzeugt eins.');
    expect(out).toContain('aria-label="Registrierung offen"');
    expect(out).toContain('value="8081"');
    expect(out).toContain('hz-btn-primary');
    expect(out).not.toContain('Ports offen für alle Netze.');
  });

  it('step 2 fills the app address itself and asks only what it cannot know', () => {
    const t: AppTemplateDetail = {
      ...tpl,
      meta: {
        ...tpl.meta,
        id: 'planka',
        params: [
          ...tpl.meta.params,
          {
            type: 'string',
            key: 'BASE_URL',
            label: 'Adresse mit http(s)://',
            required: true,
            pattern: '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?$',
          },
          {
            type: 'string',
            key: 'ADMIN_EMAIL',
            label: 'E-Mail des Admins',
            required: true,
          },
        ],
      },
    };
    const out = html(
      <InstallForm
        templateId="planka"
        tpl={t}
        servers={[server({ id: 'srv-home0001', arch: 'x64', tailscaleIp: '100.64.0.20' })]}
        apps={[]}
        onClose={noop}
        initialStep="setup"
      />,
    );
    expect(out).toContain('Nur eine Angabe fehlt noch.');
    expect(out).toContain('value="http://100.64.0.20:8081"');
    // The e-mail comes before "Erweitert", the address after it.
    expect(out.indexOf('E-Mail des Admins')).toBeLessThan(out.indexOf('Erweitert:'));
    expect(out.indexOf('http://100.64.0.20:8081')).toBeGreaterThan(out.indexOf('Erweitert:'));
  });

  it('step 3 waits for the check before it installs', () => {
    const out = html(
      <InstallForm
        templateId="vaultwarden"
        tpl={tpl}
        servers={servers}
        apps={[]}
        onClose={noop}
        initialStep="check"
      />,
    );
    expect(out).toContain('Schritt 3 von 3 · Prüfen und installieren');
    expect(out.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toContain('disabled=""');
  });
});

describe('installed apps', () => {
  it('row: import settings upload only for apps that read them', () => {
    expect(html(<AppRow app={app()} />)).not.toContain('app-import-configs');
    const out = html(
      <AppRow
        app={app({
          name: 'Firefly III',
          importConfigs: { files: [{ name: 'bank-austria.json', at: Date.UTC(2026, 11, 1, 19) }] },
        })}
      />,
    );
    expect(out).toContain('data-testid="app-import-configs"');
    expect(out).toContain('Automatischer Bank-Import');
    expect(out).toContain('bank-austria.json · hochgeladen');
    expect(out).toContain(
      'aria-label="Firefly III: Import-Einstellung (JSON) hochladen (mit Code)"',
    );
    expect(out).toContain('accept=".json,application/json"');
    const empty = html(<AppRow app={app({ importConfigs: { files: [] } })} />);
    expect(empty).toContain('Noch keine Import-Einstellung hochgeladen.');
  });

  it('row: status with shape and text, ports, Öffnen, actions, passwords with code', () => {
    const out = html(<AppRow app={app()} />);
    expect(out).toContain('heimserver · Vaultwarden 1.32.5 · Tailnet · 8081/tcp Web');
    expect(out).toContain('hz-status hz-status-ok');
    expect(out).toContain('>läuft<');
    expect(out).toContain('href="http://heimserver.tail1234.ts.net:8081"');
    expect(out).toContain('rel="noopener noreferrer"');
    expect(out).toContain('aria-label="Vaultwarden stoppen"');
    expect(out).toContain('aria-label="Vaultwarden neu starten"');
    expect(out).toContain('aria-label="Vaultwarden aktualisieren"');
    expect(out).toContain('aria-label="Passwörter von Vaultwarden anzeigen (mit Code)"');
    expect(out).toContain('aria-label="Vaultwarden entfernen"');
    expect(out).toContain('aria-label="Werte ändern: Vaultwarden (mit Code)"');
    const stopped = html(<AppRow app={app({ status: 'stopped', url: null, hasSecrets: false })} />);
    expect(stopped).toContain('hz-status-off');
    expect(stopped).toContain('aria-label="Vaultwarden starten"');
    expect(stopped).not.toContain('Öffnen');
    expect(stopped).not.toContain('Passwörter');
    const broken = html(<AppRow app={app({ status: 'error', lastError: 'compose up: exit 1' })} />);
    expect(broken).toContain('hz-status-crit');
    expect(broken).toContain('Vaultwarden: compose up: exit 1');
  });

  it('remove: name typed again, data only when ticked, with a code', () => {
    const out = html(<RemoveForm app={app()} onClose={noop} />);
    expect(out).toContain('Ordnernamen <code>vaultwarden</code> eintippen');
    expect(out).toContain('aria-label="Daten löschen"');
    expect(out).toContain('aria-checked="false" aria-label="Daten löschen"');
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*class="hz-btn hz-btn-danger/);
    expect(out).toContain('Mit Code entfernen');
    expect(out).toContain('bleibt /opt/homelab/apps/vaultwarden/ liegen');
  });
});

describe('template editor', () => {
  it('metadata fields plus compose.yml in a text area', () => {
    const out = html(<TemplateForm initial={emptyTemplateDraft()} onClose={noop} />);
    expect(out).toContain('>Kennung</label>');
    expect(out).toContain('>Kategorie</label>');
    expect(out).toContain('aria-label="amd64"');
    expect(out).toContain('>Parameter (JSON)</label>');
    expect(out).toContain('>compose.yml</label>');
    expect(out).toMatch(/<textarea[^>]*class="hz-input app-textarea-raw hz-input-mono"/);
    expect(out).toContain('${BIND}:${WEB_PORT}:80');
  });
});

describe('change values of an installed app', () => {
  it('non-port values, passwords empty with "unverändert", pasted keys as a text area', () => {
    const out = html(
      <ParamsForm
        app={app({ params: { WEB_PORT: 8081, SIGNUPS: true } })}
        params={[
          ...tpl.meta.params,
          {
            type: 'password',
            key: 'FIREFLY_TOKEN',
            label: 'Firefly-Token',
            generate: false,
            minLength: 16,
            maxLength: 4096,
            optional: true,
          },
          {
            type: 'password',
            key: 'EB_KEY',
            label: 'Enable-Banking-Schlüssel',
            generate: false,
            minLength: 8,
            maxLength: 8192,
            multiline: true,
            optional: true,
          },
        ]}
        onClose={noop}
      />,
    );
    expect(out).not.toContain('Web-Port');
    // Generated passwords cannot change after the install.
    expect(out).not.toContain('Admin-Token');
    expect(out).toMatch(/<input type="password"[^>]*placeholder="unverändert"/);
    expect(out).toContain('Leer lassen: bleibt unverändert.');
    expect(out).toContain('aria-checked="true" aria-label="Registrierung offen"');
    expect(out).toMatch(/<textarea[^>]*placeholder="unverändert"[^>]*maxLength="8192"/);
    expect(out).toContain('Mit Code speichern');
    expect(out).toContain('Ports bleiben, wie sie sind.');
  });

  it('install dialog: a multiline secret is a text area, never generated', () => {
    const out = html(
      <InstallForm
        templateId="firefly-iii"
        tpl={{
          ...tpl,
          meta: {
            ...tpl.meta,
            id: 'firefly-iii',
            category: 'finanzen',
            params: [
              {
                type: 'password',
                key: 'EB_KEY',
                label: 'Enable-Banking-Schlüssel',
                generate: true,
                minLength: 8,
                maxLength: 8192,
                multiline: true,
                optional: true,
              },
              {
                type: 'password',
                key: 'APP_KEY',
                label: 'App-Key',
                generate: true,
                minLength: 12,
                length: 32,
              },
            ],
          },
        }}
        servers={[server({ id: 'srv-home0001', name: 'heimserver', arch: 'x64' })]}
        apps={[]}
        onClose={noop}
        initialStep="setup"
      />,
    );
    expect(out).toMatch(/<textarea[^>]*placeholder="-----BEGIN PRIVATE KEY-----"/);
    expect(out).toContain('optional · kann später eingetragen werden');
    expect(out).toMatch(/<input type="password"[^>]*maxLength="32"/);
    expect(out).toContain('Genau 32 Zeichen.');
  });
});

describe('M29 store', () => {
  it('install dialog: exceptions need an explicit accept, the install button waits for it', () => {
    const wg: AppTemplateDetail = {
      ...tpl,
      meta: {
        ...tpl.meta,
        id: 'wg-easy',
        name: 'WireGuard Easy',
        steps: ['Erstes Gerät anlegen'],
        related: ['nginx-proxy-manager'],
        exceptions: [{ kind: 'cap_add', value: 'NET_ADMIN', reason: 'WireGuard braucht das.' }],
      },
    };
    const out = html(
      <InstallForm
        templateId="wg-easy"
        tpl={wg}
        servers={[server({})]}
        apps={[]}
        onClose={noop}
        initialStep="check"
      />,
    );
    expect(out).toContain('Diese Vorlage braucht Ausnahmen');
    expect(out).toContain('Zusatzrecht NET_ADMIN: WireGuard braucht das.');
    expect(out).toContain('Ausnahmen gelesen und erlaubt');
    expect(out.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toContain('disabled=""');
  });

  it('install dialog: a blocked import cannot be installed', () => {
    const out = html(
      <InstallForm
        templateId="casaos-evil"
        tpl={{
          ...tpl,
          source: 'catalog',
          problems: ['Braucht den Docker-Socket'],
          origin: {
            catalog: 'casaos',
            name: 'CasaOS-AppStore',
            license: 'Apache-2.0',
            commit: 'a'.repeat(40),
            path: 'Apps/Evil',
          },
        }}
        servers={[server({})]}
        apps={[]}
        onClose={noop}
      />,
    );
    expect(out).toContain('Importiert aus CasaOS-AppStore (Apache-2.0)');
    expect(out).toContain('Braucht den Docker-Socket');
    // Step 1 cannot go on.
    expect(out.match(/<button[^>]*><span>Weiter</)?.[0]).toContain('disabled=""');
  });

  it('catalog cards show logo, Ausnahme, importiert and gesperrt', () => {
    const base = {
      ...STORE,
      description: 'd',
      category: 'netzwerk' as const,
      version: '1.0',
      arch: ['amd64' as const],
      minRamMb: 64,
      installed: 0,
    };
    const out = html(
      <CatalogTile
        templates={[
          {
            ...base,
            id: 'wg-easy',
            source: 'builtin',
            name: 'WireGuard Easy',
            exceptions: [{ kind: 'cap_add', value: 'NET_ADMIN', reason: 'r' }],
          },
          { ...base, id: 'casaos-evil', source: 'catalog', name: 'Evil', blocked: 'Docker-Socket' },
        ]}
        onPick={noop}
      />,
    );
    expect(out).toContain('src="/api/media/app/wg-easy/icon"');
    expect(out).toContain('Ausnahme');
    expect(out).toContain('importiert');
    expect(out).toContain('gesperrt');
    expect(out).toContain('Ohne Ausnahmen');
  });

  it('values of an app with exceptions: save waits for the accept', () => {
    const out = html(
      <ParamsForm
        app={app({ appId: 'vpn', name: 'VPN', templateId: 'wg-easy' })}
        params={[{ type: 'bool', key: 'INSECURE', label: 'Ohne HTTPS', default: true }]}
        exceptions={[{ kind: 'cap_add', value: 'NET_ADMIN', reason: 'WireGuard braucht das.' }]}
        onClose={noop}
      />,
    );
    expect(out).toContain('Diese Vorlage braucht Ausnahmen');
    expect(out).toContain('Zum Speichern fragt die Zentrale nach deinem Code.');
    expect(out).toContain('Ausnahmen gelesen und erlaubt');
    expect(out.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toContain('disabled=""');
  });

  it('versions and backups: rollback warns about exceptions, links are not restorable', () => {
    const qc = new QueryClient();
    const a = app({ appId: 'vpn', name: 'VPN', templateId: 'wg-easy' });
    const nm = { kind: 'cap_add' as const, value: 'NET_ADMIN', reason: 'WireGuard braucht das.' };
    qc.setQueryData(appVersionsKey(a.id), {
      current: '15.1',
      available: '15.1',
      history: [{ index: 0, version: '15.0', replacedAt: 1, exceptions: [nm] }],
      exceptions: [nm],
    });
    qc.setQueryData(appBackupsKey(a.id), {
      backups: [
        { fileName: 'vpn-20261130-030000.tar.zst', sizeBytes: 10, createdAt: 2, restorable: false },
        { fileName: 'vpn-20261129-030000.tar.zst', sizeBytes: 10, createdAt: 1, restorable: true },
      ],
      schedule: { enabled: false, hour: 3, keep: 7 },
      running: false,
      lastBackupAt: 2,
      lastError: null,
    });
    const out = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AppCareBody app={a} onClose={noop} />
      </QueryClientProvider>,
    ).replace(/<!-- -->/g, '');
    expect(out).toContain('Zusatzrecht NET_ADMIN: WireGuard braucht das.');
    expect(out).toContain('Zum Zurücksetzen fragt die Zentrale nach deinem Code.');
    expect(out).toContain('nicht wiederherstellbar');
    expect(out).not.toContain('vpn-20261130-030000.tar.zst wiederherstellen');
    expect(out).toContain('vpn-20261129-030000.tar.zst wiederherstellen');
  });
});

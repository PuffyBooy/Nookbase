import { useState, type ReactElement } from 'react';
import { Button, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { useApps, useAppTemplates } from '../../lib/apps.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { CatalogTile } from './CatalogTile.js';
import { InstallDialog } from './InstallDialog.js';
import { InstalledAppsTile } from './InstalledAppsTile.js';
import { OneClickTile } from './OneClickTile.js';
import { BundlesTile, ImportTile } from './StoreExtrasTiles.js';
import { TemplatesTile } from './TemplatesTile.js';

/**
 * /apps "Apps" (M21, module apps; reordered 2026-11-30): how it works (until the first
 * app), my apps (problems on top), apps that connect themselves, the store, packages.
 * Own templates and foreign catalogs sit behind "Für Fortgeschrittene".
 */
export function AppsPage(): ReactElement {
  const apps = useApps();
  const templates = useAppTemplates();
  const servers = useServers();
  const [installing, setInstalling] = useState<string | null>(null);
  const [expert, setExpert] = useState(false);
  const error = apps.error ?? templates.error;
  const hasApps = (apps.data?.length ?? 0) > 0;
  return (
    <div className="hz-grid app-grid">
      {error && !(apps.data && templates.data) ? <FormError title={errorText(error)} /> : null}
      {apps.data && !hasApps ? <HowItWorksTile /> : null}
      {apps.data && hasApps ? <InstalledAppsTile apps={apps.data} /> : null}
      {/* M34: install the apps behind the integrations and connect them. */}
      <OneClickTile servers={servers.data ?? []} apps={apps.data ?? []} />
      {templates.data ? (
        <CatalogTile
          templates={templates.data}
          servers={servers.data ?? []}
          onPick={setInstalling}
        />
      ) : null}
      <BundlesTile servers={servers.data ?? []} />
      <div className="app-expert-row">
        <Button
          size="sm"
          aria-expanded={expert}
          aria-controls={expert ? 'apps-expert' : undefined}
          onClick={() => setExpert((v) => !v)}
        >
          {expert ? 'Fortgeschrittenes ausblenden' : 'Für Fortgeschrittene'}
        </Button>
        <span className="app-text">
          Eigene Vorlagen (Docker Compose) und fremde Kataloge. Für den Alltag nicht nötig.
        </span>
      </div>
      {expert ? (
        <div id="apps-expert" className="app-expert">
          {templates.data ? <TemplatesTile templates={templates.data} /> : null}
          <ImportTile />
        </div>
      ) : null}
      {installing ? (
        <InstallDialog
          templateId={installing}
          servers={servers.data ?? []}
          apps={apps.data ?? []}
          onClose={() => setInstalling(null)}
        />
      ) : null}
    </div>
  );
}

/** First visit: what the store is and what happens when you pick an app. */
export function HowItWorksTile(): ReactElement {
  return (
    <Tile title="So funktioniert der App-Store" icon="check" span={4}>
      <ol className="app-howto">
        <li>
          <span className="hz-label">1 · Aussuchen</span>
          <span>
            Unten eine App wählen, zum Beispiel Jellyfin für Filme oder Vaultwarden für Passwörter.
            Die Suche versteht auch „Fotos“ oder „Passwort“.
          </span>
        </li>
        <li>
          <span className="hz-label">2 · Die Zentrale richtet ein</span>
          <span>
            Sie wählt den Server, freie Ports und sichere Passwörter, legt alles an und startet die
            App. Du bestätigst nur.
          </span>
        </li>
        <li>
          <span className="hz-label">3 · Öffnen</span>
          <span>
            Die App erscheint hier unter „Meine Apps“ mit „Öffnen“ und einer kurzen Anleitung für
            den ersten Start. Sie ist nur in deinem Tailnet erreichbar.
          </span>
        </li>
      </ol>
    </Tile>
  );
}

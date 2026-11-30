import type { AppBundleSummary, AppCatalogState, InstalledApp, ServerSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Badge, Button, Tile, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { appErrorText, appTemplatesKey, appsKey } from '../../lib/apps.js';
import {
  appBundlesKey,
  appCatalogsKey,
  applyCatalog,
  discardCatalog,
  fetchBundles,
  fetchCatalogs,
  installBundle,
  refreshCatalog,
  setCatalogEnabled,
} from '../../lib/appstore.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';

const text = (err: unknown): string => appErrorText(err, errorText);

/** M29 "Pakete": several apps that fit together, installed with their defaults. */
export function BundlesTile({
  servers,
}: {
  servers: readonly ServerSummary[];
}): ReactElement | null {
  const q = useQuery({
    queryKey: appBundlesKey,
    queryFn: ({ signal }) => fetchBundles(signal),
    staleTime: 60_000,
  });
  const online = servers.filter((s) => s.connected);
  const [serverId, setServerId] = useState('');
  const chosen = serverId || online[0]?.id || '';
  if (!q.data || q.data.length === 0) return null;
  return (
    <Tile title="Pakete" icon="container" count={String(q.data.length)} span={4}>
      <div className="hz-form">
        <SelectField
          label="Installieren auf"
          value={chosen}
          options={
            online.length
              ? online.map((s) => ({ value: s.id, label: s.name }))
              : [{ value: '', label: 'Kein Server verbunden', disabled: true }]
          }
          onChange={(e) => setServerId(e.target.value)}
        />
        <div className="hz-tpl-grid">
          {q.data.map((b) => (
            <BundleCard key={b.id} bundle={b} serverId={chosen} />
          ))}
        </div>
      </div>
    </Tile>
  );
}

export function BundleCard({
  bundle: b,
  serverId,
}: {
  bundle: AppBundleSummary;
  serverId: string;
}): ReactElement {
  const qc = useQueryClient();
  const [accept, setAccept] = useState(false);
  const run = useMutation({
    mutationFn: () => installBundle(b.id, { serverId, bind: 'tailnet', acceptExceptions: accept }),
    onSuccess: (apps) => {
      qc.setQueryData<InstalledApp[]>(appsKey, (old) => [...(old ?? []), ...apps]);
      void qc.invalidateQueries({ queryKey: appsKey });
    },
  });
  const err = shownError(run.error, text);
  return (
    <div className="hz-tpl">
      <span className="hz-tpl-name">{b.name}</span>
      <span className="app-tpl-desc">{b.description}</span>
      <span className="hz-tpl-meta">
        {b.apps.map((a) => a.name).join(', ')} · ab {formatBytes(b.minRamMb * 1024 * 1024)} RAM
      </span>
      {b.exceptions ? (
        <Toggle
          label="Ausnahmen einer App erlauben (mit Code)"
          checked={accept}
          onChange={setAccept}
        />
      ) : null}
      {run.isSuccess ? (
        <Alert tone="ok" title={`${b.apps.length} Apps werden installiert.`} />
      ) : null}
      {err ? <FormError title={err} /> : null}
      <Button
        size="sm"
        disabled={!serverId || run.isPending || (b.exceptions && !accept)}
        onClick={() => run.mutate()}
      >
        {run.isPending ? 'Prüft …' : 'Alle installieren'}
      </Button>
    </div>
  );
}

/** M29 optional foreign catalogs (off by default): switch, refresh, preview, apply. */
export function ImportTile(): ReactElement | null {
  const q = useQuery({
    queryKey: appCatalogsKey,
    queryFn: ({ signal }) => fetchCatalogs(signal),
    refetchInterval: (x) => (x.state.data?.some((c) => c.refreshing) ? 3_000 : false),
  });
  if (!q.data) return null;
  return (
    <Tile
      title="Fremde Kataloge"
      icon="cloud"
      span={4}
      footer={
        <span className="app-foot-text">
          Eingelesen mit denselben Prüfungen wie eigene Vorlagen · nie Docker-Socket, privileged
          oder Ausnahmen
        </span>
      }
    >
      <div className="hz-form">
        {q.data.map((c) => (
          <CatalogSourceRow key={c.id} c={c} />
        ))}
      </div>
    </Tile>
  );
}

export function CatalogSourceRow({ c }: { c: AppCatalogState }): ReactElement {
  const qc = useQueryClient();
  const done = (list: AppCatalogState[]) => {
    qc.setQueryData(appCatalogsKey, list);
    void qc.invalidateQueries({ queryKey: appTemplatesKey });
  };
  const toggle = useMutation({
    mutationFn: (v: boolean) => setCatalogEnabled(c.id, v),
    onSuccess: done,
  });
  const refresh = useMutation({ mutationFn: () => refreshCatalog(c.id), onSuccess: done });
  const apply = useMutation({
    mutationFn: (commit: string) => applyCatalog(c.id, commit),
    onSuccess: done,
  });
  const discard = useMutation({ mutationFn: () => discardCatalog(c.id), onSuccess: done });
  const err =
    shownError(toggle.error, text) ??
    shownError(refresh.error, text) ??
    shownError(apply.error, text) ??
    shownError(discard.error, text);
  const p = c.pending;
  return (
    <section className="app-stack" aria-label={c.name}>
      <div className="app-list-row">
        <span>
          {c.name} <Badge tone={c.licenseOk ? 'neutral' : 'warn'}>{c.license}</Badge>
        </span>
        <Toggle
          label={c.enabled ? 'An' : 'Aus'}
          checked={c.enabled}
          disabled={!c.licenseOk || toggle.isPending}
          onChange={(v) => toggle.mutate(v)}
        />
      </div>
      {!c.licenseOk ? (
        <p className="app-text">Ohne Lizenz darf die Zentrale diesen Katalog nicht einlesen.</p>
      ) : null}
      {c.enabled ? (
        <p className="app-text">
          {c.commit
            ? `${c.apps} Apps, ${c.blocked} gesperrt · Stand ${c.commit.slice(0, 7)}${c.importedAt ? ` vom ${formatDateTime(new Date(c.importedAt))}` : ''}`
            : 'Noch nichts eingelesen.'}
        </p>
      ) : null}
      {c.lastError ? <Alert tone="crit" title={`Abruf fehlgeschlagen: ${c.lastError}`} /> : null}
      {p ? (
        <Alert tone="info" title={`Neuer Stand ${p.commit.slice(0, 7)} liegt bereit.`}>
          <span className="app-alert-line">
            {p.added.length} neu, {p.changed.length} geändert, {p.removed.length} entfernt ({p.apps}{' '}
            Apps).
          </span>
        </Alert>
      ) : null}
      {err ? <FormError title={err} /> : null}
      {c.enabled ? (
        <div className="app-filter-row">
          <Button
            size="sm"
            disabled={c.refreshing || refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            {c.refreshing ? 'Lädt …' : 'Aktualisieren'}
          </Button>
          {p ? (
            <>
              <Button
                size="sm"
                variant="primary"
                disabled={apply.isPending}
                onClick={() => apply.mutate(p.commit)}
              >
                Übernehmen (mit Code)
              </Button>
              <Button size="sm" variant="ghost" onClick={() => discard.mutate()}>
                Verwerfen
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

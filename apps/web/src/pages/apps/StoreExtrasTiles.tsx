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
import { useT } from '../../i18n/dict.js';
import { extrasDict } from './i18n.js';

const text = (err: unknown): string => appErrorText(err, errorText);

/** M29 "Pakete": several apps that fit together, installed with their defaults. */
export function BundlesTile({
  servers,
}: {
  servers: readonly ServerSummary[];
}): ReactElement | null {
  const t = useT(extrasDict);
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
    <Tile title={t('bundles')} icon="container" count={String(q.data.length)} span={4}>
      <div className="hz-form">
        <SelectField
          label={t('installOn')}
          value={chosen}
          options={
            online.length
              ? online.map((s) => ({ value: s.id, label: s.name }))
              : [{ value: '', label: t('noServer'), disabled: true }]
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
  const t = useT(extrasDict);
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
        {t('fromRam', {
          apps: b.apps.map((a) => a.name).join(', '),
          ram: formatBytes(b.minRamMb * 1024 * 1024),
        })}
      </span>
      {b.exceptions ? (
        <Toggle label={t('allowExceptions')} checked={accept} onChange={setAccept} />
      ) : null}
      {run.isSuccess ? <Alert tone="ok" title={t('installingN', { n: b.apps.length })} /> : null}
      {err ? <FormError title={err} /> : null}
      <Button
        size="sm"
        disabled={!serverId || run.isPending || (b.exceptions && !accept)}
        onClick={() => run.mutate()}
      >
        {run.isPending ? t('checking') : t('installAll')}
      </Button>
    </div>
  );
}

/** M29 optional foreign catalogs (off by default): switch, refresh, preview, apply. */
export function ImportTile(): ReactElement | null {
  const t = useT(extrasDict);
  const q = useQuery({
    queryKey: appCatalogsKey,
    queryFn: ({ signal }) => fetchCatalogs(signal),
    refetchInterval: (x) => (x.state.data?.some((c) => c.refreshing) ? 3_000 : false),
  });
  if (!q.data) return null;
  return (
    <Tile
      title={t('foreign')}
      icon="cloud"
      span={4}
      footer={<span className="app-foot-text">{t('foreignFooter')}</span>}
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
  const t = useT(extrasDict);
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
          label={c.enabled ? t('on') : t('off')}
          checked={c.enabled}
          disabled={!c.licenseOk || toggle.isPending}
          onChange={(v) => toggle.mutate(v)}
        />
      </div>
      {!c.licenseOk ? <p className="app-text">{t('noLicense')}</p> : null}
      {c.enabled ? (
        <p className="app-text">
          {c.commit
            ? t('catalogState', {
                apps: c.apps,
                blocked: c.blocked,
                commit: c.commit.slice(0, 7),
                date: c.importedAt
                  ? t('catalogDate', { when: formatDateTime(new Date(c.importedAt)) })
                  : '',
              })
            : t('nothingRead')}
        </p>
      ) : null}
      {c.lastError ? <Alert tone="crit" title={t('fetchFailed', { error: c.lastError })} /> : null}
      {p ? (
        <Alert tone="info" title={t('newVersion', { commit: p.commit.slice(0, 7) })}>
          <span className="app-alert-line">
            {t('pendingLine', {
              added: p.added.length,
              changed: p.changed.length,
              removed: p.removed.length,
              apps: p.apps,
            })}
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
            {c.refreshing ? t('loading') : t('refresh')}
          </Button>
          {p ? (
            <>
              <Button size="sm" disabled={apply.isPending} onClick={() => apply.mutate(p.commit)}>
                {t('applyCode')}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => discard.mutate()}>
                {t('discard')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

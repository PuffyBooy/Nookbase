import { useT } from '../../i18n/dict.js';
import { settingsMiscDict } from './i18n-misc.js';
import type { RepoSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { useGithubSettings, useRepos } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { reposKey } from '../../lib/github.js';
import {
  checkPermissions,
  fetchPermissions,
  LEVEL_TEXT,
  NEED_TEXT,
  permissionsKey,
  setRepoWrite,
  VERDICT,
} from '../../lib/githubExt.js';

/**
 * M25: what the token may do ("gebraucht / vorhanden / zu viel"), its expiry,
 * and write access per repo (switching on asks for the code).
 */
export function GithubAccessTile(): ReactElement | null {
  const t = useT(settingsMiscDict);
  const qc = useQueryClient();
  const settings = useGithubSettings();
  const repos = useRepos();
  const report = useQuery({
    queryKey: permissionsKey,
    queryFn: ({ signal }) => fetchPermissions(signal),
    enabled: settings.data?.tokenSet === true,
  });
  const check = useMutation({
    mutationFn: checkPermissions,
    onSuccess: (r) => qc.setQueryData(permissionsKey, r),
  });
  const write = useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) => setRepoWrite(id, on),
    onSuccess: (enabled, { id }) => {
      qc.setQueryData<RepoSummary[]>(reposKey, (old) =>
        old?.map((r) => (r.id === id ? { ...r, writeEnabled: enabled } : r)),
      );
    },
  });
  if (!settings.data?.tokenSet) return null;
  const r = report.data;
  const checkError =
    check.error && !isApiError(check.error, 'step_up_required') ? check.error : null;
  const writeError =
    write.error && !isApiError(write.error, 'step_up_required') ? write.error : null;
  return (
    <Tile
      title={t('ghRights')}
      icon="lock"
      status={
        r
          ? r.rows.some((x) => x.verdict === 'too_much')
            ? 'crit'
            : r.rows.some((x) => x.verdict === 'missing')
              ? 'warn'
              : 'ok'
          : undefined
      }
      actions={
        <Button size="sm" icon="refresh" disabled={check.isPending} onClick={() => check.mutate()}>
          {t('checkRights')}
        </Button>
      }
    >
      {report.isError ? <FormError title={errorText(report.error)} /> : null}
      {checkError ? <FormError title={errorText(checkError)} /> : null}
      {r ? (
        <>
          <dl className="app-kv">
            <dt>{t('tokenKind')}</dt>
            <dd>
              {r.tokenKind === 'classic'
                ? t('classic')
                : r.tokenKind === 'fine_grained'
                  ? 'Fine-grained'
                  : t('unknown')}
            </dd>
            <dt>{t('expiry')}</dt>
            <dd>{r.expiresAt ? formatWhen(new Date(r.expiresAt)) : t('noExpiry')}</dd>
            <dt>{t('checked')}</dt>
            <dd>
              {r.checkedAt ? formatWhen(new Date(r.checkedAt)) : '—'}
              {r.probeRepo ? t('probedOn', { repo: r.probeRepo }) : ''}
            </dd>
          </dl>
          {r.warnings.map((w) => (
            <Alert key={w} tone="warn" title={w} />
          ))}
          <div role="table" aria-label={t('tokenRights')}>
            {r.rows.map((row) => (
              <div className="hz-row" role="row" key={row.key}>
                <div className="hz-row-main" role="cell">
                  <span className="hz-row-name">{row.label}</span>
                  <span className="hz-row-sub">{row.purpose}</span>
                </div>
                <span className="hz-row-meta" role="cell">
                  {t('needHave', { need: NEED_TEXT[row.need], have: LEVEL_TEXT[row.have] })}
                </span>
                <span role="cell">
                  <StatusDot
                    status={VERDICT[row.verdict].status}
                    label={VERDICT[row.verdict].label}
                  />
                </span>
              </div>
            ))}
          </div>
        </>
      ) : report.isPending ? (
        <p className="app-empty">{t('loadingRights')}</p>
      ) : (
        <p className="app-text">{t('notChecked')}</p>
      )}
      <p className="app-text">{t('recommended')}</p>
      <h3 className="hz-label">{t('writePerRepo')}</h3>
      <p className="app-text">{t('writeText')}</p>
      {writeError ? <FormError title={errorText(writeError)} /> : null}
      {(repos.data ?? []).map((repo) => (
        <Toggle
          key={repo.id}
          label={repo.fullName}
          hint={repo.writeEnabled ? t('writeOn') : t('readOnly')}
          checked={repo.writeEnabled}
          disabled={write.isPending}
          onChange={(on) => write.mutate({ id: repo.id, on })}
        />
      ))}
    </Tile>
  );
}

import { useT } from '../../i18n/dict.js';
import { settingsMiscDict } from './i18n-misc.js';
import type { UpdatesResponse } from '@hz/shared';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, ServiceRow, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen, plural } from '../../lib/format.js';
import {
  CORE_HOST_UNKNOWN_HINT,
  RUN_STATUS,
  RUN_TARGET_LABEL,
  fromToText,
  lastRunOf,
  policySummary,
  updateStatus,
  versionText,
} from '../../lib/updates.js';
import { useNow } from '../../lib/useNow.js';
import { useUpdates } from '../servers/AutoUpdateTile.js';

/** Settings → Updates (ROADMAP M17): every server with versions and policy, the last 50 runs. */
export function UpdatesSettingsTile(): ReactElement {
  const t = useT(settingsMiscDict);
  const q = useUpdates();
  const now = useNow(30_000);
  if (!q.data) {
    return (
      <Tile title={t('updates')} icon="refresh">
        {q.error ? (
          <FormError title={errorText(q.error)} />
        ) : (
          <p className="app-empty" role="status">
            {t('loadingUpdates')}
          </p>
        )}
      </Tile>
    );
  }
  return <UpdatesSettingsView data={q.data} now={now} />;
}

export function UpdatesSettingsView({
  data,
  now,
}: {
  data: UpdatesResponse;
  now: Date;
}): ReactElement {
  const t = useT(settingsMiscDict);
  const servers = [...data.servers].sort((a, b) => a.name.localeCompare(b.name, 'de-AT'));
  return (
    <Tile
      title={t('updates')}
      icon="refresh"
      count={plural(servers.length, t('serverOne'), t('serverMany'))}
      footer={<span className="app-foot-text">{t('policyHint')}</span>}
    >
      {!data.coreHostKnown ? <Alert tone="info" title={CORE_HOST_UNKNOWN_HINT} /> : null}
      {servers.length ? (
        <div className="app-rows" role="group" aria-label={t('serversVersions')}>
          {servers.map((s) => {
            const st = updateStatus(s, lastRunOf(data.runs, s.serverId));
            const versions = [
              t('agentVersion', { v: versionText(s.agent.current) }),
              s.core ? t('coreVersion', { v: versionText(s.core.current) }) : null,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <ServiceRow
                key={s.serverId}
                name={s.name}
                host={versions}
                status={st.status}
                meta={
                  <span className="app-text">
                    {st.label} · {policySummary(s.policy, s.hostsCore)}
                  </span>
                }
                actions={
                  <Link
                    className="hz-btn hz-btn-ghost hz-btn-sm"
                    to={`/servers/${encodeURIComponent(s.serverId)}#updates`}
                    aria-label={t('openAutoUpdate', { name: s.name })}
                  >
                    {t('open')}
                  </Link>
                }
              />
            );
          })}
        </div>
      ) : (
        <p className="app-empty">{t('noServer')}</p>
      )}

      <h3 className="hz-label app-storage-head">{t('historyLast', { n: data.runs.length })}</h3>
      {data.runs.length ? (
        <div className="app-scroll-x" tabIndex={0} role="region" aria-label={t('history')}>
          <table className="app-table app-runs" aria-label={t('history')}>
            <thead>
              <tr>
                <th scope="col">{t('colTime')}</th>
                <th scope="col">{t('colServer')}</th>
                <th scope="col">{t('colTarget')}</th>
                <th scope="col">{t('colFromTo')}</th>
                <th scope="col">{t('colStatus')}</th>
                <th scope="col">{t('colMessage')}</th>
              </tr>
            </thead>
            <tbody>
              {data.runs.map((r) => {
                const st = RUN_STATUS[r.status];
                return (
                  <tr key={r.id}>
                    <td>{formatWhen(new Date(r.startedAt), now)}</td>
                    <th scope="row">{r.serverName}</th>
                    <td>{RUN_TARGET_LABEL[r.target]}</td>
                    <td>{fromToText(r)}</td>
                    <td>
                      <StatusDot status={st.status} label={st.label} />
                    </td>
                    <td>{r.message ?? (r.trigger === 'manual' ? t('manual') : t('inWindow'))}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="app-empty">{t('noRun')}</p>
      )}
    </Tile>
  );
}

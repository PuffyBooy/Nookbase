import type { DockerDfResponse } from '@hz/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Button, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatNumber } from '../../lib/format.js';
import { dockerDfKey, fetchDockerDf } from '../../lib/serverAdmin.js';
import { useT } from '../../i18n/dict.js';
import { serverToolsDict } from './i18n.js';

/** "Docker-Belegung" (ROADMAP M16): images, containers, volumes and build cache with the unused part. */
export function DockerDfTile({
  serverId,
  offline,
}: {
  serverId: string;
  offline: boolean;
}): ReactElement {
  const q = useQuery({
    queryKey: dockerDfKey(serverId),
    queryFn: ({ signal }) => fetchDockerDf(serverId, signal),
    enabled: !offline,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  return (
    <DockerDfView
      data={q.data}
      offline={offline}
      loading={q.isFetching}
      error={q.error ? errorText(q.error) : null}
      onRefresh={() => void q.refetch()}
    />
  );
}

const n0 = (v: number): string => formatNumber(v, 0);

export function DockerDfView({
  data,
  offline,
  loading,
  error,
  onRefresh,
}: {
  data: DockerDfResponse | undefined;
  offline: boolean;
  loading: boolean;
  error: string | null;
  onRefresh: () => void;
}): ReactElement {
  const t = useT(serverToolsDict);
  const total = data
    ? data.images.bytes + data.containers.bytes + data.volumes.bytes + data.buildCache.bytes
    : 0;
  const unused = data
    ? data.images.unusedBytes + data.volumes.unusedBytes + data.buildCache.unusedBytes
    : 0;
  return (
    <Tile
      title={t('dockerUsage')}
      icon="container"
      span={2}
      count={data ? formatBytes(total) : undefined}
      actions={
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          aria-label={t('reloadDocker')}
          disabled={offline || loading}
          onClick={onRefresh}
        />
      }
      footer={<span className="app-foot-text">{t('dfFooter')}</span>}
    >
      {offline ? (
        <p className="app-empty">{t('agentOffline')}</p>
      ) : error ? (
        <FormError title={error} />
      ) : !data ? (
        <p className="app-empty" role="status">
          {t('loadingDocker')}
        </p>
      ) : (
        <table className="app-table app-df" aria-label={t('dockerUsage')}>
          <thead>
            <tr>
              <th scope="col">{t('kind')}</th>
              <th scope="col">{t('used')}</th>
              <th scope="col">{t('unused')}</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">
                {t('images')}
                <small>
                  {t('unusedN', { n: n0(data.images.count), unused: n0(data.images.unusedCount) })}
                </small>
              </th>
              <td>{formatBytes(data.images.bytes)}</td>
              <td>{formatBytes(data.images.unusedBytes)}</td>
            </tr>
            <tr>
              <th scope="row">
                {t('containers')}
                <small>
                  {t('runningN', {
                    n: n0(data.containers.count),
                    running: n0(data.containers.running),
                  })}
                </small>
              </th>
              <td>{formatBytes(data.containers.bytes)}</td>
              <td>—</td>
            </tr>
            <tr>
              <th scope="row">
                {t('volumes')}
                <small>
                  {t('unusedN', {
                    n: n0(data.volumes.count),
                    unused: n0(data.volumes.unusedCount),
                  })}
                </small>
              </th>
              <td>{formatBytes(data.volumes.bytes)}</td>
              <td>{formatBytes(data.volumes.unusedBytes)}</td>
            </tr>
            <tr>
              <th scope="row">
                {t('buildCache')}
                <small>{t('entries', { n: n0(data.buildCache.count) })}</small>
              </th>
              <td>{formatBytes(data.buildCache.bytes)}</td>
              <td>{formatBytes(data.buildCache.unusedBytes)}</td>
            </tr>
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">{t('sum')}</th>
              <td>{formatBytes(total)}</td>
              <td>{formatBytes(unused)}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </Tile>
  );
}

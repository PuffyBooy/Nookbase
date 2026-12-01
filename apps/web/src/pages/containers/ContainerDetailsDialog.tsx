import type { ContainerDetailsData, ContainerSummary } from '@hz/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Badge, Button, StatusDot } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import {
  containerDetailsKey,
  cpuText,
  dockerErrorText,
  fetchContainerDetails,
  memText,
  mountText,
  portText,
  restartPolicyText,
} from '../../lib/docker.js';
import {
  formatBytes,
  formatDateTime,
  formatNumber,
  formatTime,
  formatUptimeShort,
} from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';
import { tr, useT } from '../../i18n/dict.js';
import { containerPagesDict } from './i18n.js';

/** One sample per call (inspect + stats on the agent); refreshed while the dialog is open. */
const REFRESH_MS = 15_000;

export interface ContainerDetailsDialogProps {
  open: boolean;
  container: ContainerSummary;
  onClose: () => void;
}

/** "Details" of one container (SPEC 6.1b). Env values never reach the browser. */
export function ContainerDetailsDialog({
  open,
  container,
  onClose,
}: ContainerDetailsDialogProps): ReactElement {
  const t = useT(containerPagesDict);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t('detailsTitle', { name: container.name })}
      className="app-dialog-wide"
    >
      {open ? <DetailsBody container={container} onClose={onClose} /> : null}
    </Dialog>
  );
}

function DetailsBody({
  container: c,
  onClose,
}: Omit<ContainerDetailsDialogProps, 'open'>): ReactElement {
  const t = useT(containerPagesDict);
  const q = useQuery({
    queryKey: containerDetailsKey(c.id),
    queryFn: ({ signal }) => fetchContainerDetails(c.id, signal),
    refetchInterval: REFRESH_MS,
    retry: false,
  });
  return (
    <div className="hz-dialog-body">
      {q.data ? (
        <ContainerDetailsView d={q.data} />
      ) : q.isPending ? (
        <p className="app-line" aria-live="polite">
          <StatusDot status="busy" label={t('loadingDetails')} />
        </p>
      ) : null}
      {q.error ? <FormError title={dockerErrorText(q.error)} /> : null}
      <div className="hz-dialog-foot">
        <span className="app-foot-text" aria-live="polite">
          {q.dataUpdatedAt ? t('asOf', { time: formatTime(new Date(q.dataUpdatedAt)) }) : ''}
        </span>
        <Button icon="refresh" disabled={q.isFetching} onClick={() => void q.refetch()}>
          {q.isFetching ? t('loading') : t('refresh')}
        </Button>
        <Button variant="primary" onClick={onClose} data-autofocus="">
          {t('close')}
        </Button>
      </div>
    </div>
  );
}

function stateLine(
  d: ContainerDetailsData,
  now: Date,
): { status: 'ok' | 'warn' | 'crit' | 'off' | 'busy'; text: string } {
  const t = tr(containerPagesDict);
  if (d.state === 'running') {
    const up = d.startedAt
      ? t('runningFor', {
          time: formatUptimeShort((now.getTime() - new Date(d.startedAt).getTime()) / 1000),
        })
      : '';
    if (d.health === 'unhealthy') return { status: 'crit', text: t('runningUnhealthy', { up }) };
    if (d.health === 'starting') return { status: 'busy', text: t('startingUp', { up }) };
    return { status: 'ok', text: t('runningUp', { up }) };
  }
  if (d.state === 'restarting') return { status: 'warn', text: t('restarting') };
  if (d.state === 'paused') return { status: 'warn', text: t('paused') };
  const exit = d.exitCode == null ? t('stopped') : t('stoppedExit', { code: d.exitCode });
  const when = d.finishedAt ? ` · ${formatDateTime(new Date(d.finishedAt))}` : '';
  return { status: d.exitCode ? 'crit' : 'off', text: `${exit}${when}` };
}

/** The details as a key-value list; exported for the unit tests. */
export function ContainerDetailsView({ d }: { d: ContainerDetailsData }): ReactElement {
  const t = useT(containerPagesDict);
  const now = useNow(30_000);
  const st = stateLine(d, now);
  const s = d.stats;
  return (
    <>
      <dl className="app-kv" data-testid="container-details">
        <dt>{t('status')}</dt>
        <dd>
          <StatusDot status={st.status} label={st.text} pulse={false} />
        </dd>
        <dt>Image</dt>
        <dd className="app-break">{d.image}</dd>
        <dt>{t('restartPolicy')}</dt>
        <dd>
          {restartPolicyText(d.restartPolicy)}
          {d.restartCount ? t('restartsN', { n: formatNumber(d.restartCount, 0) }) : ''}
        </dd>
        {d.composeProject ? (
          <>
            <dt>Compose</dt>
            <dd>
              {d.composeProject}
              {d.composeService ? ` · ${d.composeService}` : ''}
            </dd>
          </>
        ) : null}
        <dt>{t('created')}</dt>
        <dd>{formatDateTime(new Date(d.createdAt))}</dd>
        {d.protected ? (
          <>
            <dt>{t('protection')}</dt>
            <dd>
              <Badge icon="lock">{t('protected')}</Badge>
            </dd>
          </>
        ) : null}
      </dl>

      <h3 className="hz-label app-details-head">{t('measurement')}</h3>
      {s ? (
        <dl className="app-kv" aria-label={t('measurement')}>
          <dt>CPU</dt>
          <dd>{cpuText(s.cpuPercent)}</dd>
          <dt>RAM</dt>
          <dd>{memText(s)}</dd>
          <dt>{t('net')}</dt>
          <dd>{t('netLine', { rx: formatBytes(s.netRxBytes), tx: formatBytes(s.netTxBytes) })}</dd>
          <dt>Disk-IO</dt>
          <dd>
            {t('diskLine', {
              read: formatBytes(s.blockReadBytes),
              write: formatBytes(s.blockWriteBytes),
            })}
          </dd>
          <dt>{t('processes')}</dt>
          <dd>{formatNumber(s.pids, 0)}</dd>
        </dl>
      ) : (
        <p className="app-empty">{t('noMeasurement')}</p>
      )}

      <h3 className="hz-label app-details-head">Ports</h3>
      {d.ports.length ? (
        <ul className="app-details-list" aria-label="Ports">
          {d.ports.map((p) => (
            <li key={`${p.ip ?? ''}:${p.publicPort ?? ''}:${p.privatePort}/${p.protocol}`}>
              {portText(p)}
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-empty">{t('noPorts')}</p>
      )}

      <h3 className="hz-label app-details-head">Mounts</h3>
      {d.mounts.length ? (
        <ul className="app-details-list" aria-label="Mounts">
          {d.mounts.map((m) => (
            <li key={`${m.source}>${m.destination}`}>
              <span className="app-break">{mountText(m)}</span>{' '}
              <Badge tone={m.rw ? 'neutral' : 'info'}>{m.rw ? 'rw' : 'ro'}</Badge>{' '}
              <span className="app-foot-text">{m.type}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-empty">{t('noMounts')}</p>
      )}

      <h3 className="hz-label app-details-head">{t('networks')}</h3>
      {d.networks.length ? (
        <ul className="app-details-list" aria-label={t('networks')}>
          {d.networks.map((n) => (
            <li key={n.name}>
              {n.name} · {n.ip ?? t('noIp')}
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-empty">{t('noNetwork')}</p>
      )}

      <h3 className="hz-label app-details-head">{t('env')}</h3>
      <p className="app-foot-text">{t('envHint')}</p>
      {d.envKeys.length ? (
        <ul className="app-details-list app-details-env" aria-label={t('env')}>
          {d.envKeys.map((k) => (
            <li key={k}>{k}</li>
          ))}
        </ul>
      ) : (
        <p className="app-empty">{t('noneShort')}</p>
      )}
    </>
  );
}

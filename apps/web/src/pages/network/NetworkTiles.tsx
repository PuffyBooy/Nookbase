import type { DnsFilterStatus, FritzStatus } from '@hz/shared';
import { useMemo, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, Metric, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { formatAgo, formatUptime } from '../../lib/format.js';
import {
  INTERFACE_LABEL,
  INTERNET_TEXT,
  PAUSE_MINUTES,
  blockingState,
  blockingStatus,
  blockingText,
  filterDevices,
  formatBlockedPct,
  formatCount,
  mbitValue,
  internetState,
  internetStatus,
  type DeviceFilter,
  type PauseMinutes,
} from '../../lib/network.js';
import { useT } from '../../i18n/dict.js';
import { networkDict } from './i18n.js';

export const FRITZ_SETTINGS_HREF = '/settings#anbindung-fritzbox';
export const DNS_SETTINGS_HREF = '/settings#anbindung-dnsfilter';

function Unreachable({
  what,
  error,
  fetchedAt,
  href,
  now,
}: {
  what: string;
  error: string;
  fetchedAt: string | null;
  href: string;
  now: Date;
}): ReactElement {
  const t = useT(networkDict);
  return (
    <Alert
      tone="crit"
      title={t('unreachable', { what, error })}
      action={
        <Link className="hz-btn hz-btn-secondary hz-btn-sm" to={href}>
          <span>{t('settings')}</span>
        </Link>
      }
    >
      {fetchedAt ? t('staleSince', { ago: formatAgo(new Date(fetchedAt), now) }) : t('checkAccess')}
    </Alert>
  );
}

// ---------------------------------------------------------------------------
// Internet (FRITZ!Box)

export interface InternetTileProps {
  fritz: FritzStatus;
  now: Date;
  onReboot: () => void;
  rebootDone?: boolean;
}

export function InternetTile({
  fritz: f,
  now,
  onReboot,
  rebootDone,
}: InternetTileProps): ReactElement {
  const t = useT(networkDict);
  const state = internetState(f);
  const i = f.internet;
  return (
    <Tile
      title={t('internet')}
      icon="globe"
      status={internetStatus(state)}
      statusLabel={INTERNET_TEXT[state]}
      span={2}
      footer={
        <span className="app-foot-text">
          {f.model ?? 'FRITZ!Box'}
          {f.firmware ? ` · FRITZ!OS ${f.firmware}` : ''}
        </span>
      }
    >
      {f.error ? (
        <Unreachable
          what="FRITZ!Box"
          error={f.error}
          fetchedAt={f.fetchedAt}
          href={FRITZ_SETTINGS_HREF}
          now={now}
        />
      ) : null}
      {i ? (
        <>
          <div className="app-metrics">
            <Metric
              label={t('downloadMax')}
              value={mbitValue(i.maxDownBps)}
              unit={i.maxDownBps == null ? undefined : 'Mbit/s'}
            />
            <Metric
              label={t('uploadMax')}
              value={mbitValue(i.maxUpBps)}
              unit={i.maxUpBps == null ? undefined : 'Mbit/s'}
            />
          </div>
          <dl className="app-kv">
            <dt>{t('line')}</dt>
            <dd>{i.linkStatus ?? '—'}</dd>
            <dt>{t('connectedSince')}</dt>
            <dd>{i.connected ? formatUptime(i.uptimeS) : '—'}</dd>
            <dt>{t('externalIp')}</dt>
            <dd>{i.externalIp ?? '—'}</dd>
          </dl>
        </>
      ) : f.error ? null : (
        <p className="app-empty">{t('noInternetStatus')}</p>
      )}
      {rebootDone ? (
        <Alert tone="info" title={t('rebootDone')}>
          {t('rebootDoneText')}
        </Alert>
      ) : null}
      <div className="hz-form-actions app-actions-start">
        <Button
          variant="danger"
          icon="power"
          disabled={!!f.error && !f.fetchedAt}
          onClick={onReboot}
        >
          {t('rebootFritz')}
        </Button>
      </div>
    </Tile>
  );
}

// ---------------------------------------------------------------------------
// Geräte im Netz

export interface DevicesTileProps {
  fritz: FritzStatus;
  filter: DeviceFilter;
  onFilter: (f: DeviceFilter) => void;
}

export function DevicesTile({ fritz, filter, onFilter }: DevicesTileProps): ReactElement {
  const t = useT(networkDict);
  const list = useMemo(() => filterDevices(fritz.devices, filter), [fritz.devices, filter]);
  const active = fritz.devices.filter((d) => d.active).length;
  return (
    <Tile
      title={t('devices')}
      icon="wifi"
      count={t('devicesCount', { active, known: fritz.devices.length })}
      span={4}
      flush
      actions={
        <span className="app-seg" role="group" aria-label={t('filterDevices')}>
          <Button
            size="sm"
            variant={filter === 'active' ? 'secondary' : 'ghost'}
            aria-pressed={filter === 'active'}
            onClick={() => onFilter('active')}
          >
            {t('activeFilter')}
          </Button>
          <Button
            size="sm"
            variant={filter === 'all' ? 'secondary' : 'ghost'}
            aria-pressed={filter === 'all'}
            onClick={() => onFilter('all')}
          >
            {t('allFilter')}
          </Button>
        </span>
      }
    >
      {list.length === 0 ? (
        <p className="app-empty app-pad">
          {fritz.devices.length ? t('noneActive') : t('noDevices')}
        </p>
      ) : (
        <ul className="app-devices" aria-label={t('devicesList')}>
          {list.map((d, i) => (
            <li key={`${d.mac ?? d.name}-${i}`} className="hz-row">
              <StatusDot
                status={d.active ? 'ok' : 'off'}
                label={d.active ? t('active') : t('inactive')}
                hideLabel
              />
              <div className="hz-row-main">
                <span className="hz-row-name">{d.name || d.mac || t('noName')}</span>
                <span className="hz-row-sub">{d.mac ?? ''}</span>
              </div>
              <div className="hz-row-meta app-device-meta">
                <span className="app-device-ip">{d.ip ?? '—'}</span>
                <span className="app-device-if">{INTERFACE_LABEL[d.interface]}</span>
                <span className="app-device-state">{d.active ? t('active') : t('inactive')}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

// ---------------------------------------------------------------------------
// DNS-Filter

export interface DnsFilterTileProps {
  dns: DnsFilterStatus;
  now: Date;
  busy: boolean;
  error?: string | null;
  onBlocking: (minutes: PauseMinutes | null) => void;
}

export function DnsFilterTile({
  dns: d,
  now,
  busy,
  error,
  onBlocking,
}: DnsFilterTileProps): ReactElement {
  const t = useT(networkDict);
  const state = blockingState(d);
  const name =
    d.variant === 'adguard' ? 'AdGuard Home' : d.variant === 'pihole' ? 'Pi-hole' : t('dnsFilter');
  return (
    <Tile
      title={t('dnsFilter')}
      icon="lock"
      status={blockingStatus(state)}
      statusLabel={blockingText(d)}
      span={2}
      footer={<span className="app-foot-text">{t('countedSince', { name })}</span>}
    >
      {d.error ? (
        <Unreachable
          what={name}
          error={d.error}
          fetchedAt={d.fetchedAt}
          href={DNS_SETTINGS_HREF}
          now={now}
        />
      ) : null}
      <div className="app-metrics">
        <Metric label={t('queriesToday')} value={formatCount(d.queriesToday)} />
        <Metric
          label={t('blockedTodayLabel')}
          value={formatCount(d.blockedToday)}
          hint={
            d.percentBlocked == null
              ? undefined
              : t('ofQueries', { pct: formatBlockedPct(d.percentBlocked) })
          }
        />
        <Metric label={t('onLists')} value={formatCount(d.domainsOnLists)} unit={t('domains')} />
      </div>
      {error ? <FormError title={error} /> : null}
      {state === 'on' ? (
        <div className="app-actions" role="group" aria-label={t('pauseGroup')}>
          <span className="app-text">{t('pause')}</span>
          {PAUSE_MINUTES.map((m) => (
            <Button
              key={m}
              size="sm"
              disabled={busy}
              aria-label={t('pauseMin', { n: m })}
              onClick={() => onBlocking(m)}
            >
              {m === 5 ? t('pauseMin', { n: 5 }) : t('min', { n: m })}
            </Button>
          ))}
        </div>
      ) : state === 'paused' || state === 'off' ? (
        <div className="app-actions">
          <Button variant="primary" icon="lock" disabled={busy} onClick={() => onBlocking(null)}>
            {t('blockAgain')}
          </Button>
          <span className="app-text">{state === 'paused' ? t('pausedHint') : t('offHint')}</span>
        </div>
      ) : null}
    </Tile>
  );
}

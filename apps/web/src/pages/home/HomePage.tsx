import type { HaState } from '@hz/shared';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Metric, Tile, cx } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatNumber, formatTime } from '../../lib/format.js';
import {
  formatEurAmount,
  formatKwh,
  groupByRoom,
  priceToText,
  type RoomGroup,
} from '../../lib/ha.js';
import { useHaView } from '../../lib/haActions.js';
import { useLiveTopic } from '../../lib/live.js';
import { HaControl, useHaToggle } from './HaControls.js';
import { useT } from '../../i18n/dict.js';
import { homeDict } from './i18n.js';

/**
 * /home "Wohnung" (SPEC 10): one tile per room with Metric for sensors, Toggle for
 * switches and a Button with confirm for door openers; energy on top. Live over `ha`.
 */
export function HomePage(): ReactElement | null {
  const t = useT(homeDict);
  useLiveTopic('ha');
  const { query, view } = useHaView();
  const { toggle, error } = useHaToggle();

  if (query.isError && !view) return <FormError title={errorText(query.error)} />;
  if (!view) return null;

  if (view.status === 'off') return <NotConnected />;

  const rooms = groupByRoom(view);
  const down = view.status === 'unreachable';

  return (
    <>
      {down ? <UnreachableAlert state={view} /> : null}
      {error ? <FormError title={error} /> : null}
      <div className={cx('hz-grid app-grid', down && 'app-ha-down')}>
        {view.energy ? <EnergyTile state={view} /> : null}
        {rooms.length === 0 ? (
          <Tile title={t('rooms')} icon="home" span={4}>
            <p className="app-empty">
              {t('noDevices')} <Link to="/settings#ha">{t('chooseDevices')}</Link>
            </p>
          </Tile>
        ) : (
          rooms.map((r) => <RoomTile key={r.id ?? '-'} state={view} room={r} onToggle={toggle} />)
        )}
      </div>
    </>
  );
}

export function UnreachableAlert({ state }: { state: HaState }): ReactElement {
  const t = useT(homeDict);
  return (
    <Alert tone="crit" title={t('unreachable')} time={formatTime(new Date(state.updatedAt))}>
      {state.error ? t('errorPrefix', { error: state.error }) : ''}
      {t('unreachableText')}
    </Alert>
  );
}

function NotConnected(): ReactElement {
  const t = useT(homeDict);
  return (
    <Tile title={t('home')} icon="home" status="off" statusLabel={t('notConnected')}>
      <p className="app-empty">{t('notConnectedText')}</p>
      <p className="app-text">
        <Link to="/settings#ha">{t('connectInSettings')}</Link>
      </p>
    </Tile>
  );
}

function RoomTile({
  state,
  room,
  onToggle,
}: {
  state: HaState;
  room: RoomGroup;
  onToggle: Parameters<typeof HaControl>[0]['onToggle'];
}): ReactElement {
  const t = useT(homeDict);
  const metrics = room.items.filter((i) => i.kind === 'metric');
  const controls = room.items.filter((i) => i.kind !== 'metric');
  const on = controls.filter((i) => i.kind === 'toggle' && i.state === 'on').length;
  const toggles = controls.filter((i) => i.kind === 'toggle').length;
  return (
    <Tile
      title={room.name}
      icon="home"
      count={toggles ? t('onOfTotal', { on, total: toggles }) : String(room.items.length)}
      span={2}
      className="app-ha-room"
    >
      {metrics.length ? (
        <div className="app-metrics">
          {metrics.map((i) => (
            <HaControl key={i.entityId} state={state} item={i} onToggle={onToggle} />
          ))}
        </div>
      ) : null}
      {controls.length ? (
        <div className="app-ha-controls">
          {controls.map((i) => (
            <HaControl key={i.entityId} state={state} item={i} onToggle={onToggle} />
          ))}
        </div>
      ) : null}
    </Tile>
  );
}

/** Strom jetzt (W), kWh im Monat and the € estimate. */
export function EnergyTile({ state }: { state: HaState }): ReactElement | null {
  const t = useT(homeDict);
  const e = state.energy;
  if (!e) return null;
  return (
    <Tile
      title={t('power')}
      icon="plug"
      count={`${priceToText(e.pricePerKwh)} €/kWh`}
      span={4}
      className="app-ha-energy"
    >
      <div className="app-metrics" data-testid="ha-energy">
        <Metric
          label={t('powerNow')}
          value={e.powerW === null ? '—' : formatNumber(e.powerW, 0)}
          unit={e.powerW === null ? undefined : 'W'}
          className={cx(state.status !== 'connected' && 'app-ha-stale')}
        />
        <Metric
          label={t('thisMonth')}
          value={e.monthKwh === null ? '—' : formatKwh(e.monthKwh)}
          unit={e.monthKwh === null ? undefined : 'kWh'}
          hint={t('sinceFirst')}
          className={cx(state.status !== 'connected' && 'app-ha-stale')}
        />
        <Metric
          label={t('costMonth')}
          value={e.monthEur === null ? '—' : `≈ ${formatEurAmount(e.monthEur)}`}
          unit={e.monthEur === null ? undefined : '€'}
          hint={t('estimate')}
          className={cx(state.status !== 'connected' && 'app-ha-stale')}
        />
      </div>
    </Tile>
  );
}

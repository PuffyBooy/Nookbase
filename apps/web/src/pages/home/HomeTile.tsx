import type { HaState } from '@hz/shared';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Metric, Tile, cx } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { formatNumber } from '../../lib/format.js';
import { STATUS_TEXT, formatEur, formatKwh, haTileStatus, overviewItems } from '../../lib/ha.js';
import { HaControl, useHaToggle } from './HaControls.js';
import { useT } from '../../i18n/dict.js';
import { homeDict } from './i18n.js';

/**
 * Overview tile "Wohnung" (SPEC 4 item 6): Klima (metrics marked "in Übersicht"),
 * Strom and the most important switches. Only shown while HA is set up.
 */
export function HomeTile({ state }: { state: HaState }): ReactElement {
  const t = useT(homeDict);
  const { toggle, error } = useHaToggle();
  const { metrics, controls } = overviewItems(state);
  const e = state.energy;
  const stale = state.status !== 'connected';
  const down = state.status === 'unreachable';

  return (
    <Tile
      title={t('home')}
      icon="home"
      status={haTileStatus(state)}
      statusLabel={down ? t('unreachable') : STATUS_TEXT[state.status]}
      span={4}
      className={cx('app-ha-overview', down && 'app-ha-down')}
      footer={
        <Link className="app-more" to="/home">
          {t('allRooms')}
        </Link>
      }
    >
      {down ? (
        <p className="app-text">
          {t('unreachableTile', { error: state.error ? `: ${state.error}` : '' })}
        </p>
      ) : null}
      {metrics.length || e ? (
        <div className="app-metrics">
          {e ? (
            <Metric
              label={t('powerNow')}
              value={e.powerW === null ? '—' : formatNumber(e.powerW, 0)}
              unit={e.powerW === null ? undefined : 'W'}
              className={cx(stale && 'app-ha-stale')}
            />
          ) : null}
          {e ? (
            <Metric
              label={t('thisMonth')}
              value={e.monthKwh === null ? '—' : formatKwh(e.monthKwh)}
              unit={e.monthKwh === null ? undefined : 'kWh'}
              hint={e.monthEur === null ? undefined : `≈ ${formatEur(e.monthEur)}`}
              className={cx(stale && 'app-ha-stale')}
            />
          ) : null}
          {metrics.map((i) => (
            <HaControl key={i.entityId} state={state} item={i} onToggle={toggle} />
          ))}
        </div>
      ) : null}
      {controls.length ? (
        <div className="app-ha-controls app-ha-controls-cols">
          {controls.map((i) => (
            <HaControl key={i.entityId} state={state} item={i} onToggle={toggle} />
          ))}
        </div>
      ) : null}
      {!metrics.length && !controls.length && !e ? (
        <p className="app-empty">
          {t('nothingForOverview')} <Link to="/settings#ha">{t('setOverview')}</Link>
        </p>
      ) : null}
      {error ? <FormError title={error} /> : null}
    </Tile>
  );
}

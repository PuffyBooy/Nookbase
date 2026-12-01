import type { GameSummary } from '@hz/shared';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Button, Sparkline, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen, plural } from '../../lib/format.js';
import {
  displayHour,
  fetchStats,
  hoursSummary,
  hoursUntilNow,
  peakHourText,
  peakText,
  playtimeText,
  sortPlayers,
  statsKey,
} from '../../lib/gameFeatures.js';
import { useT } from '../../i18n/dict.js';
import { gameUiDict } from './i18n.js';

const RANGES = [7, 30] as const;
const MAX_ROWS = 20;

/**
 * Spielerstatistik (M12, SPEC 6.5): play time per player, sessions, last seen, the
 * average players per hour of day as bars (Sparkline, ending at the current hour) and
 * the peak. 7 or 30 days.
 */
export function StatsTile({ game, now }: { game: GameSummary; now: Date }): ReactElement {
  const t = useT(gameUiDict);
  const [days, setDays] = useState<7 | 30>(7);
  const q = useQuery({
    queryKey: statsKey(game.id, days),
    queryFn: ({ signal }) => fetchStats(game.id, days, signal),
    placeholderData: keepPreviousData,
  });
  const data = q.data;
  const players = data ? sortPlayers(data.players) : [];
  const bars = data ? hoursUntilNow(data.hours, displayHour(now)) : null;
  const peakHour = data ? peakHourText(data.hours) : null;

  return (
    <Tile
      title={t('stats')}
      icon="users"
      count={data ? String(data.players.length) : undefined}
      span={2}
      flush
      actions={
        <div className="app-range" role="group" aria-label={t('range')}>
          {RANGES.map((r) => (
            <Button
              key={r}
              size="sm"
              variant={r === days ? 'secondary' : 'ghost'}
              aria-pressed={r === days}
              onClick={() => setDays(r)}
            >
              {t('days', { n: r })}
            </Button>
          ))}
        </div>
      }
      footer={<span className="app-foot-text">{t('statsFoot')}</span>}
    >
      {q.error && !data ? (
        <div className="app-pad">
          <FormError title={errorText(q.error)} />
        </div>
      ) : null}
      {data && bars ? (
        <div className="app-pad hz-form">
          <div className="app-stats-hours">
            <span className="hz-label">{t('perHour')}</span>
            <Sparkline data={bars.data} width={240} height={40} tone="muted" />
            <span className="app-stats-axis">
              <span>{t('hourShort', { h: String(bars.first).padStart(2, '0') })}</span>
              <span>{t('now')}</span>
            </span>
            <span className="hz-sr">{hoursSummary(data.hours)}</span>
          </div>
          <dl className="app-kv">
            <dt>{t('peakTime')}</dt>
            <dd>{peakHour ?? t('noPlayersYet')}</dd>
            <dt>{t('peak')}</dt>
            <dd>{peakText(data.peak, now)}</dd>
          </dl>
        </div>
      ) : null}
      {data && !data.names ? (
        <p className="app-empty app-pad">{t('noNames', { game: game.game })}</p>
      ) : null}
      {data && data.names && players.length === 0 ? (
        <p className="app-empty app-pad">{t('nobody', { n: days })}</p>
      ) : null}
      {players.slice(0, MAX_ROWS).map((p) => (
        <div key={p.name} className="hz-row" data-testid="stats-player">
          <div className="hz-row-main">
            <span className="hz-row-name app-break">{p.name}</span>
            <span className="hz-row-sub">
              {t('lastSeen', {
                sessions: plural(p.sessions, t('sessionOne'), t('sessionMany')),
                when: formatWhen(new Date(p.lastSeen), now),
              })}
            </span>
          </div>
          <div className="hz-row-meta">{playtimeText(p.seconds)}</div>
        </div>
      ))}
      {players.length > MAX_ROWS ? (
        <p className="app-empty app-pad">{t('morePlayers', { n: players.length - MAX_ROWS })}</p>
      ) : null}
    </Tile>
  );
}

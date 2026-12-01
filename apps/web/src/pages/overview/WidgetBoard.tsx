import type { Alert, CheckSummary, ContainerSummary, GameSummary, ServerSummary } from '@hz/shared';
import { Button, Icon, StatusDot, STATUS_TAG, type IconName } from '@hz/ui';
import { useState, type ReactElement, type ReactNode } from 'react';
import { Link } from 'react-router';
import { GameCover } from '../../components/GameCover.js';
import { copyToClipboard } from '../../components/CopyBlock.js';
import { useLang, useT } from '../../i18n/dict.js';
import { displayTimeZone, formatPercent } from '../../lib/format.js';
import { openPalette } from '../../lib/palette.js';
import { widgetDict } from './i18n.js';
import {
  DEFAULT_WIDGETS,
  greetingOf,
  loadWidgets,
  moveWidget,
  nextSize,
  saveWidgets,
  updateWidget,
  type WidgetId,
  type WidgetPlace,
} from './widgets.js';

export interface WidgetBoardProps {
  servers: readonly ServerSummary[];
  /** undefined: games module off (the widget is left out). */
  games: readonly GameSummary[] | undefined;
  checks: readonly CheckSummary[] | undefined;
  containers: readonly ContainerSummary[] | undefined;
  /** Open alerts (crit and warn). */
  alerts: readonly Alert[];
}

const ICON: Record<WidgetId, IconName> = {
  games: 'gamepad',
  map: 'globe',
  rack: 'server',
  servers: 'server',
  alerts: 'bell',
  websites: 'globe',
  containers: 'container',
};

const LINK: Record<WidgetId, string> = {
  games: '/games',
  map: '/map',
  rack: '/servers',
  servers: '/servers',
  alerts: '/alerts',
  websites: '/websites',
  containers: '/containers',
};

/** Status of a server as it shows on the map and in the rack (shape + text). */
type Shown = 'ok' | 'warn' | 'crit' | 'off';

/**
 * Start page widgets (design "Mix"): greeting, search, then widgets of different sizes
 * in a grid. "Edit layout" moves, resizes and hides widgets on this device.
 */
export function WidgetBoard({
  servers,
  games,
  checks,
  containers,
  alerts,
}: WidgetBoardProps): ReactElement {
  const t = useT(widgetDict);
  const lang = useLang();
  const [places, setPlaces] = useState<WidgetPlace[]>(loadWidgets);
  const [editing, setEditing] = useState(false);
  const change = (next: WidgetPlace[]): void => {
    setPlaces(next);
    saveWidgets(next);
  };

  const now = new Date();
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: 'numeric',
      hour12: false,
      timeZone: displayTimeZone(),
    }).format(now),
  );
  const date = new Intl.DateTimeFormat(lang === 'de' ? 'de-AT' : 'en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: displayTimeZone(),
  }).format(now);
  const attention = alerts.length + servers.filter((s) => s.status === 'crit').length;

  const content: Record<WidgetId, ReactNode> = {
    games: games ? <GamesWidget games={games} /> : null,
    map: <MapWidget servers={servers} />,
    rack: <RackWidget servers={servers} />,
    alerts: (
      <CountWidget
        value={String(alerts.length)}
        text={alerts.length ? t('openAlerts') : t('noAlerts')}
        tone={alerts.some((a) => a.level === 'crit') ? 'crit' : alerts.length ? 'warn' : 'ok'}
      />
    ),
    websites: checks ? (
      <CountWidget
        value={
          checks.length
            ? `${checks.filter((c) => c.status === 'ok').length} / ${checks.length}`
            : '0'
        }
        text={checks.length ? t('sitesUp') : t('noSites')}
        tone={worst(checks.map((c) => c.status))}
      />
    ) : null,
    servers: (
      <CountWidget
        value={`${servers.filter((s) => s.connected).length} / ${servers.length}`}
        text={problemText(servers.filter((s) => s.status === 'crit' || s.status === 'warn').length)}
        tone={worst(servers.map(shownStatus))}
      />
    ),
    containers: containers ? (
      <CountWidget
        value={`${containers.filter((c) => c.state === 'running').length} / ${containers.length}`}
        text={problemText(
          containers.filter((c) => c.status === 'crit' || c.status === 'warn').length,
        )}
        tone={worst(containers.map((c) => c.status))}
      />
    ) : null,
  };

  function problemText(n: number): string {
    if (n === 0) return t('running');
    return n === 1 ? t('oneProblem') : t('problems', { n });
  }

  const sizeName = { s: t('sizeS'), w: t('sizeW'), l: t('sizeL') } as const;

  return (
    <section className="app-wboard" aria-label={t('board')}>
      <div className="app-wboard-top">
        <div className="app-wboard-hello">
          <span className="app-wboard-date">{date}</span>
          <h2 className="app-wboard-greet">
            {t(greetingOf(hour))}{' '}
            {attention === 0
              ? t('allQuiet')
              : attention === 1
                ? t('oneAttention')
                : t('attention', { n: attention })}
          </h2>
        </div>
        <button type="button" className="app-wboard-search" onClick={openPalette}>
          <span>{t('search')}</span>
          <kbd className="app-kbd">{t('searchKey')}</kbd>
        </button>
        <Button
          size="sm"
          variant={editing ? 'primary' : 'secondary'}
          onClick={() => setEditing(!editing)}
        >
          {editing ? t('done') : t('edit')}
        </Button>
        {editing ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => change(DEFAULT_WIDGETS.map((d) => ({ ...d })))}
          >
            {t('reset')}
          </Button>
        ) : null}
      </div>
      <div className="app-wgrid">
        {places.map((p, i) => {
          const body = content[p.id];
          if (body === null || (p.hidden && !editing)) return null;
          const name = t(p.id);
          return (
            // Own markup, not hz-tile: the detailed tiles below share these titles.
            <section
              key={p.id}
              className={`app-w app-w-${p.size}${p.hidden ? ' app-w-hidden' : ''}`}
              aria-label={name}
            >
              <div className="app-w-head">
                <span className="app-w-title">
                  <Icon name={ICON[p.id]} />
                  {name}
                </span>
                {editing ? (
                  <span className="app-w-tools">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={i === 0}
                      aria-label={t('moveUp', { name })}
                      onClick={() => change(moveWidget(places, p.id, -1))}
                    >
                      ←
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={i === places.length - 1}
                      aria-label={t('moveDown', { name })}
                      onClick={() => change(moveWidget(places, p.id, 1))}
                    >
                      →
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('size', { name, size: sizeName[p.size] })}
                      onClick={() => change(updateWidget(places, p.id, { size: nextSize(p.size) }))}
                    >
                      {sizeName[p.size]}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => change(updateWidget(places, p.id, { hidden: !p.hidden }))}
                    >
                      {p.hidden ? t('show', { name }) : t('hide', { name })}
                    </Button>
                  </span>
                ) : (
                  <Link className="app-w-open" to={LINK[p.id]}>
                    {p.id === 'games' ? t('openStore') : t('open')}
                  </Link>
                )}
              </div>
              <div className="app-w-body">{body}</div>
            </section>
          );
        })}
      </div>
    </section>
  );
}

function worst(list: readonly string[]): Shown {
  if (list.includes('crit')) return 'crit';
  if (list.includes('warn')) return 'warn';
  if (list.length === 0) return 'off';
  return 'ok';
}

function CountWidget({
  value,
  text,
  tone,
}: {
  value: string;
  text: string;
  tone: Shown;
}): ReactElement {
  return (
    <div className="app-w-count">
      <span className="app-w-big">{value}</span>
      <span className="app-w-sub">
        <StatusDot status={tone} /> {text}
      </span>
    </div>
  );
}

function GamesWidget({ games }: { games: readonly GameSummary[] }): ReactElement {
  const t = useT(widgetDict);
  const [copied, setCopied] = useState(false);
  const shown = [...games]
    .sort((a, b) => Number(b.status === 'ok') - Number(a.status === 'ok'))
    .slice(0, 3);
  const first = shown[0];
  return (
    <div className="app-w-games">
      {shown.length ? (
        <ul className="app-w-covers">
          {shown.map((g) => (
            <li key={g.id}>
              <Link to={`/games/${g.id}`} className="app-w-cover-link">
                <GameCover id={g.templateId} className="app-w-cover" />
                <span className="app-w-cover-name">{g.name}</span>
                <span className="app-w-cover-sub">
                  <StatusDot status={g.status} hideLabel />{' '}
                  {g.status === 'ok' && g.players
                    ? t('players', { online: g.players.online, max: g.players.max })
                    : g.sleeping
                      ? t('sleeping')
                      : g.status === 'off'
                        ? t('stopped')
                        : g.statusText}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-empty">{t('noGames')}</p>
      )}
      <div className="app-w-addr">
        {first ? (
          <>
            <code className="app-w-code">{first.address}</code>
            <Button
              size="sm"
              variant="secondary"
              icon="copy"
              onClick={() => void copyToClipboard(first.address).then(setCopied)}
            >
              {copied ? t('copied') : t('copy')}
            </Button>
          </>
        ) : null}
        <Link className="hz-btn hz-btn-primary hz-btn-sm" to="/games/new">
          + {t('newGame')}
        </Link>
      </div>
    </div>
  );
}

function shownStatus(s: ServerSummary): Shown {
  if (!s.connected) return 'off';
  return s.status;
}

/** Shape per status, like StatusDot: circle UP, diamond WARN, square DOWN, ring OFF. */
function Shape({ x, y, status }: { x: number; y: number; status: Shown }): ReactElement {
  const cls = `app-map-mark app-map-${status}`;
  if (status === 'warn')
    return (
      <rect
        className={cls}
        x={x - 5}
        y={y - 5}
        width={10}
        height={10}
        transform={`rotate(45 ${x} ${y})`}
      />
    );
  if (status === 'crit') return <rect className={cls} x={x - 5} y={y - 5} width={10} height={10} />;
  if (status === 'off') return <circle className={`${cls} app-map-ring`} cx={x} cy={y} r={5} />;
  return <circle className={cls} cx={x} cy={y} r={6} />;
}

function MapWidget({ servers }: { servers: readonly ServerSummary[] }): ReactElement {
  const t = useT(widgetDict);
  const home = servers.filter((s) => s.network !== 'cloud' && s.network !== 'vps');
  const cloud = servers.filter((s) => s.network === 'cloud' || s.network === 'vps');
  const W = 560;
  const row = (
    list: readonly ServerSummary[],
    from: number,
    to: number,
  ): { s: ServerSummary; x: number }[] =>
    list.map((s, i) => ({ s, x: from + ((to - from) * (i + 1)) / (list.length + 1) }));
  const homeRow = row(home, 0, cloud.length ? W * 0.66 : W);
  const cloudRow = row(cloud, W * 0.62, W);
  return (
    <svg className="app-w-map" viewBox={`0 0 ${W} 250`} role="img" aria-label={t('map')}>
      <circle className="app-map-mark app-map-ok" cx={W / 2} cy={22} r={6} />
      <text className="app-map-label" x={W / 2 + 12} y={26}>
        {t('internet')}
      </text>
      {homeRow.length ? (
        <>
          <path className="app-map-line" d={`M${W / 2} 28 L${W * 0.33} 104`} />
          <circle className="app-map-mark app-map-ok" cx={W * 0.33} cy={110} r={5} />
          <text className="app-map-label" x={W * 0.33 + 10} y={114}>
            {t('homeNet')}
          </text>
        </>
      ) : null}
      {homeRow.map(({ s, x }) => (
        <g key={s.id}>
          <path className="app-map-line" d={`M${W * 0.33} 115 L${x} 196`} />
          <Shape x={x} y={202} status={shownStatus(s)} />
          <text className="app-map-label" x={x} y={224} textAnchor="middle">
            {s.name}
          </text>
          <text className="app-map-tag" x={x} y={238} textAnchor="middle">
            {STATUS_TAG[shownStatus(s)]}
          </text>
        </g>
      ))}
      {cloudRow.map(({ s, x }) => (
        <g key={s.id}>
          <path
            className="app-map-line app-map-tunnel"
            d={`M${W / 2} 28 C ${x} 30, ${x} 70, ${x} 104`}
          />
          <Shape x={x} y={110} status={shownStatus(s)} />
          <text className="app-map-label" x={x} y={132} textAnchor="middle">
            {s.name}
          </text>
          <text className="app-map-tag" x={x} y={146} textAnchor="middle">
            {STATUS_TAG[shownStatus(s)]}
          </text>
        </g>
      ))}
    </svg>
  );
}

function RackWidget({ servers }: { servers: readonly ServerSummary[] }): ReactElement {
  const t = useT(widgetDict);
  return (
    <ul className="app-w-rack">
      {servers.map((s) => {
        const st = shownStatus(s);
        const busy = s.connected && (s.cpu ?? 0) >= 5;
        return (
          <li key={s.id} className="app-w-unit">
            <span className="app-w-unit-name">{s.name}</span>
            <span className={`app-led app-led-${st}`} aria-hidden={true} />
            <span className={`app-led${busy ? ' app-led-act' : ''}`} aria-hidden={true} />
            <span className="app-w-unit-tag">{STATUS_TAG[st]}</span>
            <span className="app-w-unit-val">
              {s.connected ? t('cpu', { v: formatPercent(s.cpu) }) : '–'}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

import { PRODUCT_NAME } from '@hz/shared';
import type { WallState } from '@hz/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Button, Metric, StatusDot, Tile, cx } from '@hz/ui';
import { BrandMark } from '../../components/Brand.js';
import { WallDoor } from './WallDoor.js';
import { isApiError } from '../../lib/api.js';
import { authStateKey, fetchAuthState } from '../../lib/auth.js';
import { briefingStatusLabel } from '../../lib/briefing.js';
import { formatTime } from '../../lib/format.js';
import { forceTheme } from '../../lib/theme.js';
import {
  fetchWallState,
  hasTokenParam,
  sortWallTiles,
  startWallSession,
  wallStateKey,
  wallTokenFrom,
} from '../../lib/wall.js';
import { WallPrinters } from './WallPrinters.js';
import { setInstallLanguage } from '../../i18n/lang.js';
import { tr, useT } from '../../i18n/dict.js';
import { wallDict } from './i18n.js';

type Session = 'pending' | 'ready' | 'invalid';

/**
 * /wall (SPEC 12): read-only tablet view. No navigation, no admin data. A device link
 * /wall?t=<token> is swapped for the `hz_wall` cookie (one-time token) and the token
 * leaves the URL.
 */
export function WallPage(): ReactElement {
  const t = useT(wallDict);
  const location = useLocation();
  const navigate = useNavigate();
  const [session, setSession] = useState<Session>(() =>
    !hasTokenParam(location.search)
      ? 'ready'
      : wallTokenFrom(location.search)
        ? 'pending'
        : 'invalid',
  );
  const started = useRef(false);

  useEffect(() => {
    forceTheme('wall');
    const prevTitle = document.title;
    document.title = tr(wallDict)('docTitle', { product: PRODUCT_NAME });
    return () => {
      forceTheme(null);
      document.title = prevTitle;
    };
  }, []);

  useEffect(() => {
    if (started.current || !hasTokenParam(location.search)) return;
    started.current = true;
    const token = wallTokenFrom(location.search);
    // The token leaves the address bar (and history) before anything else happens.
    void navigate('/wall', { replace: true });
    if (!token) return;
    // A failed exchange (link already used) is not the end: a kiosk reloading its start
    // URL still has the cookie, so GET /api/wall/state decides (401 -> not connected).
    startWallSession(token).then(
      () => setSession('ready'),
      () => setSession('ready'),
    );
  }, [location.search, navigate]);

  const state = useQuery({
    queryKey: wallStateKey,
    queryFn: ({ signal }) => fetchWallState(signal),
    enabled: session === 'ready',
    refetchInterval: (q) => (isApiError(q.state.error, 'unauthorized') ? false : 15_000),
    refetchIntervalInBackground: true,
    retry: (n, err) => !isApiError(err, 'unauthorized') && n < 2,
  });

  const unauthorized = session === 'invalid' || isApiError(state.error, 'unauthorized');
  const data = state.data;
  // M42: the tablet has no admin session, so the installation's language comes with the
  // wall state (the device's own choice still wins, see i18n/lang.ts).
  // A tablet that is not (or no longer) connected has no wall state; it asks the public
  // auth state for the language only then (a connected tablet talks to /api/wall/* only).
  const publicState = useQuery({
    queryKey: authStateKey,
    queryFn: ({ signal }) => fetchAuthState(signal),
    enabled: unauthorized,
    staleTime: 60_000,
  });
  const language = data?.language ?? (unauthorized ? publicState.data?.ui?.language : undefined);
  useEffect(() => {
    if (language) setInstallLanguage(language);
  }, [language]);

  return (
    <div className={cx('app-wall', data?.night && 'app-wall-night')} data-testid="wall">
      <header className="app-wall-top">
        {unauthorized ? (
          <h1 className="app-wall-sentence">{t('notConnected')}</h1>
        ) : data ? (
          <div>
            <h1
              className={cx(
                'app-wall-sentence',
                data.tiles.some((x) => x.tone === 'crit') && 'app-wall-crit',
              )}
            >
              {data.sentence}
            </h1>
            {data.briefing ? (
              <p className="app-wall-briefing" data-testid="wall-briefing">
                <StatusDot
                  status={data.briefing.tone}
                  label={briefingStatusLabel(data.briefing.tone)}
                />
                <span className="app-wall-briefing-label">{data.briefing.label}</span>
                <span>{data.briefing.sentence}</span>
              </p>
            ) : null}
          </div>
        ) : (
          <h1 className="app-wall-sentence">{t('connecting')}</h1>
        )}
        <WallControls updatedAt={data?.updatedAt ?? null} stale={state.isError && !!data} />
      </header>

      <main className="app-wall-main">
        {unauthorized ? (
          <div className="app-wall-note">
            <BrandMark />
            <p className="app-text">{t('invalidLink')}</p>
          </div>
        ) : data ? (
          <WallBoard state={data} />
        ) : state.isError ? (
          <p className="app-text" role="status">
            {t('unreachable')}
          </p>
        ) : null}
      </main>
    </div>
  );
}

function WallBoard({ state }: { state: WallState }): ReactElement {
  const tt = useT(wallDict);
  const tiles = sortWallTiles(state.tiles);
  return (
    <>
      {/* Only with the door module on: a plain wall asks nothing beyond its state. */}
      {state.door ? <WallDoor /> : null}
      <div className="app-wall-grid">
        {tiles.map((t) => (
          <Tile
            key={t.id}
            status={t.tone}
            className={cx('app-wall-tile', t.tone === 'warn' && 'app-wall-warn')}
          >
            <div data-testid="wall-tile" data-tile={t.id} data-tone={t.tone}>
              <Metric
                size="wall"
                label={t.label}
                value={t.value}
                unit={t.unit ?? undefined}
                hint={t.hint ?? undefined}
              />
            </div>
          </Tile>
        ))}
      </div>
      <WallPrinters />
      {state.alerts.length ? (
        <ul className="app-wall-alerts" aria-label={tt('openAlerts')}>
          {state.alerts.map((a, i) => (
            <li
              key={`${a.openedAt}-${i}`}
              className={cx('app-wall-alert', a.level === 'crit' && 'app-wall-crit')}
            >
              <span className="app-wall-alert-time">{formatTime(new Date(a.openedAt))}</span>
              <StatusDot status={a.level} />
              <span>{a.title}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function WallControls({
  updatedAt,
  stale,
}: {
  updatedAt: string | null;
  stale: boolean;
}): ReactElement {
  const t = useT(wallDict);
  const [full, setFull] = useState(() => !!document.fullscreenElement);
  useEffect(() => {
    const on = (): void => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', on);
    return () => document.removeEventListener('fullscreenchange', on);
  }, []);
  const canFull = typeof document.documentElement.requestFullscreen === 'function';
  return (
    <div className="app-wall-meta">
      {updatedAt ? (
        <span className="app-wall-time">
          {stale
            ? t('asOf', { time: formatTime(new Date(updatedAt)) })
            : t('updated', { time: formatTime(new Date(updatedAt)) })}
        </span>
      ) : null}
      {canFull && !full ? (
        <Button
          size="sm"
          onClick={() => void document.documentElement.requestFullscreen().catch(() => undefined)}
        >
          {t('fullscreen')}
        </Button>
      ) : null}
    </div>
  );
}

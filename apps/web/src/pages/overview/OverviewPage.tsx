import { useQuery } from '@tanstack/react-query';
import { Fragment, type ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { Alert, Button } from '@hz/ui';
import { openCrit } from '../../lib/alerts.js';
import { PROBLEMS_PATH, withServer } from '../../lib/comfort.js';
import { checkMatchesServer } from '../../lib/checks.js';
import {
  useActiveAlerts,
  useChecks,
  useContainers,
  useGames,
  useGithubSettings,
  useRepos,
  useServerFilter,
  useServers,
} from '../../lib/data.js';
import { formatWhen } from '../../lib/format.js';
import { repoOnServer } from '../../lib/github.js';
import { isHaConfigured } from '../../lib/ha.js';
import { useHaView } from '../../lib/haActions.js';
import { useLiveTopic } from '../../lib/live.js';
import { isNetworkOn } from '../../lib/modules.js';
import { internetState, useNetworkView } from '../../lib/network.js';
import { StorageOverviewTile } from '../storage/StorageOverviewTile.js';
import { useModules } from '../../lib/useModules.js';
import { ALL_SERVERS } from '../../lib/servers.js';
import { consumersOf, fetchTopConsumers, topConsumersKey } from '../../lib/throttle.js';
import { ContainersTile } from '../containers/ContainersTile.js';
import { DoorRingAlert } from '../door/DoorRingAlert.js';
import { GamesTile } from '../games/GamesTile.js';
import { GithubTile } from '../github/GithubTile.js';
import { HomeTile } from '../home/HomeTile.js';
import { HeimnetzTile } from '../network/HeimnetzTile.js';
import { NoServers, ServerListTile } from '../servers/ServerListTile.js';
import { TopConsumersTile } from '../throttle/TopConsumersTile.js';
import { ChecksTile } from '../websites/ChecksTile.js';
import { NewDevicesTile } from '../comfort/NewDevicesTile.js';
import { BriefingTile } from './BriefingTile.js';
import { WidgetBoard } from './WidgetBoard.js';
import { useT } from '../../i18n/dict.js';
import { useStartLayout } from '../../lib/appearance.js';
import { overviewDict } from './i18n.js';
import { layoutOrder, type OverviewSection } from './layout.js';

const MAX_ALERTS = 3;

/**
 * Overview after design/reference/previews/Dashboard.html: Statussatz (shell header),
 * the M35 briefing (whole hub only), open crit alerts, ServerList over the full width, "Wer frisst gerade?" (M10) under it
 * because it explains the server load, then the pairs (SPEC 4):
 * Gameserver/Websites and GitHub/Container, then "Heimnetz" (M14, FRITZ!Box/DNS-Filter;
 * above the server list while the internet is down) and "Wohnung" when HA is set up.
 * Tiles of switched-off modules (Einstellungen → Module) are left out.
 */
export function OverviewPage(): ReactElement | null {
  const servers = useServers();
  const alerts = useActiveAlerts();
  useLiveTopic('containers');
  const containers = useContainers();
  useLiveTopic('checks');
  const checks = useChecks();
  const modules = useModules();
  useLiveTopic(modules.github ? 'github' : null);
  useLiveTopic(modules.games ? 'games' : null);
  const gamesQuery = useGames(modules.games);
  const reposQuery = useRepos(modules.github);
  const github = useGithubSettings(modules.github);
  useLiveTopic(modules.homeassistant ? 'ha' : null);
  const haQuery = useHaView(modules.homeassistant);
  // Cached data of a module switched off meanwhile is not shown.
  const games = { data: modules.games ? gamesQuery.data : undefined };
  const repos = { data: modules.github ? reposQuery.data : undefined };
  const ha = { view: modules.homeassistant ? haQuery.view : undefined };
  const net = useNetworkView(modules, isNetworkOn(modules));
  const [filter] = useServerFilter();
  const navigate = useNavigate();
  const t = useT(overviewDict);
  const layout = useStartLayout();
  const one = filter !== ALL_SERVERS ? filter : undefined;
  // No live topic: polled while the overview is open.
  const top = useQuery({
    queryKey: [...topConsumersKey, one ?? 'all'],
    queryFn: ({ signal }) => fetchTopConsumers(one, signal),
    refetchInterval: 15_000,
  });

  if (!servers.data) return null;
  if (servers.data.length === 0)
    return (
      <>
        {modules.door ? <DoorRingAlert /> : null}
        <NoServers />
      </>
    );

  const list = one ? servers.data.filter((s) => s.id === one) : servers.data;
  const crit = openCrit(alerts.data ?? [], one);
  const shown = crit.slice(0, MAX_ALERTS);
  const more = crit.length - shown.length;
  // Heimnetz only for the whole hub, once FRITZ!Box or DNS-Filter is set up.
  const heimnetz =
    !one && (net.fritzReady || net.dnsReady) ? (
      <HeimnetzTile
        fritz={net.fritzData}
        dns={net.dnsData}
        fritzOn={net.fritzReady}
        dnsOn={net.dnsReady}
      />
    ) : null;
  const internetDown = !!net.fritzData && internetState(net.fritzData) === 'down';

  const blocks: Record<OverviewSection, ReactElement | null> = {
    // M35: briefing first, for the whole hub (not filtered by the server switch).
    briefing: !one ? <BriefingTile /> : null,
    // M39: "Was ist kaputt?" for the hub or the chosen server, new devices for the hub.
    problems: (
      <div className="app-actions">
        <Link
          className="hz-btn hz-btn-secondary hz-btn-sm"
          to={withServer(PROBLEMS_PATH, one)}
          data-testid="problems-button"
        >
          {t('whatsBroken')}
        </Link>
      </div>
    ),
    newDevices: !one ? <NewDevicesTile /> : null,
    alerts: shown.length ? (
      <div className="app-stack" aria-label={t('openProblems')}>
        {shown.map((a) => (
          <Alert
            key={a.id}
            tone="crit"
            time={formatWhen(new Date(a.openedAt))}
            title={a.title}
            action={
              <Button
                size="sm"
                onClick={() => void navigate(a.serverId ? `/servers/${a.serverId}` : '/alerts')}
              >
                {t('view')}
              </Button>
            }
          >
            {a.body}
          </Alert>
        ))}
        {more > 0 ? (
          <Link className="app-more" to="/alerts">
            {t('more', { n: more })}
          </Link>
        ) : null}
      </div>
    ) : null,
    internetDown:
      heimnetz && internetDown ? <div className="hz-grid app-grid">{heimnetz}</div> : null,
    // Design "Mix": widgets for the whole hub; with one server chosen its details matter more.
    widgets: !one ? (
      <WidgetBoard
        servers={servers.data}
        games={games.data}
        checks={checks.data}
        containers={containers.data}
        alerts={(alerts.data ?? []).filter((a) => a.state === 'open')}
      />
    ) : null,
    servers: <ServerListTile servers={list} active={one} />,
    top: top.data ? (
      <div className="hz-grid app-grid">
        <TopConsumersTile data={consumersOf(top.data, one)} error={top.error} />
      </div>
    ) : null,
    storage: modules.storage ? <StorageOverviewTile serverId={one} /> : null,
    gamesChecks:
      games.data || checks.data ? (
        <div className="hz-grid app-grid">
          {games.data ? (
            <GamesTile
              games={one ? games.data.filter((g) => g.serverId === one) : games.data}
              serverId={one}
            />
          ) : null}
          {checks.data ? (
            <ChecksTile
              checks={one ? checks.data.filter((c) => checkMatchesServer(c, one)) : checks.data}
              servers={servers.data}
              serverId={one}
            />
          ) : null}
        </div>
      ) : null,
    githubContainers:
      repos.data || containers.data ? (
        <div className="hz-grid app-grid">
          {repos.data ? (
            <GithubTile
              repos={one ? repos.data.filter((r) => repoOnServer(r, one)) : repos.data}
              settings={github.data}
            />
          ) : null}
          {containers.data ? (
            <ContainersTile
              containers={one ? containers.data.filter((c) => c.serverId === one) : containers.data}
              serverId={one}
            />
          ) : null}
        </div>
      ) : null,
    network: heimnetz && !internetDown ? <div className="hz-grid app-grid">{heimnetz}</div> : null,
    home:
      !one && ha.view && isHaConfigured(ha.view) ? (
        <div className="hz-grid app-grid">
          <HomeTile state={ha.view} />
        </div>
      ) : null,
  };

  return (
    <>
      {modules.door ? <DoorRingAlert /> : null}
      {/* M42: the start page preset of the wizard decides the order. */}
      {layoutOrder(layout).map((id) =>
        blocks[id] ? <Fragment key={id}>{blocks[id]}</Fragment> : null,
      )}
    </>
  );
}

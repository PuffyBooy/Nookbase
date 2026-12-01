import type {
  Alert,
  DomainsResponse,
  InstalledApp,
  SelfhealResponse,
  SpeedtestResponse,
  TasksResponse,
  CheckSummary,
  ContainerSummary,
  DnsFilterStatus,
  FritzStatus,
  GameSummary,
  HaState,
  Modules,
  RepoSummary,
  ServerSummary,
} from '@hz/shared';
import { appsSentence } from '../lib/apps.js';
import { domainsSentence } from '../lib/domains.js';
import { selfhealSentence } from '../lib/selfheal.js';
import { speedtestSentence } from '../lib/speedtest.js';
import { tasksSentence } from '../lib/tasks.js';
import { checkMatchesServer, checkSentence, checksSentence, KIND_LABEL } from '../lib/checks.js';
import { containerSentence, containerStateText } from '../lib/containers.js';
import { formatTime, plural } from '../lib/format.js';
import { gameSentence, gamesSentence, isGameRunning, playersOnline } from '../lib/games.js';
import { STATUS_TEXT, groupByRoom, haSentence } from '../lib/ha.js';
import { githubSentence, repoOnServer, repoSentence } from '../lib/github.js';
import type { LiveState } from '../lib/live.js';
import {
  anyModuleOn,
  isModuleOn,
  isNetworkOn,
  moduleLabel,
  moduleLabels,
  modulePage,
  modulesOfPath,
} from '../lib/modules.js';
import { networkSentence, networkSub } from '../lib/network.js';
import { proxmoxSentence, PROXMOX_REFRESH_MS, type ProxmoxGuests } from '../lib/proxmox.js';
import {
  ALL_SERVERS,
  serverSentence,
  statusSentence,
  type StatusSentence,
} from '../lib/servers.js';
import { navItems, settingsItem } from '../nav.js';
import { tr } from '../i18n/dict.js';
import { navDict } from '../i18n/shell.js';
import { overviewDict } from '../pages/overview/i18n.js';
import { pageMetaDict } from './i18n.js';
import { gameAccountsDict, gameFriendCreateDict, gameFriendsDict } from '../pages/games/i18n.js';

const ov = tr(overviewDict);
const t = tr(pageMetaDict);
const nav = tr(navDict);
const fr = tr(gameFriendsDict);
const frc = tr(gameFriendCreateDict);
const acc = tr(gameAccountsDict);

export interface PageMeta {
  /** Statussatz in the display style. Problems first. */
  title: StatusSentence;
  sub: string;
  /** Pages that can be filtered by server show the ServerSwitch. */
  serverSwitch: boolean;
}

export interface PageData {
  servers?: ServerSummary[] | undefined;
  alerts?: Alert[] | undefined;
  /** Only read on the container pages. */
  containers?: ContainerSummary[] | undefined;
  /** Only read on the websites pages. */
  checks?: CheckSummary[] | undefined;
  /** Only read on the GitHub pages. */
  repos?: RepoSummary[] | undefined;
  /** Only read on the game server pages. */
  games?: GameSummary[] | undefined;
  /** Only read on the Wohnung page. */
  ha?: HaState | undefined;
  /** Only read on /vms. */
  proxmox?: ProxmoxGuests | undefined;
  /** Only read on /network. */
  fritz?: FritzStatus | undefined;
  dns?: DnsFilterStatus | undefined;
  /** Server filter from the ServerSwitch, or the id of the detail page. */
  filter?: string | undefined;
  live?: LiveState | undefined;
  /** Only read on /automation, /internet and /apps (M20/M21). */
  tasks?: TasksResponse | undefined;
  selfheal?: SelfhealResponse | undefined;
  speedtest?: SpeedtestResponse | undefined;
  domains?: DomainsResponse | undefined;
  apps?: InstalledApp[] | undefined;
  /** Optional modules; pages of switched-off ones get a fixed title. */
  modules?: Modules | undefined;
  /** Time of the last live message, for "aktualisiert 23:04". */
  updatedAt?: Date | null | undefined;
}

const plain = (rest: string): StatusSentence => ({ em: null, rest });

/** Mono line under the Statussatz: live state first. */
function liveSub(area: string, data: PageData, count?: string): string {
  const n = data.servers?.length ?? 0;
  const parts = [area, count ?? plural(n, ov('countOne'), ov('countMany'))];
  if (data.live === 'open') {
    parts.push(data.updatedAt ? ov('liveAt', { time: formatTime(data.updatedAt) }) : ov('live'));
  } else if (data.live === 'connecting') {
    parts.push(ov('connecting'));
  } else if (data.live === 'closed') {
    parts.push(ov('liveClosed'));
  }
  return parts.join(' · ');
}

export function serverDetailId(pathname: string): string | null {
  const m = /^\/servers\/([A-Za-z0-9_-]{1,64})\/?$/.exec(pathname);
  return m?.[1] ?? null;
}

export function containerLogsId(pathname: string): string | null {
  const m = /^\/containers\/([A-Za-z0-9_-]{8,64})\/logs\/?$/.exec(pathname);
  return m?.[1] ?? null;
}

export function checkDetailId(pathname: string): string | null {
  const m = /^\/websites\/([A-Za-z0-9_-]{8,64})\/?$/.exec(pathname);
  return m?.[1] ?? null;
}

export function repoDetailId(pathname: string): string | null {
  const m = /^\/github\/([A-Za-z0-9_-]{8,64})\/?$/.exec(pathname);
  return m?.[1] ?? null;
}

export function gameDetailId(pathname: string): string | null {
  const m = /^\/games\/([A-Za-z0-9_-]{8,64})\/?$/.exec(pathname);
  // Fixed sub pages of /games are no game ids ("accounts" has 8 letters, like an id).
  return m?.[1] && m[1] !== 'new' && m[1] !== 'accounts' ? m[1] : null;
}

/** Pages that read the game list in the shell header. */
export function needsGames(pathname: string): boolean {
  return pathname === '/games' || pathname === '/games/new' || gameDetailId(pathname) !== null;
}

/** M20/M21 pages whose Statussatz needs their module data in the shell header. */
export function needsModuleData(pathname: string): 'automation' | 'internet' | 'apps' | null {
  if (pathname === '/automation') return 'automation';
  if (pathname === '/internet') return 'internet';
  if (pathname === '/apps') return 'apps';
  return null;
}

/** Pages that read the Home Assistant state in the shell header. */
export function needsHa(pathname: string): boolean {
  return pathname === '/home';
}

/** Pages that read the Proxmox guests in the shell header. */
export function needsProxmox(pathname: string): boolean {
  return pathname === '/vms';
}

/** Pages that read FRITZ!Box and DNS filter in the shell header. */
export function needsNetwork(pathname: string): boolean {
  return pathname === '/network';
}

/** Pages that read the repo list in the shell header. */
export function needsRepos(pathname: string): boolean {
  return pathname === '/github' || repoDetailId(pathname) !== null;
}

/** Pages that read the check list in the shell header. */
export function needsChecks(pathname: string): boolean {
  return pathname === '/websites' || checkDetailId(pathname) !== null;
}

/** Pages that read the container list in the shell header. */
export function needsContainers(pathname: string): boolean {
  return pathname === '/containers' || containerLogsId(pathname) !== null;
}

export function pageMeta(pathname: string, data: PageData = {}): PageMeta {
  const servers = data.servers ?? [];
  const filtered =
    data.filter && data.filter !== ALL_SERVERS
      ? servers.find((s) => s.id === data.filter)
      : undefined;

  const mods = modulesOfPath(pathname);
  const mod = mods[0];
  if (mod && !anyModuleOn(data.modules, mods)) {
    const page = modulePage(mod);
    const names = moduleLabels(mods);
    return {
      title: plain(ov(mods.length > 1 ? 'moduleOffMany' : 'moduleOffOne', { names })),
      sub:
        mods.length > 1
          ? ov('moduleOffSubMany', { page, names: mods.map(moduleLabel).join(ov('or')) })
          : ov('moduleOffSubOne', { page }),
      serverSwitch: false,
    };
  }

  if (pathname === '/' || pathname === '/servers') {
    const area = pathname === '/' ? ov('overview') : ov('servers');
    if (data.servers === undefined) {
      return { title: plain(area), sub: ov('loading'), serverSwitch: true };
    }
    const title = filtered ? serverSentence(filtered) : statusSentence(servers, data.alerts);
    if (servers.length === 0 && pathname === '/servers') {
      return { title: plain(area), sub: ov('nothingConnected'), serverSwitch: true };
    }
    return { title, sub: liveSub(area, data), serverSwitch: true };
  }

  const detailId = serverDetailId(pathname);
  if (detailId) {
    const s = servers.find((x) => x.id === detailId);
    if (!s) return { title: plain(t('server')), sub: t('loading'), serverSwitch: true };
    return { title: serverSentence(s), sub: liveSub(t('server'), data), serverSwitch: true };
  }

  if (pathname === '/containers') {
    if (data.servers === undefined || data.containers === undefined) {
      return { title: plain(nav('containers')), sub: t('loading'), serverSwitch: true };
    }
    const list = filtered
      ? data.containers.filter((c) => c.serverId === filtered.id)
      : data.containers;
    return {
      title: containerSentence(list),
      sub: liveSub(nav('containers'), data),
      serverSwitch: true,
    };
  }

  if (pathname === '/containers/docker') {
    return {
      title: plain(t('dockerTitle')),
      sub: t('dockerSub'),
      serverSwitch: false,
    };
  }

  const logsId = containerLogsId(pathname);
  if (logsId) {
    const c = data.containers?.find((x) => x.id === logsId);
    if (!c) return { title: plain(t('logs')), sub: t('loading'), serverSwitch: false };
    return {
      title: containerStateText(c),
      sub: t('logsSub', { server: c.serverName, image: c.image }),
      serverSwitch: false,
    };
  }

  if (pathname === '/websites') {
    if (data.checks === undefined) {
      return { title: plain(nav('websites')), sub: t('loading'), serverSwitch: true };
    }
    const list = filtered
      ? data.checks.filter((c) => checkMatchesServer(c, filtered.id))
      : data.checks;
    return {
      title: checksSentence(list),
      sub: liveSub(nav('websites'), data, plural(list.length, t('checkOne'), t('checkMany'))),
      serverSwitch: true,
    };
  }

  const checkId = checkDetailId(pathname);
  if (checkId) {
    const c = data.checks?.find((x) => x.id === checkId);
    if (!c) return { title: plain(t('website')), sub: t('loading'), serverSwitch: false };
    const where =
      c.def.runFrom === 'core'
        ? t('fromCore')
        : t('fromAgent', { name: servers.find((s) => s.id === c.def.runFrom)?.name ?? 'Agent' });
    return {
      title: checkSentence(c),
      sub: t('websiteSub', { kind: KIND_LABEL[c.def.kind], where }),
      serverSwitch: false,
    };
  }

  if (pathname === '/github') {
    if (data.repos === undefined) {
      return { title: plain(nav('github')), sub: t('loading'), serverSwitch: true };
    }
    const list = filtered ? data.repos.filter((r) => repoOnServer(r, filtered.id)) : data.repos;
    return {
      title: githubSentence(list),
      sub: liveSub(nav('github'), data, plural(list.length, t('repoOne'), t('repoMany'))),
      serverSwitch: true,
    };
  }

  const repoId = repoDetailId(pathname);
  if (repoId) {
    const r = data.repos?.find((x) => x.id === repoId);
    if (!r) return { title: plain(t('repo')), sub: t('loading'), serverSwitch: false };
    return {
      title: repoSentence(r),
      sub: t('repoSub', {
        name: r.fullName,
        targets: plural(r.targets.length, t('targetOne'), t('targetMany')),
      }),
      serverSwitch: false,
    };
  }

  if (pathname === '/games') {
    if (data.games === undefined) {
      return { title: plain(nav('games')), sub: t('loading'), serverSwitch: true };
    }
    const list = filtered ? data.games.filter((g) => g.serverId === filtered.id) : data.games;
    const running = list.filter(isGameRunning);
    const players = playersOnline(running);
    return {
      title: gamesSentence(list),
      sub: liveSub(
        nav('games'),
        data,
        t('gamesCount', {
          running: running.length,
          players: plural(players, t('playerOne'), t('playerMany')),
        }),
      ),
      serverSwitch: true,
    };
  }

  if (pathname === '/games/new') {
    return {
      title: plain(t('newGame')),
      sub: t('newGameSub'),
      serverSwitch: false,
    };
  }

  if (pathname === '/games/friends') {
    return {
      title: plain(fr('title')),
      sub: frc('pageSub'),
      serverSwitch: false,
    };
  }

  if (pathname === '/games/accounts') {
    return {
      title: plain(acc('title')),
      sub: acc('pageSub'),
      serverSwitch: false,
    };
  }

  const gameId = gameDetailId(pathname);
  if (gameId) {
    const g = data.games?.find((x) => x.id === gameId);
    if (!g) return { title: plain(nav('games')), sub: t('loading'), serverSwitch: false };
    return {
      title: gameSentence(g),
      sub: t('gameSub', {
        game: `${g.game}${g.version ? ` ${g.version}` : ''}`,
        server: g.serverName,
      }),
      serverSwitch: false,
    };
  }

  if (pathname === '/home') {
    if (data.ha === undefined)
      return { title: plain(nav('home')), sub: t('loading'), serverSwitch: false };
    const rooms = groupByRoom(data.ha).length;
    const parts = [nav('home'), t('haStatus', { status: STATUS_TEXT[data.ha.status] })];
    if (data.ha.status !== 'off') parts.push(plural(rooms, t('roomOne'), t('roomMany')));
    if (data.ha.status === 'connected')
      parts.push(ov('liveAt', { time: formatTime(new Date(data.ha.updatedAt)) }));
    return { title: haSentence(data.ha), sub: parts.join(' · '), serverSwitch: false };
  }

  if (pathname === '/vms') {
    if (data.proxmox === undefined)
      return { title: plain(nav('vms')), sub: t('vmsSub'), serverSwitch: false };
    const guests = data.proxmox.guests.filter((g) => !g.template).length;
    const parts = [
      nav('vms'),
      plural(data.proxmox.nodes.length, t('nodeOne'), t('nodeMany')),
      plural(guests, t('guestOne'), t('guestMany')),
      t('refreshEvery', { s: PROXMOX_REFRESH_MS / 1000 }),
    ];
    return { title: proxmoxSentence(data.proxmox), sub: parts.join(' · '), serverSwitch: false };
  }

  if (pathname === '/network') {
    if (!isNetworkOn(data.modules)) {
      return {
        title: plain(t('networkOff')),
        sub: t('networkOffSub'),
        serverSwitch: false,
      };
    }
    const net = {
      fritz: data.fritz,
      dns: data.dns,
      fritzOn: isModuleOn(data.modules, 'fritzbox'),
      dnsOn: isModuleOn(data.modules, 'dnsfilter'),
    };
    return { title: networkSentence(net), sub: networkSub(net), serverSwitch: false };
  }

  if (pathname === '/automation') {
    const on = (m: 'tasks' | 'selfheal'): boolean => data.modules?.[m] ?? true;
    const ts = on('tasks') && data.tasks ? tasksSentence(data.tasks.tasks) : null;
    const sh = on('selfheal') && data.selfheal ? selfhealSentence(data.selfheal) : null;
    if (!ts && !sh)
      return { title: plain(nav('automation')), sub: t('loading'), serverSwitch: false };
    const parts = [nav('automation')];
    if (data.tasks && on('tasks'))
      parts.push(plural(data.tasks.tasks.length, t('taskOne'), t('taskMany')));
    parts.push(on('selfheal') ? t('selfhealOn') : t('selfhealOff'));
    const title = sh?.em ? sh : ts?.em ? ts : (ts ?? sh ?? plain(nav('automation')));
    return { title, sub: parts.join(' · '), serverSwitch: false };
  }
  if (pathname === '/internet') {
    const on = (m: 'speedtest' | 'domains'): boolean => data.modules?.[m] ?? true;
    const now = data.updatedAt ?? new Date();
    const dn = on('domains') && data.domains ? domainsSentence(data.domains, now) : null;
    const sp = on('speedtest') && data.speedtest ? speedtestSentence(data.speedtest) : null;
    if (!dn && !sp)
      return { title: plain(nav('internet')), sub: t('loading'), serverSwitch: false };
    const parts = [nav('internet')];
    if (data.speedtest && on('speedtest')) {
      parts.push(
        t('in7Days', {
          count: plural(data.speedtest.summary.count, t('measurementOne'), t('measurementMany')),
        }),
      );
    }
    if (data.domains && on('domains')) {
      parts.push(plural(data.domains.records.length, t('dnsOne'), t('dnsMany')));
      parts.push(plural(data.domains.certificates.length, t('certOne'), t('certMany')));
    }
    const title = dn?.em ? dn : sp?.em ? sp : (sp ?? dn ?? plain(nav('internet')));
    return { title, sub: parts.join(' · '), serverSwitch: false };
  }
  if (pathname === '/apps') {
    if (data.apps === undefined)
      return { title: plain(nav('apps')), sub: t('loading'), serverSwitch: false };
    const servers = new Set(data.apps.map((a) => a.serverId)).size;
    return {
      title: appsSentence(data.apps),
      sub: t('appsSub', {
        apps: plural(data.apps.length, t('appOne'), t('appMany')),
        servers: plural(servers, t('serverOne'), t('serverMany')),
      }),
      serverSwitch: false,
    };
  }

  if (pathname === settingsItem.href) {
    return { title: plain(ov('settings')), sub: ov('settingsSub'), serverSwitch: false };
  }
  if (pathname === '/console') {
    if (data.servers === undefined)
      return { title: plain(nav('console')), sub: t('loading'), serverSwitch: false };
    const ready = data.servers.filter((s) => s.allowTerminal && s.connected).length;
    const total = data.servers.length;
    return {
      title: ready
        ? plain(
            t('consoleReady', {
              ready,
              total: plural(total, t('serverOne'), t('serverMany')),
            }),
          )
        : plain(t('consoleNone')),
      sub: t('consoleSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/logs') {
    return {
      title: plain(nav('logs')),
      sub: t('logsearchSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/printer') {
    return {
      title: plain(nav('printer')),
      sub: t('printerSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/cloud') {
    return {
      title: plain(nav('cloud')),
      sub: t('cloudSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/rack') {
    return {
      title: plain(nav('rack')),
      sub: t('rackSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/map') {
    return {
      title: plain(nav('map')),
      sub: t('mapSub'),
      serverSwitch: false,
    };
  }
  // M39 Komfort.
  if (pathname === '/problems') {
    return {
      title: plain(t('problems')),
      sub: t('problemsSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/cleanup') {
    return {
      title: plain(t('cleanup')),
      sub: t('cleanupSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/update-assistant') {
    return {
      title: plain(t('updateAssistant')),
      sub: t('updateAssistantSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/finance') {
    return {
      title: plain(nav('finance')),
      sub: t('financeSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/projects' || pathname.startsWith('/projects/')) {
    return {
      title: plain(nav('projects')),
      sub: t('projectsSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/files') {
    return {
      title: plain(nav('files')),
      sub: t('filesSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/door') {
    return {
      title: plain(nav('door')),
      sub: t('doorSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/switchbot') {
    return {
      title: plain(nav('switchbot')),
      sub: t('switchbotSub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/security') {
    return {
      title: plain(nav('security')),
      sub: t('securitySub'),
      serverSwitch: false,
    };
  }
  if (pathname === '/alerts') {
    const open = (data.alerts ?? []).filter(
      (a) => a.state === 'open' && (!filtered || a.serverId === filtered.id),
    ).length;
    const count = plural(open, t('openAlertOne'), t('openAlertMany'));
    return {
      title: open
        ? {
            em: filtered ? t('openAlertsOn', { alerts: count, name: filtered.name }) : count,
            rest: '',
          }
        : plain(filtered ? t('noOpenAlertsOn', { name: filtered.name }) : t('noOpenAlerts')),
      sub: t('alertsSub'),
      serverSwitch: true,
    };
  }
  const item = navItems.find((it) => it.href === pathname);
  if (item) return { title: plain(item.label), sub: t('noData'), serverSwitch: false };
  return { title: plain(t('notFound')), sub: pathname, serverSwitch: false };
}

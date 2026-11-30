import type { GameSummary } from '@hz/shared';
import { skipToken, useQuery } from '@tanstack/react-query';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { Button, StatusDot, Tile, cx } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { useGames, useServers, useTemplates } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatWhen } from '../../lib/format.js';
import { sleepModeText, sleepText } from '../../lib/gameFeatures.js';
import {
  gameEventsKey,
  gamePorts,
  portLabel,
  setupState,
  type GameEventBuffer,
} from '../../lib/games.js';
import { useLiveTopic } from '../../lib/live.js';
import { permsFor } from '../../lib/shares.js';
import { priorityText } from '../../lib/throttle.js';
import { isMigrationActive } from '../../lib/migrate.js';
import { useNow } from '../../lib/useNow.js';
import { BackupsTile } from './BackupsTile.js';
import { ConsoleTile } from './ConsoleTile.js';
import { DeleteGameDialog } from './DeleteGameDialog.js';
import { ForwardHint } from './ForwardHint.js';
import { GameTile } from './GameTile.js';
import { MigrateDialog } from './MigrateDialog.js';
import { MigrationTile, useMigration } from './MigrationTile.js';
import { GamePriorityTile } from '../throttle/PriorityTile.js';
import { PortsTile } from './PortsTile.js';
import { RelayTile } from './RelayTile.js';
import { ModsTile } from './ModsTile.js';
import { NotifyTile } from './NotifyTile.js';
import { SchedulesTile } from './SchedulesTile.js';
import { StatsTile } from './StatsTile.js';
import { WhitelistRequestsTile } from './WhitelistRequestsTile.js';
import { ShareAuditTile, ShareLinksTile } from './ShareLinksTile.js';
import { SetupTile } from './SetupTile.js';
import { GameSettingsTab } from './GameSettingsTab.js';
import { GameModpackTab } from './GameModpackTab.js';
import { GameSuggestionsTab } from './GameSuggestionsTab.js';
import { GameWishesTab } from './GameWishesTab.js';
import { GameWorldsTab } from './GameWorldsTab.js';
import { GameAutoscaleTab } from './GameAutoscaleTab.js';
import { useModules } from '../../lib/useModules.js';

const SETUP_PARAM = 'setup';
const TAB_PARAM = 'tab';
/** M24: tabs of the game detail (`?tab=`), overview without a parameter. */
const TABS = [
  { id: 'overview', label: 'Übersicht' },
  { id: 'einstellungen', label: 'Einstellungen' },
  { id: 'vorschlaege', label: 'Vorschläge' },
  { id: 'wuensche', label: 'Wünsche' },
  { id: 'modpack', label: 'Modpack' },
  // M27
  { id: 'welten', label: 'Welten' },
  { id: 'skalierung', label: 'Auto-Skalierung' },
] as const;
type TabId = (typeof TABS)[number]['id'];
type TabDef = (typeof TABS)[number];

/**
 * The modpack tab only where mods or plugins can be installed; worlds only where
 * the template supports several; auto scaling only with the cloud module.
 */
function tabsFor(
  game: Pick<GameSummary, 'modsKind'>,
  opts: { worlds: boolean; cloud: boolean },
): readonly TabDef[] {
  return TABS.filter(
    (t) =>
      (t.id !== 'modpack' || game.modsKind != null) &&
      (t.id !== 'welten' || opts.worlds) &&
      (t.id !== 'skalierung' || opts.cloud),
  );
}

const tabId = (id: TabId): string => `game-tab-${id}`;
const PANEL_ID = 'game-tab-panel';

/** WAI-ARIA tabs: one tab stop, arrow keys, Home and End move and select. */
function GameTabs({
  tabs,
  active,
  onChange,
}: {
  tabs: readonly TabDef[];
  active: TabId;
  onChange: (id: TabId) => void;
}): ReactElement {
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    const i = tabs.findIndex((t) => t.id === active);
    const next =
      e.key === 'ArrowRight'
        ? (i + 1) % tabs.length
        : e.key === 'ArrowLeft'
          ? (i - 1 + tabs.length) % tabs.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? tabs.length - 1
              : null;
    if (next === null) return;
    e.preventDefault();
    const t = tabs[next];
    if (!t) return;
    onChange(t.id);
    document.getElementById(tabId(t.id))?.focus();
  }
  return (
    <div className="hz-servers app-tabs" role="tablist" aria-label="Bereiche" onKeyDown={onKeyDown}>
      {tabs.map((t) => (
        <button
          key={t.id}
          id={tabId(t.id)}
          type="button"
          role="tab"
          aria-selected={t.id === active}
          aria-controls={PANEL_ID}
          tabIndex={t.id === active ? 0 : -1}
          className={cx('hz-server', t.id === active && 'hz-server-on')}
          onClick={() => onChange(t.id)}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

function TabPanel({ tab, children }: { tab: TabId; children: ReactNode }): ReactElement {
  return (
    <div role="tabpanel" id={PANEL_ID} aria-labelledby={tabId(tab)}>
      {children}
    </div>
  );
}

/** The command line, or the log box when the game has no RCON (read only). */
function focusConsole(input: HTMLInputElement | null, anchor: HTMLElement | null): void {
  const target = input ?? anchor?.querySelector<HTMLElement>('.hz-term-body') ?? null;
  target?.focus({ preventScroll: true });
}

/** /games/:id (SPEC 6.3): status, actions, setup progress, console (RCON + log), backups, settings. */
export function GameDetailPage(): ReactElement | null {
  useLiveTopic('games');
  const { id = '' } = useParams();
  const games = useGames();
  const game = games.data?.find((g) => g.id === id);

  if (games.isError && !games.data) return <FormError title={errorText(games.error)} />;
  if (!games.data) return null;
  if (!game) {
    return (
      <Tile title="Gameserver" icon="gamepad">
        <p className="app-empty">
          Diesen Gameserver gibt es nicht mehr. <Link to="/games">Zu allen Gameservern</Link>
        </p>
      </Tile>
    );
  }
  return <Detail game={game} />;
}

function Detail({ game }: { game: GameSummary }): ReactElement {
  useLiveTopic(`game:${game.id}`);
  const events = useQuery<GameEventBuffer>({
    queryKey: gameEventsKey(game.id),
    queryFn: skipToken,
  });
  const servers = useServers();
  const templates = useTemplates();
  const modules = useModules();
  const now = useNow(30_000);
  const [params, setParams] = useSearchParams();
  const { hash } = useLocation();
  const [deleting, setDeleting] = useState(false);
  const [moving, setMoving] = useState(false);
  const migration = useMigration(game.id);
  const migrating = isMigrationActive(migration.data);
  const consoleInput = useRef<HTMLInputElement>(null);
  const consoleAnchor = useRef<HTMLDivElement>(null);

  const list = events.data?.events ?? [];
  const state = setupState(list);
  const showSetup = params.get(SETUP_PARAM) === '1' || state === 'running' || state === 'error';
  const tabParam = params.get(TAB_PARAM);
  const tpl = templates.data?.find((t) => t.id === game.templateId);
  const tabs = tabsFor(game, { worlds: tpl?.worlds === true, cloud: modules.cloud });
  const tab: TabId =
    hash === '#konsole' ? 'overview' : (tabs.find((x) => x.id === tabParam)?.id ?? 'overview');
  const setTab = (id: TabId): void =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (id === 'overview') next.delete(TAB_PARAM);
        else next.set(TAB_PARAM, id);
        return next;
      },
      { replace: true },
    );
  const server = servers.data?.find((s) => s.id === game.serverId);
  const ports = gamePorts(game, tpl);

  useEffect(() => {
    if (hash !== '#konsole') return;
    consoleAnchor.current?.scrollIntoView({ block: 'start' });
    focusConsole(consoleInput.current, consoleAnchor.current);
  }, [hash]);

  const toConsole = (): void => {
    consoleAnchor.current?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    focusConsole(consoleInput.current, consoleAnchor.current);
  };

  const closeSetup = (): void =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.delete(SETUP_PARAM);
        return next;
      },
      { replace: true },
    );

  const dialogs = (
    <>
      {deleting ? <DeleteGameDialog game={game} onClose={() => setDeleting(false)} /> : null}
      {moving ? <MigrateDialog game={game} onClose={() => setMoving(false)} /> : null}
    </>
  );
  if (tab !== 'overview') {
    return (
      <>
        <GameTabs tabs={tabs} active={tab} onChange={setTab} />
        <TabPanel tab={tab}>
          {tab === 'einstellungen' ? (
            <GameSettingsTab game={game} tpl={tpl} />
          ) : tab === 'wuensche' ? (
            <GameWishesTab game={game} />
          ) : tab === 'modpack' ? (
            <GameModpackTab game={game} />
          ) : tab === 'welten' ? (
            <GameWorldsTab game={game} />
          ) : tab === 'skalierung' ? (
            <GameAutoscaleTab game={game} />
          ) : (
            <GameSuggestionsTab game={game} />
          )}
        </TabPanel>
        {dialogs}
      </>
    );
  }

  return (
    <>
      <GameTabs tabs={tabs} active={tab} onChange={setTab} />
      <TabPanel tab={tab}>
        <div className="hz-grid app-grid">
          {showSetup ? <SetupTile game={game} events={list} onClose={closeSetup} /> : null}
          <MigrationTile game={game} now={now} />
          <div className="hz-span-2 app-game">
            <GameTile game={game} onConsole={toConsole} />
          </div>
          <Tile title={game.name} icon="gamepad" span={2}>
            <dl className="app-kv">
              <dt>Status</dt>
              <dd>
                <StatusDot
                  status={game.status}
                  label={sleepText(game)}
                  className="app-status-auto"
                />
              </dd>
              <dt>Spiel</dt>
              <dd>
                {game.game}
                {game.version ? ` · ${game.version}` : ''}
              </dd>
              <dt>Server</dt>
              <dd>
                <Link to={`/servers/${game.serverId}`}>{game.serverName}</Link>
              </dd>
              <dt>Adresse</dt>
              <dd className="app-break">
                {game.address}
                {game.relay ? ` · über ${game.relay.ingressName}` : ''}
              </dd>
              <dt>Ports</dt>
              <dd>{ports.map((p) => portLabel(p.port, p.protocol, p.count)).join(' · ')}</dd>
              <dt>Priorität</dt>
              <dd>{priorityText(game)}</dd>
              <dt>Schlafmodus</dt>
              <dd>{sleepModeText(game, tpl?.wake ?? false)}</dd>
              <dt>Konsole</dt>
              <dd>{game.rcon ? 'RCON und Log' : 'nur Log (kein RCON)'}</dd>
              <dt>Letztes Backup</dt>
              <dd>
                {game.lastBackupAt
                  ? `${formatWhen(new Date(game.lastBackupAt), now)} · ${formatAgo(new Date(game.lastBackupAt), now)}`
                  : 'noch keins'}
              </dd>
              <dt>Angelegt</dt>
              <dd>{formatWhen(new Date(game.createdAt), now)}</dd>
            </dl>
          </Tile>
          <div className="hz-span-4 app-anchor" id="konsole" ref={consoleAnchor}>
            <ConsoleTile ref={consoleInput} game={game} events={list} />
          </div>
          {permsFor(game.templateId).includes('whitelist_request') ? (
            <WhitelistRequestsTile game={game} now={now} />
          ) : null}
          <StatsTile game={game} now={now} />
          <ShareLinksTile game={game} now={now} />
          <ShareAuditTile game={game} now={now} />
          <BackupsTile game={game} now={now} />
          <SchedulesTile game={game} now={now} />
          <NotifyTile game={game} now={now} />
          {game.modsKind ? <ModsTile game={game} kind={game.modsKind} /> : null}
          <GamePriorityTile game={game} />
          <PortsTile game={game} tpl={tpl} />
          <Tile title="Von außen erreichbar" icon="globe" span={2}>
            <ForwardHint ports={ports} server={server} relay={game.relay} />
          </Tile>
          <RelayTile game={game} />
          <Tile title="Umziehen" icon="server" span={2}>
            <p className="app-text">
              Zieht {game.name} mit Welt und Einstellungen auf einen anderen Server um. Am Ziel
              schlägt die Zentrale freie Ports vor.
            </p>
            <div className="hz-form-actions">
              <Button
                icon="server"
                disabled={migrating || game.status === 'busy'}
                onClick={() => setMoving(true)}
              >
                {migrating ? 'Umzug läuft …' : 'Umziehen …'}
              </Button>
            </div>
          </Tile>
          <Tile title="Löschen" icon="alert" span={2}>
            <p className="app-text">
              Entfernt Container und Ordner von {game.name} auf {game.serverName}. Die Welt wird
              vorher gesichert.
            </p>
            <div className="hz-form-actions">
              <Button variant="danger" onClick={() => setDeleting(true)}>
                {game.name} löschen
              </Button>
            </div>
          </Tile>
          {dialogs}
        </div>
      </TabPanel>
    </>
  );
}

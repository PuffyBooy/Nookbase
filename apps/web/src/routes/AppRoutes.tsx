import type { ModuleId } from '@hz/shared';
import { lazy, Suspense, type ComponentType, type ReactElement } from 'react';
import { Route, Routes } from 'react-router';
import { common } from '../i18n/common.js';
import { useT } from '../i18n/dict.js';
import { WIZARD_PATH } from '../lib/guard.js';
import { navModules } from '../lib/modules.js';
import { navItems } from '../nav.js';
import { AlertsPage } from '../pages/alerts/AlertsPage.js';
import { ContainerLogsPage } from '../pages/containers/ContainerLogsPage.js';
import { ContainersPage } from '../pages/containers/ContainersPage.js';
import { EmptyPage, NotFoundPage } from '../pages/empty/EmptyPage.js';
import { HomePage } from '../pages/home/HomePage.js';
import { LoginPage } from '../pages/login/LoginPage.js';
import { OverviewPage } from '../pages/overview/OverviewPage.js';
import { ServerDetailPage } from '../pages/servers/ServerDetailPage.js';
import { ServersPage } from '../pages/servers/ServersPage.js';
import { SetupPage } from '../pages/setup/SetupPage.js';
import { CheckDetailPage } from '../pages/websites/CheckDetailPage.js';
import { WebsitesPage } from '../pages/websites/WebsitesPage.js';
import { Shell } from '../shell/Shell.js';
import { AuthGate } from './AuthGate.js';
import { ModuleGate } from './ModuleGate.js';

/** Code-split page: `pick` names the export, so pages keep their named exports. */
function page<M>(load: () => Promise<M>, pick: (m: M) => ComponentType): ComponentType {
  return lazy(() => load().then((m) => ({ default: pick(m) })));
}

// Heavy or rarely used pages load on demand (bundle budget, docs/ROADMAP.md M9).
const ConsolePage = page(
  () => import('../pages/console/ConsolePage.js'),
  (m) => m.ConsolePage,
);
const DockerResourcesPage = page(
  () => import('../pages/containers/DockerResourcesPage.js'),
  (m) => m.DockerResourcesPage,
);
const StackPage = page(
  () => import('../pages/containers/StackPage.js'),
  (m) => m.StackPage,
);
const WallPage = page(
  () => import('../pages/wall/WallPage.js'),
  (m) => m.WallPage,
);
const SettingsPage = page(
  () => import('../pages/settings/SettingsPage.js'),
  (m) => m.SettingsPage,
);
const GithubPage = page(
  () => import('../pages/github/GithubPage.js'),
  (m) => m.GithubPage,
);
const RepoDetailPage = page(
  () => import('../pages/github/RepoDetailPage.js'),
  (m) => m.RepoDetailPage,
);
const PullsPage = page(
  () => import('../pages/github/PullsPage.js'),
  (m) => m.PullsPage,
);
const ActionsPage = page(
  () => import('../pages/github/ActionsPage.js'),
  (m) => m.ActionsPage,
);
const ReleasesPage = page(
  () => import('../pages/github/ReleasesPage.js'),
  (m) => m.ReleasesPage,
);
const GithubAutomationPage = page(
  () => import('../pages/github/GithubAutomationPage.js'),
  (m) => m.GithubAutomationPage,
);
const GamesPage = page(
  () => import('../pages/games/GamesPage.js'),
  (m) => m.GamesPage,
);
const GameCreatePage = page(
  () => import('../pages/games/GameCreatePage.js'),
  (m) => m.GameCreatePage,
);
const FriendsPage = page(
  () => import('../pages/games/FriendsPage.js'),
  (m) => m.FriendsPage,
);
const AccountsPage = page(
  () => import('../pages/games/AccountsPage.js'),
  (m) => m.AccountsPage,
);
const GameDetailPage = page(
  () => import('../pages/games/GameDetailPage.js'),
  (m) => m.GameDetailPage,
);
const AutomationPage = page(
  () => import('../pages/automation/AutomationPage.js'),
  (m) => m.AutomationPage,
);
const InternetPage = page(
  () => import('../pages/internet/InternetPage.js'),
  (m) => m.InternetPage,
);
const AppsPage = page(
  () => import('../pages/apps/AppsPage.js'),
  (m) => m.AppsPage,
);

const LogSearchPage = page(
  () => import('../pages/logsearch/LogSearchPage.js'),
  (m) => m.LogSearchPage,
);
const SecurityPage = page(
  () => import('../pages/security/SecurityPage.js'),
  (m) => m.SecurityPage,
);

/** Sicherheit shows while either of its modules is on. */
const SECURITY_MODULES: readonly ModuleId[] = ['vulnscan', 'fail2ban'];

const CloudPage = page(
  () => import('../pages/cloud/CloudPage.js'),
  (m) => m.CloudPage,
);
const MapPage = page(
  () => import('../pages/map/MapPage.js'),
  (m) => m.MapPage,
);
const RackPage = page(
  () => import('../pages/rack/RackPage.js'),
  (m) => m.RackPage,
);

const PrinterPage = page(
  () => import('../pages/printer/PrinterPage.js'),
  (m) => m.PrinterPage,
);

const SuggestionsPage = page(
  () => import('../pages/suggestions/SuggestionsPage.js'),
  (m) => m.SuggestionsPage,
);
const AskPage = page(
  () => import('../pages/suggestions/AskPage.js'),
  (m) => m.AskPage,
);
const FinancePage = page(
  () => import('../pages/finance/FinancePage.js'),
  (m) => m.FinancePage,
);

const FileRequestsPage = page(
  () => import('../pages/files/FileRequestsPage.js'),
  (m) => m.FileRequestsPage,
);

const DoorPage = page(
  () => import('../pages/door/DoorPage.js'),
  (m) => m.DoorPage,
);

const SwitchbotPage = page(
  () => import('../pages/switchbot/SwitchbotPage.js'),
  (m) => m.SwitchbotPage,
);

// M39 Komfort: reached from the overview, the server page and the palette (no nav entry).
const ProblemsPage = page(
  () => import('../pages/comfort/ProblemsPage.js'),
  (m) => m.ProblemsPage,
);
const CleanupPage = page(
  () => import('../pages/comfort/CleanupPage.js'),
  (m) => m.CleanupPage,
);
const UpdateAssistantPage = page(
  () => import('../pages/comfort/UpdateAssistantPage.js'),
  (m) => m.UpdateAssistantPage,
);
const ProjectsPage = page(
  () => import('../pages/projects/ProjectsPage.js'),
  (m) => m.ProjectsPage,
);

const ProjectPage = page(
  () => import('../pages/projects/ProjectPage.js'),
  (m) => m.ProjectPage,
);

const VmsPage = page(
  () => import('../pages/vms/VmsPage.js'),
  (m) => m.VmsPage,
);
// M42 setup wizard (first start, Einstellungen → Darstellung).
const WizardPage = page(
  () => import('../pages/welcome/WizardPage.js'),
  (m) => m.WizardPage,
);
const NetworkPage = page(
  () => import('../pages/network/NetworkPage.js'),
  (m) => m.NetworkPage,
);

function Loading(): ReactElement {
  const t = useT(common);
  return (
    <p className="app-empty" role="status">
      {t('loading')}
    </p>
  );
}

function L({ c: C }: { c: ComponentType }): ReactElement {
  return (
    <Suspense fallback={<Loading />}>
      <C />
    </Suspense>
  );
}

/**
 * Lazy page of an optional module: "Modul ausgeschaltet" while it is off. With a list
 * the page shows while any of them is on (Automatik, Internet).
 */
function G({ m, c }: { m: ModuleId | readonly ModuleId[]; c: ComponentType }): ReactElement {
  return (
    <ModuleGate module={m}>
      <L c={c} />
    </ModuleGate>
  );
}

const AUTOMATION = navModules('automation');
const INTERNET = navModules('internet');

/** Dev-only component gallery. Dead code in production builds. */
const DevUiPage = import.meta.env.DEV
  ? lazy(() => import('../pages/dev-ui/DevUiPage.js').then((m) => ({ default: m.DevUiPage })))
  : null;

/** Nav targets with their own page; the rest shows the empty placeholder. */
const BUILT = new Set([
  '/',
  '/servers',
  '/containers',
  '/vms',
  '/games',
  '/github',
  '/websites',
  '/network',
  '/home',
  '/alerts',
  '/console',
  '/apps',
  '/internet',
  '/automation',
  '/logs',
  '/security',
  '/cloud',
  '/printer',
  '/suggestions',
  '/finance',
  '/door',
  '/switchbot',
  '/projects',
  '/files',
]);

export function AppRoutes(): ReactElement {
  return (
    <Routes>
      {DevUiPage ? (
        <Route
          path="/dev/ui"
          element={
            <Suspense fallback={null}>
              <DevUiPage />
            </Suspense>
          }
        />
      ) : null}
      <Route
        path="/setup"
        element={
          // Own key: React would otherwise reuse this instance (and its "stuck" state) for
          // the next gate at the same place after the setup (M42 wizard redirect).
          <AuthGate key="setup" area="setup" sticky>
            <SetupPage />
          </AuthGate>
        }
      />
      {/* No AuthGate: the tablet has only the wall cookie, never an admin session. */}
      <Route
        path="/wall"
        element={
          <Suspense fallback={null}>
            <WallPage />
          </Suspense>
        }
      />
      <Route
        path="/login"
        element={
          <AuthGate area="login">
            <LoginPage />
          </AuthGate>
        }
      />
      <Route
        path={WIZARD_PATH}
        element={
          <AuthGate area="wizard">
            <L c={WizardPage} />
          </AuthGate>
        }
      />
      <Route
        element={
          <AuthGate area="protected">
            <Shell />
          </AuthGate>
        }
      >
        <Route index element={<OverviewPage />} />
        <Route path="servers" element={<ServersPage />} />
        <Route path="servers/:id" element={<ServerDetailPage />} />
        <Route path="containers" element={<ContainersPage />} />
        <Route path="containers/docker" element={<L c={DockerResourcesPage} />} />
        <Route path="containers/stacks/:serverId/:project" element={<L c={StackPage} />} />
        <Route path="containers/:id/logs" element={<ContainerLogsPage />} />
        <Route path="vms" element={<G m="proxmox" c={VmsPage} />} />
        <Route path="games" element={<G m="games" c={GamesPage} />} />
        <Route path="games/new" element={<G m="games" c={GameCreatePage} />} />
        <Route path="games/friends" element={<G m="games" c={FriendsPage} />} />
        <Route path="games/accounts" element={<G m="games" c={AccountsPage} />} />
        <Route path="games/:id" element={<G m="games" c={GameDetailPage} />} />
        <Route path="github" element={<G m="github" c={GithubPage} />} />
        <Route path="github/pulls" element={<G m="github" c={PullsPage} />} />
        <Route path="github/actions" element={<G m="github" c={ActionsPage} />} />
        <Route path="github/releases" element={<G m="github" c={ReleasesPage} />} />
        <Route path="github/automation" element={<G m="github" c={GithubAutomationPage} />} />
        <Route path="github/:id" element={<G m="github" c={RepoDetailPage} />} />
        <Route path="websites" element={<WebsitesPage />} />
        <Route path="websites/:id" element={<CheckDetailPage />} />
        {/* Gated inside: on while FRITZ!Box or DNS-Filter is on. */}
        <Route path="network" element={<L c={NetworkPage} />} />
        <Route
          path="home"
          element={
            <ModuleGate module="homeassistant">
              <HomePage />
            </ModuleGate>
          }
        />
        <Route path="alerts" element={<AlertsPage />} />
        <Route path="console" element={<L c={ConsolePage} />} />
        <Route path="apps" element={<G m="apps" c={AppsPage} />} />
        <Route path="internet" element={<G m={INTERNET} c={InternetPage} />} />
        <Route path="automation" element={<G m={AUTOMATION} c={AutomationPage} />} />
        <Route path="logs" element={<G m="logsearch" c={LogSearchPage} />} />
        <Route path="security" element={<G m={SECURITY_MODULES} c={SecurityPage} />} />
        <Route path="cloud" element={<G m="cloud" c={CloudPage} />} />
        <Route path="printer" element={<G m="printer" c={PrinterPage} />} />
        <Route path="suggestions" element={<L c={SuggestionsPage} />} />
        <Route path="suggestions/ask" element={<G m="ai" c={AskPage} />} />
        <Route path="map" element={<L c={MapPage} />} />
        <Route path="rack" element={<L c={RackPage} />} />
        <Route path="finance" element={<G m="finance" c={FinancePage} />} />
        <Route path="door" element={<G m="door" c={DoorPage} />} />
        <Route path="switchbot" element={<G m="switchbot" c={SwitchbotPage} />} />
        <Route path="problems" element={<L c={ProblemsPage} />} />
        <Route path="cleanup" element={<L c={CleanupPage} />} />
        <Route path="update-assistant" element={<L c={UpdateAssistantPage} />} />
        <Route path="projects" element={<G m="projects" c={ProjectsPage} />} />
        <Route path="projects/:id" element={<G m="projects" c={ProjectPage} />} />
        <Route path="files" element={<G m="filerequest" c={FileRequestsPage} />} />
        {navItems
          .filter((it) => it.href && !BUILT.has(it.href))
          .map((it) => (
            <Route key={it.id} path={it.href?.slice(1)} element={<EmptyPage />} />
          ))}
        <Route path="settings" element={<L c={SettingsPage} />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

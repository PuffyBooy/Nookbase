import type { FastifyBaseLogger, FastifyInstance, FastifyPluginAsync } from 'fastify';
import type { AgentHub } from './agents/hub.js';
import type { AlertService } from './alerts/service.js';
import type { CheckService } from './checks/service.js';
import type { Clock } from './clock.js';
import type { Config } from './config.js';
import type { ContainerService } from './containers/service.js';
import type { SecretBox } from './crypto.js';
import type { Db } from './db/index.js';
import type { GameService } from './games/service.js';
import type { HaService } from './homeassistant/service.js';
import type { Integrations } from './integrations/index.js';
import type { ModuleService } from './modules/service.js';
import type { Scheduler } from './scheduler.js';
import type { PortAuditService } from './servers/ports.js';
import type { ServerService } from './servers/service.js';
import type { ThrottleService } from './throttle/service.js';
import { setupApps, type AppsDeps, type AppsHandle } from './appstore/index.js';
import { setupDomains, type DomainsDeps, type DomainsHandle } from './domains/index.js';
import {
  setupPortForward,
  type PortForwardDeps,
  type PortForwardHandle,
} from './portforward/index.js';
import { setupFinance, type FinanceDeps, type FinanceHandle } from './finance/index.js';
import { setupSelfheal, type SelfhealDeps, type SelfhealHandle } from './selfheal/index.js';
import { setupSpeedtest, type SpeedtestDeps, type SpeedtestHandle } from './speedtest/index.js';
import { setupTasks, type TasksDeps, type TasksHandle } from './tasks/index.js';
import { setupPrinter, type PrinterHandle } from './printer/index.js';
import { setupProjects, type ProjectsFeatureDeps, type ProjectsHandle } from './projects/index.js';
import { setupOneClick, type OneClickFeatureDeps, type OneClickHandle } from './oneclick/index.js';
import { setupSwitchbot, type SwitchbotDeps, type SwitchbotHandle } from './switchbot/index.js';
import type { PushPayload } from '@hz/shared';

/**
 * M20/M21/M43 optional modules (tasks, selfheal, speedtest, domains, apps, finance). Each lives in
 * its own folder and exports setup<Name>(ctx, deps) -> handle. A handle owns its
 * module switch (ctx.modules.onChange), scheduler jobs and routes (registered with
 * prefix /api by registerFeatureRoutes). app.ts only calls setupFeatures and
 * registerFeatureRoutes, so the features never edit app.ts.
 */
export interface FeatureContext {
  config: Config;
  db: Db;
  box: SecretBox;
  now: Clock;
  log: FastifyBaseLogger;
  scheduler: Scheduler;
  hub: AgentHub;
  alerts: AlertService;
  servers: ServerService;
  containers: ContainerService;
  checks: CheckService;
  games: GameService;
  throttle: ThrottleService;
  ports: PortAuditService;
  modules: ModuleService;
  /** M14 integrations (M32 port forwarding uses the FRITZ!Box connection). */
  integrations: Integrations;
  /** M8 Home Assistant (M34 connects a one-click install to it). */
  ha?: HaService;
  /** Urgent phone push (PushService.sendUrgent), e.g. every SwitchBot unlock. */
  push?: { sendUrgent(payload: PushPayload): Promise<number> };
}

/** Common part of every handle. */
export interface FeatureHandle {
  /** Routes, registered with prefix /api after the auth guard. */
  routes?: FastifyPluginAsync;
  /** Resolves when running work (HTTP calls, RPCs) has finished (preClose). */
  idle(): Promise<void>;
  /** Stops timers and connections (preClose, after idle). */
  stop(): void;
}

/** Test hooks per feature (fake HTTP, short timers, template dirs). */
export interface FeatureDeps {
  tasks?: TasksDeps;
  selfheal?: SelfhealDeps;
  speedtest?: SpeedtestDeps;
  domains?: DomainsDeps;
  apps?: AppsDeps;
  portforward?: PortForwardDeps;
  finance?: FinanceDeps;
  projects?: ProjectsFeatureDeps;
  oneclick?: OneClickFeatureDeps;
  switchbot?: SwitchbotDeps;
}

export interface Features {
  tasks: TasksHandle;
  selfheal: SelfhealHandle;
  speedtest: SpeedtestHandle;
  domains: DomainsHandle;
  apps: AppsHandle;
  /** M30 3D-Drucker Bambu Lab. */
  printer: PrinterHandle;
  portforward: PortForwardHandle;
  finance: FinanceHandle;
  projects: ProjectsHandle;
  oneclick: OneClickHandle;
  switchbot: SwitchbotHandle;
}

export function setupFeatures(ctx: FeatureContext, deps: FeatureDeps = {}): Features {
  const child = (mod: string): FeatureContext => ({ ...ctx, log: ctx.log.child({ mod }) });
  const domains = setupDomains(child('domains'), deps.domains);
  const apps = setupApps(child('apps'), deps.apps);
  return {
    tasks: setupTasks(child('tasks'), deps.tasks),
    selfheal: setupSelfheal(child('selfheal'), deps.selfheal),
    speedtest: setupSpeedtest(child('speedtest'), deps.speedtest),
    domains,
    portforward: setupPortForward(child('portforward'), deps.portforward),
    apps,
    // M43: reads installed App-Store apps for the URL suggestions.
    finance: setupFinance(child('finance'), apps.service, deps.finance),
    printer: setupPrinter(child('printer')),
    // M28: DNS records and certificates of project domains through the domains module.
    projects: setupProjects(child('projects'), domains.service, deps.projects),
    // M34: one-click installs through the App-Store, connected to their integration.
    oneclick: setupOneClick(child('oneclick'), apps.service, deps.oneclick),
    switchbot: setupSwitchbot(child('switchbot'), deps.switchbot),
  };
}

function handles(f: Features): FeatureHandle[] {
  return [
    f.tasks,
    f.selfheal,
    f.speedtest,
    f.domains,
    f.apps,
    f.portforward,
    f.finance,
    f.projects,
    f.oneclick,
    f.printer,
    f.switchbot,
  ];
}

export async function registerFeatureRoutes(app: FastifyInstance, f: Features): Promise<void> {
  for (const h of handles(f)) if (h.routes) await app.register(h.routes, { prefix: '/api' });
}

export function featuresIdle(f: Features): Promise<unknown> {
  return Promise.all(handles(f).map((h) => h.idle()));
}

export function stopFeatures(f: Features): void {
  for (const h of handles(f)) h.stop();
}

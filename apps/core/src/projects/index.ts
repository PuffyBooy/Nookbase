import type { DomainService } from '../domains/service.js';
import type { FeatureContext, FeatureHandle } from '../features.js';
import { loadRuntimeTemplates, runtimeTemplatesDir } from './recipes.js';
import { projectRoutes } from './routes.js';
import { POLL_MS, PROXY_TICK_MS, ProjectService, type ProjectsDeps } from './service.js';

/**
 * M28 Projekte hosten (module `projects`, off by default, step-up to switch on).
 * Jobs run only while the module is on: commit polling every 5 min, domain/proxy
 * tick every minute. Uses the domains module (M20) for DNS records and certificates
 * when it is on; without it a project runs in the tailnet on its port.
 */

/** Test hooks (see FeatureDeps in ../features.ts). */
export interface ProjectsFeatureDeps extends Partial<Omit<ProjectsDeps, 'templates' | 'domains'>> {
  templatesDir?: string;
  pollMs?: number;
}

export interface ProjectsHandle extends FeatureHandle {
  service: ProjectService;
}

export function setupProjects(
  ctx: FeatureContext,
  domains: DomainService | null,
  deps: ProjectsFeatureDeps = {},
): ProjectsHandle {
  const templates = loadRuntimeTemplates(runtimeTemplatesDir(deps.templatesDir));
  const service = new ProjectService(ctx, {
    templates,
    domains,
    ...(deps.gateTickMs !== undefined ? { gateTickMs: deps.gateTickMs } : {}),
    ...(deps.workerGateMs !== undefined ? { workerGateMs: deps.workerGateMs } : {}),
    ...(deps.sleep !== undefined ? { sleep: deps.sleep } : {}),
    ...(deps.ci !== undefined ? { ci: deps.ci } : {}),
  });
  let unjobs: (() => void)[] = [];
  const startJobs = (): void => {
    if (unjobs.length > 0) return;
    unjobs = [
      ctx.scheduler.every('projects.poll', deps.pollMs ?? POLL_MS, () => service.poll()),
      ctx.scheduler.every('projects.proxy', PROXY_TICK_MS, () => service.tick(), { align: true }),
    ];
  };
  const stopJobs = (): void => {
    for (const fn of unjobs) fn();
    unjobs = [];
  };
  if (service.isEnabled()) startJobs();
  const offModules = ctx.modules.onChange((id, on) => {
    if (id !== 'projects') return;
    service.setEnabled(on);
    if (on) startJobs();
    else stopJobs();
  });
  return {
    service,
    routes: projectRoutes(service, ctx.now),
    idle: () => service.idle(),
    stop: () => {
      stopJobs();
      offModules();
      service.stop();
    },
  };
}

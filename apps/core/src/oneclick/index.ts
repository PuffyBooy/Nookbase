import type { AppService } from '../appstore/service.js';
import type { FeatureContext, FeatureHandle } from '../features.js';
import { oneClickRoutes } from './routes.js';
import { ONECLICK_TICK_MS, OneClickService, type OneClickDeps } from './service.js';

/**
 * M34 "Alles per Klick installieren": one-click installs of the built-in apps
 * that have an integration (Home Assistant, Pi-hole, AdGuard Home, Uptime Kuma,
 * ntfy). Routes live below /api/apps, so the module `apps` gates them; the tick
 * does nothing while the module is off.
 */
export interface OneClickFeatureDeps extends OneClickDeps {
  /** Tick interval (default 5 s). */
  tickMs?: number;
}

export interface OneClickHandle extends FeatureHandle {
  service: OneClickService;
}

export function setupOneClick(
  ctx: FeatureContext,
  apps: AppService,
  deps: OneClickFeatureDeps = {},
): OneClickHandle {
  const service = new OneClickService(ctx, apps, ctx.ha ?? null, deps);
  const removeTick = ctx.scheduler.every('oneclick.tick', deps.tickMs ?? ONECLICK_TICK_MS, () => {
    if (ctx.modules.enabled('apps')) service.tick();
  });
  return {
    service,
    routes: oneClickRoutes(service, ctx.now),
    idle: () => service.idle(),
    stop: () => removeTick(),
  };
}

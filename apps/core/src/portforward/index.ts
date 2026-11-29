import type { FeatureContext, FeatureHandle } from '../features.js';
import { portForwardRoutes } from './routes.js';
import { PortForwardService, PORTFORWARD_TICK_MS } from './service.js';

/** Test hooks (see FeatureDeps in ../features.ts). */
export interface PortForwardDeps {
  /** Scheduler tick of `portforward.tick` (default 1 min). */
  tickMs?: number;
}

export interface PortForwardHandle extends FeatureHandle {
  service: PortForwardService;
}

/**
 * M32 Automatische Portfreigabe (api/portforward.ts) on the FRITZ!Box connection of
 * M14. Follows the module `fritzbox`: off, nothing is sent (mappings expire with
 * their lease; the next reconcile after switching on cleans up).
 */
export function setupPortForward(
  ctx: FeatureContext,
  deps: PortForwardDeps = {},
): PortForwardHandle {
  const service = new PortForwardService({
    db: ctx.db,
    now: ctx.now,
    log: ctx.log,
    alerts: ctx.alerts,
    games: ctx.games,
    fritz: ctx.integrations.fritzbox,
    denyPorts: [ctx.config.port],
  });
  service.start();
  const offTick = ctx.scheduler.every(
    'portforward.tick',
    deps.tickMs ?? PORTFORWARD_TICK_MS,
    () => {
      if (ctx.modules.enabled('fritzbox')) service.tick();
    },
  );
  const off = ctx.modules.onChange((id, on) => {
    if (id === 'fritzbox' && on) service.queue();
  });
  return {
    service,
    routes: portForwardRoutes(service, ctx.now),
    idle: () => service.idle(),
    stop: () => {
      off();
      offTick();
      service.stop();
    },
  };
}

import type { FeatureContext, FeatureHandle } from '../features.js';
import { portForwardRoutes } from './routes.js';
import { PortForwardService, PORTFORWARD_TICK_MS } from './service.js';

/** The share gateway's port (its own container reads HZ_SHARE_PORT, default 8090). */
function sharePort(): number[] {
  const n = Number(process.env.HZ_SHARE_PORT ?? '8090');
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? [n] : [];
}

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
    denyPorts: [ctx.config.port, ...sharePort()],
  });
  // Off or reconfigured, the hub could no longer close what it opened on the box.
  const ownOpen = (): string | null =>
    service.hasOwnMappings()
      ? 'Zuerst die offenen Portfreigaben schließen (Netzwerk → Offene Ports → Automatische Portfreigabe aus)'
      : null;
  ctx.modules.setOffGuard('fritzbox', ownOpen);
  ctx.integrations.fritzbox.setChangeGuard(ownOpen);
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

import type { FastifyInstance } from 'fastify';
import type { ModuleService } from '../modules/service.js';
import type { Scheduler } from '../scheduler.js';
import { doorRoutes } from './routes.js';
import { DoorService, type DoorDeps } from './service.js';

export { DoorService, type DoorDeps } from './service.js';

export interface DoorHandle {
  service: DoorService;
  /** Resolves when running ring and arrival work is done (preClose). */
  idle(): Promise<void>;
  /** Detaches from Home Assistant and the module switch (preClose). */
  shutdown(): void;
}

/**
 * M31 Tür und Gegensprechanlage (api/door.ts). Creates the service, registers its
 * routes under /api (call after setupAuth, before app.ready()), follows the
 * module switch `door` and prunes old snapshots hourly.
 */
export async function setupDoor(
  app: FastifyInstance,
  deps: DoorDeps & { modules: ModuleService; scheduler: Scheduler },
): Promise<DoorHandle> {
  const service = new DoorService(deps);
  await app.register(doorRoutes, { prefix: '/api', db: deps.db, now: deps.now, door: service });
  service.setEnabled(deps.modules.enabled('door'));
  const off = deps.modules.onChange((id, on) => {
    if (id === 'door') service.setEnabled(on);
  });
  const stopPrune = deps.scheduler.every('door.prune', 60 * 60_000, async () => {
    const n = await service.prune();
    if (n > 0) deps.log.info({ removed: n }, 'door snapshots pruned');
  });
  // Virtual Android: ring by app notification, availability of ADB and app.
  const stopAndroid = deps.scheduler.every('door.android', 5_000, () => service.androidTick());
  return {
    service,
    idle: () => service.idle(),
    shutdown: () => {
      off();
      stopPrune();
      stopAndroid();
      service.shutdown();
    },
  };
}

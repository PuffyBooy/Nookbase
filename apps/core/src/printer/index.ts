import type { FeatureContext, FeatureHandle } from '../features.js';
import { PrintJobService } from './jobs.js';
import { printerRoutes } from './routes.js';
import { PrinterService } from './service.js';

export interface PrinterHandle extends FeatureHandle {
  service: PrinterService;
  /** Friends' print jobs (share right `print`). */
  jobs: PrintJobService;
}

/** M30 3D-Drucker Bambu Lab (api/printer.ts). Switches itself with the module `printer`. */
export function setupPrinter(ctx: FeatureContext): PrinterHandle {
  const service = new PrinterService(ctx);
  const jobs = new PrintJobService(ctx, service);
  if (ctx.modules.enabled('printer')) service.start();
  const off = ctx.modules.onChange((id, on) => {
    if (id !== 'printer') return;
    if (on) service.start();
    else service.disable();
  });
  return {
    service,
    jobs,
    routes: printerRoutes(service, jobs, ctx.now),
    idle: () => service.idle(),
    stop: () => {
      off();
      service.stop();
    },
  };
}

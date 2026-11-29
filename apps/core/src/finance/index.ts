import { FINANCE_POLL_MS } from '@hz/shared';
import type { AppService } from '../appstore/service.js';
import type { FeatureContext, FeatureHandle } from '../features.js';
import type { IntegrationHttpOptions } from '../integrations/http.js';
import { financeRoutes } from './routes.js';
import { FinanceService } from './service.js';

export { FinanceService } from './service.js';

/** Test hooks (see FeatureDeps in ../features.ts). */
export interface FinanceDeps {
  /** Poll interval (default FINANCE_POLL_MS). */
  pollMs?: number;
  /** Outgoing HTTP (DNS lookup, timeout, size cap). */
  httpOptions?: IntegrationHttpOptions;
}

export interface FinanceHandle extends FeatureHandle {
  service: FinanceService;
}

/**
 * M43 Finanzen (module `finance`, off by default, step-up to switch on). Polls
 * Firefly III / Ghostfolio only while the module is on; switching it off stops
 * the poll, resolves the `finance:*` alerts and forgets the cached bank data.
 */
export function setupFinance(
  ctx: FeatureContext,
  apps: Pick<AppService, 'list'> | null,
  deps: FinanceDeps = {},
): FinanceHandle {
  const service = new FinanceService(ctx, apps, {
    pollMs: deps.pollMs ?? FINANCE_POLL_MS,
    ...(deps.httpOptions ? { httpOptions: deps.httpOptions } : {}),
  });
  service.seedDemo();
  if (ctx.modules.enabled('finance')) service.start();
  const off = ctx.modules.onChange((id, on) => {
    if (id !== 'finance') return;
    if (on) service.start();
    else service.disable();
  });
  return {
    service,
    routes: async (app) => {
      await app.register(financeRoutes, { db: ctx.db, now: ctx.now, finance: service });
    },
    idle: () => service.idle(),
    stop: () => {
      off();
      service.stop();
    },
  };
}

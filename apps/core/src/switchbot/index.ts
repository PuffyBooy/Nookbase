import type { PushPayload } from '@hz/shared';
import type { FeatureContext, FeatureHandle } from '../features.js';
import type { IntegrationHttpOptions } from '../integrations/http.js';
import { SwitchbotClient, defaultSwitchbotTransport, type SwitchbotTransport } from './client.js';
import { demoSwitchbotTransport } from './demo.js';
import { switchbotRoutes } from './routes.js';
import { SwitchbotService } from './service.js';

export { SwitchbotService } from './service.js';

/** Test hooks (see FeatureDeps in ../features.ts). */
export interface SwitchbotDeps {
  /** Fake SwitchBot cloud. */
  transport?: SwitchbotTransport;
  httpOptions?: IntegrationHttpOptions;
  nonce?: () => string;
}

export interface SwitchbotHandle extends FeatureHandle {
  service: SwitchbotService;
}

const noPush = { sendUrgent: async (_p: PushPayload): Promise<number> => 0 };

/**
 * SwitchBot (module `switchbot`, off by default, step-up to switch on). Polls the cloud
 * only while the module is on; switching it off stops the poll and forgets the cached
 * device data. HZ_DEMO=1 without a test transport uses an in-memory demo cloud.
 */
export function setupSwitchbot(ctx: FeatureContext, deps: SwitchbotDeps = {}): SwitchbotHandle {
  const transport =
    deps.transport ??
    (ctx.config.demo ? demoSwitchbotTransport() : defaultSwitchbotTransport(deps.httpOptions));
  const client = new SwitchbotClient({
    transport,
    now: ctx.now,
    ...(deps.nonce ? { nonce: deps.nonce } : {}),
  });
  const service = new SwitchbotService(ctx, {
    client,
    push: ctx.push ?? noPush,
    ha: ctx.ha ?? null,
  });
  if (ctx.modules.enabled('switchbot')) service.start();
  const off = ctx.modules.onChange((id, on) => {
    if (id !== 'switchbot') return;
    if (on) service.start();
    else service.disable();
  });
  return {
    service,
    routes: async (app) => {
      await app.register(switchbotRoutes, { db: ctx.db, now: ctx.now, switchbot: service });
    },
    idle: () => service.idle(),
    stop: () => {
      off();
      service.shutdown();
    },
  };
}

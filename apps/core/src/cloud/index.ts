import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { AgentHub } from '../agents/hub.js';
import type { AgentTokens } from '../agents/tokens.js';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import type { Config } from '../config.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import type { GameService } from '../games/service.js';
import type { ModuleService } from '../modules/service.js';
import type { Scheduler } from '../scheduler.js';
import type { OnboardingService } from '../servers/onboarding.js';
import type { ServerService } from '../servers/service.js';
import { CLOUD_EXTRA_PROVIDERS, CLOUD_PROVIDER_MODULE, type CloudExtraProvider } from '@hz/shared';
import { AzureClient, azureEndpoints, type AzureFetch } from './azure.js';
import type { ProviderDriver, ProviderDriverDeps } from './providers/base.js';
import { DigitalOceanDriver } from './providers/digitalocean.js';
import { HetznerDriver } from './providers/hetzner.js';
import { OracleDriver } from './providers/oracle.js';
import { ProviderAccountStore } from './providers/store.js';
import { VultrDriver } from './providers/vultr.js';
import { cloudRoutes } from './routes.js';
import { CLOUD_TICK_MS, CloudService } from './service.js';

export interface CloudDeps {
  db: Db;
  box: SecretBox;
  now: Clock;
  log: FastifyBaseLogger;
  config: Pick<Config, 'demo' | 'azureOverrides'>;
  alerts: AlertService;
  hub: AgentHub;
  tokens: AgentTokens;
  onboarding: OnboardingService;
  servers: ServerService;
  games: GameService;
  modules: ModuleService;
  scheduler: Scheduler;
  /** Transport for Azure and the M33 providers (tests: a fake; hosts stay the fixed ones). */
  fetch?: AzureFetch;
}

/** M33: one driver per extra provider, each with its account store and host list. */
export function extraDrivers(
  d: Pick<CloudDeps, 'db' | 'box' | 'now'> & { fetch: AzureFetch },
): Record<CloudExtraProvider, ProviderDriver> {
  const deps = (p: CloudExtraProvider): ProviderDriverDeps => ({
    store: new ProviderAccountStore(p, d.db, d.box, d.now),
    fetch: d.fetch,
    now: d.now,
  });
  return {
    hetzner: new HetznerDriver(deps('hetzner')),
    digitalocean: new DigitalOceanDriver(deps('digitalocean')),
    vultr: new VultrDriver(deps('vultr')),
    oracle: new OracleDriver(deps('oracle')),
  };
}

/**
 * M22 cloud module: Azure client, service, routes under /api/cloud, the tick, the
 * game hook (a start on a sleeping VM starts the VM first), the server hook (a
 * deallocated VM is OFF, not offline) and the module switch. M33: the extra providers
 * (Hetzner, DigitalOcean, Vultr, Oracle), each behind its own module.
 */
export async function setupCloud(app: FastifyInstance, d: CloudDeps): Promise<CloudService> {
  const azure = new AzureClient({
    fetch: d.fetch ?? fetch,
    endpoints: azureEndpoints(d.config),
    now: d.now,
  });
  const cloud = new CloudService({
    db: d.db,
    box: d.box,
    now: d.now,
    log: d.log,
    alerts: d.alerts,
    hub: d.hub,
    tokens: d.tokens,
    onboarding: d.onboarding,
    servers: d.servers,
    games: d.games,
    azure,
    extra: extraDrivers({ db: d.db, box: d.box, now: d.now, fetch: d.fetch ?? fetch }),
    modules: d.modules,
  });
  d.games.setCloudHost(cloud);
  d.servers.setAsleep((id) => cloud.isAsleep(id));
  // A game created, deleted or re-ported on a cloud server: resync its NSG.
  d.games.onChange(() => cloud.tick());
  d.servers.onAgentConnected(() => cloud.tick());
  d.scheduler.every('cloud.tick', CLOUD_TICK_MS, () => cloud.tick());
  // Switched off, nothing would put a running VM to sleep any more.
  d.modules.setOffGuard('cloud', () => cloud.offRefusal());
  for (const p of CLOUD_EXTRA_PROVIDERS) {
    d.modules.setOffGuard(CLOUD_PROVIDER_MODULE[p], () => cloud.providerOffRefusal(p));
  }
  d.modules.onChange((m, on) => {
    if (m === 'cloud') cloud.setEnabled(on);
  });
  app.addHook('onReady', async () => {
    cloud.setEnabled(d.modules.enabled('cloud'));
  });
  app.addHook('preClose', async () => {
    cloud.setEnabled(false);
    await Promise.race([cloud.idle(), new Promise((r) => setTimeout(r, 3_000).unref())]);
  });
  await app.register(cloudRoutes, { prefix: '/api', db: d.db, now: d.now, cloud });
  return cloud;
}

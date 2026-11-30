import type { FeatureContext, FeatureHandle } from '../features.js';
import { CatalogService, type CatalogFetch } from './catalog.js';
import { appRoutes } from './routes.js';
import { APP_BACKUP_TICK_MS, AppService } from './service.js';
import { appTemplatesDir, loadBuiltinTemplates, loadStoreInfo } from './templates.js';

/**
 * M21 App-Store (module `apps`, off by default). Routes are gated by the module
 * switch (installModuleGate: 404 module_disabled). M29 adds a schedule tick for
 * app backups (does nothing while the module is off or no schedule is on) and
 * the optional foreign catalogs (off by default, downloaded only on request).
 * Work already started on a server (install, update, remove) finishes.
 */

/** Test hooks (see FeatureDeps in ../features.ts). */
export interface AppsDeps {
  /** Built-in templates directory (default: HZ_APP_TEMPLATES_DIR, the image copy or the repo). */
  templatesDir?: string;
  /** Download of a foreign catalog (default: fetch). */
  catalogFetch?: CatalogFetch;
  /** Backup schedule tick (default 10 min). */
  backupTickMs?: number;
}

export interface AppsHandle extends FeatureHandle {
  service: AppService;
  catalogs: CatalogService;
}

export function setupApps(ctx: FeatureContext, deps: AppsDeps = {}): AppsHandle {
  const dir = appTemplatesDir(deps.templatesDir);
  const builtin = loadBuiltinTemplates(dir, ctx.log);
  const store = loadStoreInfo(dir, builtin, ctx.log);
  const catalogs = new CatalogService(ctx.db, ctx.now, ctx.log, deps.catalogFetch);
  const service = new AppService(ctx, builtin, store, catalogs);
  const removeTick = ctx.scheduler.every(
    'apps.backup.tick',
    deps.backupTickMs ?? APP_BACKUP_TICK_MS,
    () => {
      if (ctx.modules.enabled('apps')) service.backupTick();
    },
  );
  return {
    service,
    catalogs,
    routes: appRoutes(service, catalogs, ctx.now),
    idle: () => Promise.all([service.idle(), catalogs.idle()]).then(() => undefined),
    stop: () => {
      removeTick();
      service.stop();
    },
  };
}

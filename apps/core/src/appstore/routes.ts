import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  appActionRequestSchema,
  appBackupScheduleRequestSchema,
  appBackupsResponseSchema,
  appBundleIdParamsSchema,
  appBundleInstallRequestSchema,
  appBundleInstallResponseSchema,
  appBundlesResponseSchema,
  appCatalogApplyRequestSchema,
  appCatalogIdParamsSchema,
  appCatalogsResponseSchema,
  appCatalogToggleRequestSchema,
  appHttpsRequestSchema,
  appImportConfigRequestSchema,
  appImportConfigResponseSchema,
  APP_IMPORT_CONFIG_MAX_BYTES,
  appInstallRequestSchema,
  appParamsUpdateRequestSchema,
  appPreviewResponseSchema,
  appRemoveRequestSchema,
  appRestoreRequestSchema,
  appRollbackRequestSchema,
  appSecretsResponseSchema,
  appsResponseSchema,
  appTemplateCustomRequestSchema,
  appTemplateDetailSchema,
  appTemplateIdParamsSchema,
  appTemplatesQuerySchema,
  appTemplatesResponseSchema,
  appVersionsResponseSchema,
  installedAppIdParamsSchema,
  installedAppSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import type { CatalogService } from './catalog.js';
import type { AppAction, AppService } from './service.js';

const actionParamsSchema = installedAppIdParamsSchema.extend({
  action: z.enum(['start', 'stop', 'restart', 'update']),
});

/**
 * /api/apps/* (packages/shared/src/api/apps.ts). Admin session everywhere (auth
 * guard before the feature routes; module gate 404 when `apps` is off).
 * Reading passwords, removing an app, rollback, restore and catalog switches
 * need step-up; so do install and update of a template with exceptions (M29).
 * Every response is built from the database or the loaded templates and parsed
 * with its strict schema; request bodies are never echoed.
 */
export function appRoutes(
  svc: AppService,
  catalogs: CatalogService,
  now: Clock,
): FastifyPluginAsync {
  return async (app) => {
    const stepUp = requireStepUp(now);
    /** Step-up only when the condition holds (exceptions). */
    const stepUpIf = (request: FastifyRequest, needed: boolean): void => {
      if (needed && !hasStepUp(request, now)) throw new HttpError(403, 'step_up_required');
    };
    const catalogResponse = () => appCatalogsResponseSchema.parse({ catalogs: catalogs.states() });

    app.get('/apps/templates', async (request) => {
      const query = appTemplatesQuerySchema.parse(request.query ?? {});
      return appTemplatesResponseSchema.parse({ templates: svc.templateList(query) });
    });

    app.get('/apps/templates/:id', async (request) => {
      const { id } = appTemplateIdParamsSchema.parse(request.params);
      return appTemplateDetailSchema.parse(svc.templateDetail(id));
    });

    app.post('/apps/templates', async (request, reply) => {
      const body = appTemplateCustomRequestSchema.parse(request.body);
      const detail = svc.createCustom(body.meta, body.compose);
      return reply.code(201).send(appTemplateDetailSchema.parse(detail));
    });

    app.put('/apps/templates/:id', async (request) => {
      const { id } = appTemplateIdParamsSchema.parse(request.params);
      const body = appTemplateCustomRequestSchema.parse(request.body);
      return appTemplateDetailSchema.parse(svc.updateCustom(id, body.meta, body.compose));
    });

    app.delete('/apps/templates/:id', async (request, reply) => {
      const { id } = appTemplateIdParamsSchema.parse(request.params);
      svc.deleteCustom(id);
      return reply.code(204).send();
    });

    app.post('/apps/templates/:id/preview', async (request) => {
      const { id } = appTemplateIdParamsSchema.parse(request.params);
      const body = appInstallRequestSchema.parse(request.body);
      return appPreviewResponseSchema.parse(svc.preview(id, body));
    });

    // ---- M29 bundles ----

    app.get('/apps/bundles', async () =>
      appBundlesResponseSchema.parse({ bundles: svc.bundleList() }),
    );

    app.post('/apps/bundles/:id/install', async (request, reply) => {
      const { id } = appBundleIdParamsSchema.parse(request.params);
      const body = appBundleInstallRequestSchema.parse(request.body);
      stepUpIf(request, svc.bundleNeedsStepUp(id));
      const installed = svc.installBundle(id, body);
      return reply.code(202).send(appBundleInstallResponseSchema.parse({ apps: installed }));
    });

    // ---- M29 catalogs ----

    app.get('/apps/catalogs', async () => catalogResponse());

    app.put('/apps/catalogs/:id', { preHandler: stepUp }, async (request) => {
      const { id } = appCatalogIdParamsSchema.parse(request.params);
      const body = appCatalogToggleRequestSchema.parse(request.body);
      catalogs.setEnabled(id, body.enabled);
      return catalogResponse();
    });

    app.post('/apps/catalogs/:id/refresh', async (request, reply) => {
      const { id } = appCatalogIdParamsSchema.parse(request.params);
      catalogs.refresh(id);
      return reply.code(202).send(catalogResponse());
    });

    app.post('/apps/catalogs/:id/apply', { preHandler: stepUp }, async (request) => {
      const { id } = appCatalogIdParamsSchema.parse(request.params);
      const body = appCatalogApplyRequestSchema.parse(request.body);
      catalogs.apply(id, body.commit);
      return catalogResponse();
    });

    app.delete('/apps/catalogs/:id/pending', async (request) => {
      const { id } = appCatalogIdParamsSchema.parse(request.params);
      catalogs.discardPending(id);
      return catalogResponse();
    });

    // ---- installed apps ----

    app.get('/apps', async () => appsResponseSchema.parse({ apps: svc.list() }));

    app.post('/apps', async (request, reply) => {
      const body = appInstallRequestSchema.parse(request.body);
      stepUpIf(request, svc.needsStepUp(body.templateId));
      const installed = svc.install(body);
      return reply.code(202).send(installedAppSchema.parse(installed));
    });

    app.get('/apps/:id/versions', async (request) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      return appVersionsResponseSchema.parse(svc.versions(id));
    });

    app.post('/apps/:id/rollback', { preHandler: stepUp }, async (request, reply) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      const body = appRollbackRequestSchema.parse(request.body);
      const res = svc.rollback(id, body.index, body.confirmName, body.acceptExceptions);
      return reply.code(202).send(installedAppSchema.parse(res));
    });

    app.get('/apps/:id/backups', async (request) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      return appBackupsResponseSchema.parse(await svc.backups(id));
    });

    app.post('/apps/:id/backups', async (request, reply) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      return reply.code(202).send(appBackupsResponseSchema.parse(svc.backupNow(id)));
    });

    app.put('/apps/:id/backups/schedule', async (request) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      const body = appBackupScheduleRequestSchema.parse(request.body);
      return appBackupsResponseSchema.parse(svc.setBackupSchedule(id, body));
    });

    app.post('/apps/:id/restore', { preHandler: stepUp }, async (request, reply) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      const body = appRestoreRequestSchema.parse(request.body);
      const res = svc.restore(id, body.fileName, body.confirmName);
      return reply.code(202).send(appBackupsResponseSchema.parse(res));
    });

    app.post('/apps/:id/:action', async (request, reply) => {
      const { id, action } = actionParamsSchema.parse(request.params);
      stepUpIf(request, action === 'update' && svc.appNeedsStepUp(id));
      const body = appActionRequestSchema.parse(request.body ?? {});
      const res = svc.action(id, action satisfies AppAction, body.acceptExceptions);
      return reply.code(202).send(installedAppSchema.parse(res));
    });

    app.put('/apps/:id/params', { preHandler: stepUp }, async (request, reply) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      const body = appParamsUpdateRequestSchema.parse(request.body);
      const res = svc.updateParams(id, body.params, body.acceptExceptions);
      return reply.code(202).send(installedAppSchema.parse(res));
    });

    // M43: share a loopback port of the app as HTTPS on the tailnet (tailscale serve).
    app.post('/apps/:id/https', { preHandler: stepUp }, async (request) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      const body = appHttpsRequestSchema.parse(request.body);
      return installedAppSchema.parse(await svc.setHttps(id, body.key, body.enable));
    });

    // Import configuration of the app (template importConfigs), written to data/import.
    app.post(
      '/apps/:id/import-configs',
      { preHandler: stepUp, bodyLimit: APP_IMPORT_CONFIG_MAX_BYTES * 6 },
      async (request) => {
        const { id } = installedAppIdParamsSchema.parse(request.params);
        const body = appImportConfigRequestSchema.parse(request.body);
        const r = await svc.addImportConfig(id, body.name, body.content);
        return appImportConfigResponseSchema.parse({ app: r.app, rangeFixed: r.rangeFixed });
      },
    );

    app.get('/apps/:id/secrets', { preHandler: stepUp }, async (request) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      return appSecretsResponseSchema.parse({ values: svc.secrets(id) });
    });

    app.delete('/apps/:id', { preHandler: stepUp }, async (request, reply) => {
      const { id } = installedAppIdParamsSchema.parse(request.params);
      const body = appRemoveRequestSchema.parse(request.body ?? {});
      svc.remove(id, body.confirmName, body.deleteData);
      return reply.code(202).send({ ok: true });
    });
  };
}

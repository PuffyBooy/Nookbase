import type { FastifyPluginAsync } from 'fastify';
import {
  oneClickConnectRequestSchema,
  oneClickInstallIdParamsSchema,
  oneClickInstallRequestSchema,
  oneClickInstallSchema,
  oneClickKindParamsSchema,
  oneClickResponseSchema,
  oneClickSecretsResponseSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import type { OneClickService } from './service.js';

/**
 * /api/apps/oneclick* (packages/shared/src/api/oneclick.ts), below the module
 * `apps` prefix (404 module_disabled when off). Admin session everywhere;
 * installing, connecting and reading a password need step-up. Responses are
 * built from the database and parsed with their strict schema; request bodies
 * (passwords, API keys) are never echoed.
 */
export function oneClickRoutes(svc: OneClickService, now: Clock): FastifyPluginAsync {
  return async (app) => {
    const stepUp = requireStepUp(now);

    app.get('/apps/oneclick', async () =>
      oneClickResponseSchema.parse({ recipes: svc.recipes(), installs: svc.list() }),
    );

    app.post('/apps/oneclick/:kind', { preHandler: stepUp }, async (request, reply) => {
      const { kind } = oneClickKindParamsSchema.parse(request.params);
      const body = oneClickInstallRequestSchema.parse(request.body);
      return reply.code(202).send(oneClickInstallSchema.parse(svc.install(kind, body)));
    });

    app.post('/apps/oneclick/installs/:id/connect', { preHandler: stepUp }, async (request) => {
      const { id } = oneClickInstallIdParamsSchema.parse(request.params);
      const body = oneClickConnectRequestSchema.parse(request.body ?? {});
      return oneClickInstallSchema.parse(await svc.connect(id, body.apiKey));
    });

    app.get('/apps/oneclick/installs/:id/secrets', { preHandler: stepUp }, async (request) => {
      const { id } = oneClickInstallIdParamsSchema.parse(request.params);
      return oneClickSecretsResponseSchema.parse(svc.secrets(id));
    });
  };
}

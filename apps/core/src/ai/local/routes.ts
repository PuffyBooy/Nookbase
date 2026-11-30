import type { FastifyPluginAsync } from 'fastify';
import {
  localAiBenchmarkSchema,
  localAiCheckRequestSchema,
  localAiCheckSchema,
  localAiInstallRequestSchema,
  localAiModelRequestSchema,
  localAiRemoveRequestSchema,
  localAiRoutingRequestSchema,
  localAiStatusSchema,
} from '@hz/shared';
import { requireStepUp } from '../../auth/guard.js';
import type { Clock } from '../../clock.js';
import type { LocalAiService } from './service.js';

export interface LocalAiRoutesOptions {
  now: Clock;
  local: LocalAiService;
}

/**
 * /api/ai/local/* (module `ai`: the module gate answers 404 while off; admin
 * session). Install, routing and remove need step-up: they decide what runs on
 * a server and where data goes. Answers are built from the stored state, never
 * from the request body.
 */
export const localAiRoutes: FastifyPluginAsync<LocalAiRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);

  app.get('/ai/local', async () => localAiStatusSchema.parse(o.local.status()));

  app.post('/ai/local/check', async (request) => {
    const { serverId } = localAiCheckRequestSchema.parse(request.body);
    return localAiCheckSchema.parse(o.local.check(serverId));
  });

  app.post('/ai/local/install', { preHandler: stepUp }, async (request, reply) => {
    const { serverId, model } = localAiInstallRequestSchema.parse(request.body);
    return reply.code(202).send(localAiStatusSchema.parse(o.local.install(serverId, model)));
  });

  app.post('/ai/local/model', async (request, reply) => {
    const { model } = localAiModelRequestSchema.parse(request.body);
    return reply.code(202).send(localAiStatusSchema.parse(o.local.changeModel(model)));
  });

  app.post('/ai/local/benchmark', async () =>
    localAiBenchmarkSchema.parse(await o.local.benchmark()),
  );

  app.put('/ai/local/routing', { preHandler: stepUp }, async (request) => {
    const { routing } = localAiRoutingRequestSchema.parse(request.body);
    return localAiStatusSchema.parse(o.local.setRouting(routing));
  });

  app.delete('/ai/local', { preHandler: stepUp }, async (request, reply) => {
    const { confirmName } = localAiRemoveRequestSchema.parse(request.body ?? {});
    return reply.code(202).send(localAiStatusSchema.parse(o.local.remove(confirmName)));
  });
};

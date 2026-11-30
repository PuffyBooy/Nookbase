import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import {
  projectConfigRequestSchema,
  projectCreateRequestSchema,
  projectDeployRequestSchema,
  projectDetectRequestSchema,
  projectDetectResponseSchema,
  projectEnvRequestSchema,
  projectIdParamsSchema,
  projectLogResponseSchema,
  projectRemoveRequestSchema,
  projectRollbackRequestSchema,
  projectRuntimeLogResponseSchema,
  projectSchema,
  projectsResponseSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { sendError } from '../http/errors.js';
import type { ProjectService } from './service.js';

const actionParamsSchema = projectIdParamsSchema.extend({
  action: z.enum(['start', 'stop', 'restart']),
});

/**
 * /api/projects/* (packages/shared/src/api/projects.ts). Admin session everywhere (auth
 * guard before the feature routes; module gate 404 when `projects` is off). Changing
 * variables/secrets, making a domain public and removing need step-up. Responses are
 * built from the stored state and parsed with their strict schemas; request bodies are
 * never echoed and secret values never leave the core.
 */
export function projectRoutes(svc: ProjectService, now: Clock): FastifyPluginAsync {
  return async (app) => {
    const stepUp = requireStepUp(now);

    app.get('/projects', async () => projectsResponseSchema.parse({ projects: svc.list() }));

    app.post('/projects/detect', async (request) => {
      const body = projectDetectRequestSchema.parse(request.body);
      return projectDetectResponseSchema.parse(await svc.detect(body));
    });

    app.post('/projects', async (request, reply) => {
      const body = projectCreateRequestSchema.parse(request.body);
      if (body.config.domain?.public === true && !hasStepUp(request, now))
        return sendError(reply, 403, 'step_up_required');
      return reply.code(202).send(projectSchema.parse(svc.create(body)));
    });

    app.get('/projects/:id', async (request) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      return projectSchema.parse(svc.get(id));
    });

    app.put('/projects/:id/config', async (request, reply) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      const body = projectConfigRequestSchema.parse(request.body);
      if (svc.needsStepUp(id, body.config) && !hasStepUp(request, now))
        return sendError(reply, 403, 'step_up_required');
      return projectSchema.parse(svc.updateConfig(id, body.config));
    });

    app.put('/projects/:id/env', { preHandler: stepUp }, async (request) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      const body = projectEnvRequestSchema.parse(request.body);
      return projectSchema.parse(svc.updateEnv(id, body));
    });

    app.post('/projects/:id/deploy', async (request, reply) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      const body = projectDeployRequestSchema.parse(request.body ?? {});
      return reply.code(202).send(projectSchema.parse(svc.deploy(id, body.sha, 'manual')));
    });

    app.post('/projects/:id/rollback', async (request, reply) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      const body = projectRollbackRequestSchema.parse(request.body);
      return reply.code(202).send(projectSchema.parse(svc.deploy(id, body.sha, 'rollback')));
    });

    app.get('/projects/:id/log', async (request) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      return projectLogResponseSchema.parse(svc.log(id));
    });

    app.get('/projects/:id/runtime-log', async (request) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      return projectRuntimeLogResponseSchema.parse({ text: await svc.runtimeLog(id) });
    });

    app.post('/projects/:id/:action', async (request, reply) => {
      const { id, action } = actionParamsSchema.parse(request.params);
      return reply.code(202).send(projectSchema.parse(svc.action(id, action)));
    });

    app.delete('/projects/:id', { preHandler: stepUp }, async (request, reply) => {
      const { id } = projectIdParamsSchema.parse(request.params);
      const body = projectRemoveRequestSchema.parse(request.body ?? {});
      svc.remove(id, body.confirmName);
      return reply.code(202).send({ ok: true });
    });
  };
}

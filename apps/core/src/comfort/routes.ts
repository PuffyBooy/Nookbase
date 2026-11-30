import type { FastifyPluginAsync } from 'fastify';
import {
  newDeviceParamsSchema,
  newDevicesResponseSchema,
  problemsQuerySchema,
  problemsResponseSchema,
  tidyParamsSchema,
  tidyPreviewResponseSchema,
  tidyRunRequestSchema,
  tidyRunResponseSchema,
  type ProblemsResponse,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import type { NewDeviceService } from './devices.js';
import type { TidyService } from './tidy.js';

export interface ComfortRoutesOptions {
  now: Clock;
  /** Builds "Was ist kaputt?" from the current data (rules only, never the AI). */
  problems: (serverId: string | undefined) => ProblemsResponse;
  devices: NewDeviceService;
  tidy: TidyService;
}

/**
 * M39 Komfort (api/comfort.ts). Admin session through the global guard; the removal
 * of "Aufräumen" needs step-up. Every answer is parsed with the strict shared schema.
 */
export const comfortRoutes: FastifyPluginAsync<ComfortRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);

  app.get('/problems', async (request) => {
    const { serverId } = problemsQuerySchema.parse(request.query);
    return problemsResponseSchema.parse(o.problems(serverId));
  });

  app.get('/devices/new', async () => newDevicesResponseSchema.parse(await o.devices.list()));

  app.post('/devices/new/:id/dismiss', async (request) => {
    const { id } = newDeviceParamsSchema.parse(request.params);
    return newDevicesResponseSchema.parse(await o.devices.dismiss(id));
  });

  app.post('/tidy/:serverId/preview', async (request) => {
    const { serverId } = tidyParamsSchema.parse(request.params);
    return tidyPreviewResponseSchema.parse(await o.tidy.preview(serverId));
  });

  app.post('/tidy/:serverId', { preHandler: stepUp }, async (request) => {
    const { serverId } = tidyParamsSchema.parse(request.params);
    const body = tidyRunRequestSchema.parse(request.body);
    return tidyRunResponseSchema.parse(await o.tidy.run(serverId, body));
  });
};

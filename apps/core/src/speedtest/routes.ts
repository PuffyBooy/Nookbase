import type { FastifyPluginAsync } from 'fastify';
import {
  ooklaInstallRequestSchema,
  ooklaWithdrawResponseSchema,
  speedtestQuerySchema,
  speedtestResponseSchema,
  speedtestSettingsRequestSchema,
  speedtestSettingsSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import type { SpeedtestService } from './service.js';

/** Routes of api/speedtest.ts. Responses are read back from the database. */
export function speedtestRoutes(svc: SpeedtestService, now: Clock): FastifyPluginAsync {
  return async (app) => {
    const stepUp = requireStepUp(now);

    app.get('/speedtest', async (request) => {
      const { days } = speedtestQuerySchema.parse(request.query ?? {});
      return speedtestResponseSchema.parse(svc.response(days));
    });

    app.put('/speedtest/settings', async (request) => {
      const patch = speedtestSettingsRequestSchema.parse(request.body);
      svc.update(patch);
      return speedtestSettingsSchema.parse(svc.settings());
    });

    app.post('/speedtest/run', async (_request, reply) => {
      const startedAt = svc.runNow();
      return reply.code(202).send({ startedAt });
    });

    // Accepting the Ookla license + GDPR terms downloads a third-party binary: step-up.
    app.post('/speedtest/ookla/install', { preHandler: stepUp }, async (request) => {
      ooklaInstallRequestSchema.parse(request.body);
      await svc.acceptAndInstallOokla();
      return speedtestSettingsSchema.parse(svc.settings());
    });

    app.delete('/speedtest/ookla', async () => {
      const removed = await svc.withdrawOokla();
      return ooklaWithdrawResponseSchema.parse({
        settings: speedtestSettingsSchema.parse(svc.settings()),
        removed,
      });
    });
  };
}

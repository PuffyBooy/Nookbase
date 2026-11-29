import type { FastifyPluginAsync } from 'fastify';
import {
  portForwardCheckRequestSchema,
  portForwardCheckSchema,
  portForwardGameParamsSchema,
  portForwardGameRequestSchema,
  portForwardMappingParamsSchema,
  portForwardServerParamsSchema,
  portForwardServerRequestSchema,
  portForwardSettingsRequestSchema,
  portForwardViewSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import { WindowLimiter } from '../share/limits.js';
import type { PortForwardService } from './service.js';

/** POST /api/portforward/check per minute. */
export const PORTFORWARD_CHECKS_PER_MIN = 5;

/**
 * /api/portforward (api/portforward.ts), module `fritzbox`. Admin session everywhere
 * (global guard; share links and the gateway never reach /api). Step-up: switching
 * the feature on, a LAN IP, the first approval of a game (server + ports), the check
 * (it writes a disabled test mapping). Closing is always allowed. Every response is
 * built from stored state and the box's table, through the shared schema.
 */
export function portForwardRoutes(svc: PortForwardService, now: Clock): FastifyPluginAsync {
  return async (app) => {
    const stepUp = requireStepUp(now);
    const checks = new WindowLimiter(PORTFORWARD_CHECKS_PER_MIN, 60_000, now);
    const view = async () => portForwardViewSchema.parse(await svc.view());

    app.get('/portforward', view);

    app.put('/portforward/settings', async (request) => {
      const body = portForwardSettingsRequestSchema.parse(request.body);
      if (body.enabled && !hasStepUp(request, now)) throw new HttpError(403, 'step_up_required');
      svc.setEnabled(body.enabled);
      await svc.idle();
      return view();
    });

    app.put('/portforward/servers/:id', { preHandler: stepUp }, async (request) => {
      const { id } = portForwardServerParamsSchema.parse(request.params);
      const body = portForwardServerRequestSchema.parse(request.body);
      svc.setLanIp(id, body.lanIp);
      await svc.idle();
      return view();
    });

    app.put('/portforward/games/:id', async (request) => {
      const { id } = portForwardGameParamsSchema.parse(request.params);
      const body = portForwardGameRequestSchema.parse(request.body);
      const approve = hasStepUp(request, now);
      if (body.enabled && svc.needsApproval(id) && !approve) {
        throw new HttpError(403, 'step_up_required');
      }
      svc.setGame(id, body.enabled, approve);
      await svc.idle();
      return view();
    });

    app.delete('/portforward/mappings/:proto/:port', async (request) => {
      const { proto, port } = portForwardMappingParamsSchema.parse(request.params);
      await svc.closeMapping(proto, port);
      return view();
    });

    app.post('/portforward/check', { preHandler: stepUp }, async (request) => {
      portForwardCheckRequestSchema.parse(request.body ?? {});
      const wait = checks.hit('check');
      if (wait !== null) throw new HttpError(429, 'rate_limited', wait);
      return portForwardCheckSchema.parse(await svc.check());
    });
  };
}

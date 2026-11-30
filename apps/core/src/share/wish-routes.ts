import type { FastifyPluginAsync } from 'fastify';
import {
  gameIdParamsSchema,
  wishAcceptResponseSchema,
  wishListResponseSchema,
  wishParamsSchema,
  wishRejectRequestSchema,
  wishResponseSchema,
} from '@hz/shared';
import type { AdvisorService } from '../advisor/service.js';
import type { WishService } from './wishes.js';

export interface WishRoutesOptions {
  wishes: WishService;
  advisor: AdvisorService;
}

/**
 * Admin side of the Wunschliste (module games, admin session). "Annehmen" makes
 * the wish a normal suggestion (applied with the same checks as by hand),
 * "Ablehnen" stores an optional sentence the friend sees.
 */
export const wishRoutes: FastifyPluginAsync<WishRoutesOptions> = async (app, o) => {
  app.get('/games/:id/wishes', async (request) => {
    const { id } = gameIdParamsSchema.parse(request.params);
    return wishListResponseSchema.parse({ wishes: o.wishes.list(id) });
  });

  app.post('/games/:id/wishes/:wishId/accept', async (request) => {
    const { id, wishId } = wishParamsSchema.parse(request.params);
    const r = o.wishes.accept(id, wishId);
    o.advisor.evaluate();
    return wishAcceptResponseSchema.parse(r);
  });

  app.post('/games/:id/wishes/:wishId/reject', async (request) => {
    const { id, wishId } = wishParamsSchema.parse(request.params);
    const { reply } = wishRejectRequestSchema.parse(request.body ?? {});
    return wishResponseSchema.parse({ wish: o.wishes.reject(id, wishId, reply) });
  });
};

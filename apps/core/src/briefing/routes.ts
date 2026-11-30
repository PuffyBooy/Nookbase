import type { FastifyPluginAsync } from 'fastify';
import { briefingReadRequestSchema, briefingResponseSchema } from '@hz/shared';
import type { AuthContext } from '../auth/sessions.js';
import { HttpError } from '../http/errors.js';
import type { BriefingService } from './service.js';

export interface BriefingRoutesOptions {
  briefing: BriefingService;
}

function userId(auth: AuthContext | null): number {
  if (!auth) throw new HttpError(401, 'unauthorized');
  return auth.user.id;
}

/**
 * M35 (api/briefing.ts). Both routes need the admin session (global guard); the
 * visit marker belongs to the user of that session. The wall device cookie is not
 * accepted here (only /api/wall/state is a device route).
 */
export const briefingRoutes: FastifyPluginAsync<BriefingRoutesOptions> = async (app, o) => {
  app.get('/briefing', async (request) =>
    briefingResponseSchema.parse(o.briefing.get(userId(request.auth))),
  );

  app.post('/briefing/read', async (request) => {
    const { at } = briefingReadRequestSchema.parse(request.body);
    return briefingResponseSchema.parse(o.briefing.markRead(userId(request.auth), Date.parse(at)));
  });
};

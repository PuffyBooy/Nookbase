import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  inviteCreateRequestSchema,
  inviteCreateResponseSchema,
  inviteIdParamsSchema,
  inviteListResponseSchema,
  inviteResponseSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import type { InviteService } from './invites.js';
import type { ShareService } from './service.js';

export interface InviteRoutesOptions {
  now: Clock;
  invites: InviteService;
  shares: ShareService;
  baseUrl: string | undefined;
}

function tailnetBase(request: FastifyRequest, baseUrl: string | undefined): string {
  if (baseUrl) return baseUrl.replace(/\/+$/, '');
  const host = typeof request.headers.host === 'string' ? request.headers.host : '127.0.0.1';
  return `https://${host}`;
}

/**
 * M39 Teil 2 /api/invites (admin session from the global guard, module games).
 * Creating any invitation needs step-up (a guest door link especially); revoking works
 * at once without step-up (it only takes access away).
 */
export const inviteRoutes: FastifyPluginAsync<InviteRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);

  app.get('/invites', async () => inviteListResponseSchema.parse({ invites: o.invites.list() }));

  app.post('/invites', { preHandler: stepUp }, async (request, reply) => {
    const body = inviteCreateRequestSchema.parse(request.body);
    const { invite, token } = o.invites.create(body);
    // Invitations open /s/e/<token>, guest door links /s/d/<token>.
    const path = invite.kind === 'door' ? `/s/d/${token}` : `/s/e/${token}`;
    const pub = o.shares.publicBase();
    return reply.code(201).send(
      inviteCreateResponseSchema.parse({
        invite,
        urls: {
          tailnet: `${tailnetBase(request, o.baseUrl)}${path}`,
          public: pub === null ? null : `${pub}${path}`,
        },
      }),
    );
  });

  app.post('/invites/:id/revoke', async (request) => {
    const { id } = inviteIdParamsSchema.parse(request.params);
    const invite = o.invites.revoke(id);
    if (!invite) throw new HttpError(404, 'not_found');
    return inviteResponseSchema.parse({ invite });
  });
};

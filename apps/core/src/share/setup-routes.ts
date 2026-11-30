import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  shareAllowRequestSchema,
  shareAllowResponseSchema,
  shareSetupAclSchema,
  shareSetupEmptyRequestSchema,
  shareSetupStartRequestSchema,
  shareSetupViewSchema,
} from '@hz/shared';
import { z } from 'zod';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import type { ShareSetupService } from './setup.js';

export interface ShareSetupRoutesOptions {
  now: Clock;
  setup: ShareSetupService;
  baseUrl: string | undefined;
}

/** Origin of the core in the tailnet: HZ_BASE_URL, else the Host of this request. */
function coreOrigin(request: FastifyRequest, baseUrl: string | undefined): string {
  if (baseUrl) return new URL(baseUrl).origin;
  const host = typeof request.headers.host === 'string' ? request.headers.host : '';
  return `https://${host.toLowerCase()}`;
}

/**
 * M26 /api/share-setup (admin session, module games). Reading is free; starting,
 * continuing, removing and allowing a server need step-up (they hand out a key, a token,
 * open Funnel or widen what an agent may do).
 */
export const shareSetupRoutes: FastifyPluginAsync<ShareSetupRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);

  app.get('/share-setup', async () => shareSetupViewSchema.parse(o.setup.view()));

  app.get('/share-setup/acl', async (request) => {
    z.strictObject({}).parse(request.query ?? {});
    return shareSetupAclSchema.parse(await o.setup.aclPreview(coreOrigin(request, o.baseUrl)));
  });

  app.post('/share-setup/start', { preHandler: stepUp }, async (request, reply) => {
    const body = shareSetupStartRequestSchema.parse(request.body);
    const view = o.setup.start(body.serverId, body.acl, coreOrigin(request, o.baseUrl));
    return reply.code(202).send(shareSetupViewSchema.parse(view));
  });

  app.post('/share-setup/continue', { preHandler: stepUp }, async (request, reply) => {
    shareSetupEmptyRequestSchema.parse(request.body ?? {});
    return reply.code(202).send(shareSetupViewSchema.parse(o.setup.resume()));
  });

  // 2026-11-30: switch the share capability of a server without a command on it.
  app.post('/share-setup/allow', { preHandler: stepUp }, async (request) => {
    const body = shareAllowRequestSchema.parse(request.body);
    return shareAllowResponseSchema.parse(await o.setup.allowServer(body.serverId, body.allow));
  });

  app.post('/share-setup/remove', { preHandler: stepUp }, async (request) => {
    shareSetupEmptyRequestSchema.parse(request.body ?? {});
    const { view } = await o.setup.remove();
    return shareSetupViewSchema.parse(view);
  });
};

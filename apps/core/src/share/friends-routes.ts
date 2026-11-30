import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  adminFriendCreateRequestListSchema,
  adminFriendCreateRequestResponseSchema,
  friendAdoptRequestSchema,
  friendCreateRequestParamsSchema,
  friendCreateRequestSchema,
  friendCreateResponseSchema,
  friendIdParamsSchema,
  friendListResponseSchema,
  friendResponseSchema,
  friendUpdateRequestSchema,
  okResponseSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import type { FriendCreateService } from './friend-create.js';
import type { FriendService } from './friends.js';
import type { ShareService } from './service.js';

export interface FriendRoutesOptions {
  now: Clock;
  friends: FriendService;
  shares: ShareService;
  /** M26b: friends' requests for own game servers. */
  friendCreate: FriendCreateService;
  baseUrl: string | undefined;
}

function tailnetBase(request: FastifyRequest, baseUrl: string | undefined): string {
  if (baseUrl) return baseUrl.replace(/\/+$/, '');
  const host = typeof request.headers.host === 'string' ? request.headers.host : '127.0.0.1';
  return `https://${host}`;
}

/**
 * M26 /api/friends (admin session from the global guard, module games). Everything that
 * hands out or changes access needs step-up: create, change rights, adopt a link, revoke,
 * new link. Deleting works only for revoked or expired friends (409 otherwise).
 */
export const friendRoutes: FastifyPluginAsync<FriendRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const f = o.friends;
  const urls = (request: FastifyRequest, token: string) => {
    const pub = o.shares.publicBase();
    return {
      tailnet: `${tailnetBase(request, o.baseUrl)}/s/${token}`,
      public: pub === null ? null : `${pub}/s/${token}`,
    };
  };
  const idOf = (params: unknown): string => friendIdParamsSchema.parse(params).id;
  const found = <T>(v: T | null): T => {
    if (v === null) throw new HttpError(404, 'not_found');
    return v;
  };

  app.get('/friends', async () => friendListResponseSchema.parse({ friends: f.list() }));

  app.post('/friends', { preHandler: stepUp }, async (request, reply) => {
    const body = friendCreateRequestSchema.parse(request.body);
    const { friend, token } = await f.create(body);
    return reply
      .code(201)
      .send(friendCreateResponseSchema.parse({ friend, urls: urls(request, token) }));
  });

  app.put('/friends/:id', { preHandler: stepUp }, async (request) => {
    const id = idOf(request.params);
    const body = friendUpdateRequestSchema.parse(request.body);
    return friendResponseSchema.parse({ friend: found(await f.update(id, body)) });
  });

  app.post('/friends/:id/adopt', { preHandler: stepUp }, async (request) => {
    const id = idOf(request.params);
    const { shareId } = friendAdoptRequestSchema.parse(request.body);
    return friendResponseSchema.parse({ friend: found(f.adopt(id, shareId)) });
  });

  app.post('/friends/:id/revoke', { preHandler: stepUp }, async (request) => {
    const id = idOf(request.params);
    return friendResponseSchema.parse({ friend: found(f.revoke(id)) });
  });

  app.post('/friends/:id/link', { preHandler: stepUp }, async (request) => {
    const id = idOf(request.params);
    const { friend, token } = found(f.newLink(id));
    return friendCreateResponseSchema.parse({ friend, urls: urls(request, token) });
  });

  // M26b: requests for own game servers. Approve/reject hand out or refuse access: step-up.
  app.get('/friends/create-requests', async () =>
    adminFriendCreateRequestListSchema.parse({ requests: o.friendCreate.list() }),
  );

  app.post('/friends/create-requests/:id/approve', { preHandler: stepUp }, async (request) => {
    const { id } = friendCreateRequestParamsSchema.parse(request.params);
    return adminFriendCreateRequestResponseSchema.parse({
      request: await o.friendCreate.approve(id),
    });
  });

  app.post('/friends/create-requests/:id/reject', { preHandler: stepUp }, async (request) => {
    const { id } = friendCreateRequestParamsSchema.parse(request.params);
    return adminFriendCreateRequestResponseSchema.parse({ request: o.friendCreate.reject(id) });
  });

  app.delete('/friends/:id', async (request) => {
    const result = f.remove(idOf(request.params));
    if (result === 'not_found') throw new HttpError(404, 'not_found');
    if (result === 'active') throw new HttpError(409, 'conflict');
    return okResponseSchema.parse({ ok: true });
  });
};

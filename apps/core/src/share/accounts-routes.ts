import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  friendAccessRequestSchema,
  friendServerAclRequestSchema,
  friendServerIdParamsSchema,
  friendServerOverviewSchema,
  friendCreateResponseSchema,
  friendIdParamsSchema,
  friendResponseSchema,
  okResponseSchema,
  roleCreateRequestSchema,
  roleIdParamsSchema,
  roleListResponseSchema,
  roleResponseSchema,
  roleUpdateRequestSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import type { AccountService } from './accounts.js';
import type { FriendServerService } from './friend-servers.js';
import type { ShareService } from './service.js';

export interface AccountRoutesOptions {
  now: Clock;
  accounts: AccountService;
  shares: ShareService;
  baseUrl: string | undefined;
  /** M45: servers of friends. */
  friendServers?: FriendServerService;
}

function tailnetBase(request: FastifyRequest, baseUrl: string | undefined): string {
  if (baseUrl) return baseUrl.replace(/\/+$/, '');
  const host = typeof request.headers.host === 'string' ? request.headers.host : '127.0.0.1';
  return `https://${host}`;
}

/**
 * M44 accounts and roles (admin session from the global guard, module games). Everything
 * that hands out or widens access needs step-up: roles, rights of an account, unlocking
 * and the password link. Locking and logging out only take access away: no step-up, so
 * the admin can react at once.
 */
export const accountRoutes: FastifyPluginAsync<AccountRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const a = o.accounts;
  const idOf = (params: unknown): string => friendIdParamsSchema.parse(params).id;

  app.get('/accounts/roles', async () => roleListResponseSchema.parse({ roles: a.roles() }));

  app.post('/accounts/roles', { preHandler: stepUp }, async (request, reply) => {
    const body = roleCreateRequestSchema.parse(request.body);
    return reply.code(201).send(roleResponseSchema.parse({ role: a.createRole(body) }));
  });

  app.put('/accounts/roles/:roleId', { preHandler: stepUp }, async (request) => {
    const { roleId } = roleIdParamsSchema.parse(request.params);
    const body = roleUpdateRequestSchema.parse(request.body);
    return roleResponseSchema.parse({ role: a.updateRole(roleId, body) });
  });

  app.delete('/accounts/roles/:roleId', { preHandler: stepUp }, async (request) => {
    const { roleId } = roleIdParamsSchema.parse(request.params);
    a.deleteRole(roleId);
    return okResponseSchema.parse({ ok: true });
  });

  app.put('/friends/:id/access', { preHandler: stepUp }, async (request) => {
    const id = idOf(request.params);
    const { roleId, print } = friendAccessRequestSchema.parse(request.body);
    return friendResponseSchema.parse({ friend: a.setAccess(id, roleId, print) });
  });

  app.post('/friends/:id/disable', async (request) =>
    friendResponseSchema.parse({ friend: a.disable(idOf(request.params)) }),
  );

  app.post('/friends/:id/enable', { preHandler: stepUp }, async (request) =>
    friendResponseSchema.parse({ friend: a.enable(idOf(request.params)) }),
  );

  app.post('/friends/:id/logout', async (request) =>
    friendResponseSchema.parse({ friend: a.logoutAll(idOf(request.params)) }),
  );

  // M45: servers of friends. The tailnet rule and removing need step-up.
  const fs = o.friendServers;
  if (fs) {
    app.get('/accounts/servers', async () => friendServerOverviewSchema.parse(await fs.overview()));
    app.post('/accounts/servers/acl', { preHandler: stepUp }, async (request) => {
      const { mode } = friendServerAclRequestSchema.parse(request.body);
      return friendServerOverviewSchema.parse(await fs.setAcl(mode));
    });
    app.delete('/accounts/servers/:id', { preHandler: stepUp }, async (request) => {
      const { id } = friendServerIdParamsSchema.parse(request.params);
      return friendServerOverviewSchema.parse(await fs.adminRemove(id));
    });
  }

  app.post('/friends/:id/reset', { preHandler: stepUp }, async (request) => {
    const { friend, token } = a.resetLink(idOf(request.params));
    const pub = o.shares.publicBase();
    return friendCreateResponseSchema.parse({
      friend,
      urls: {
        tailnet: `${tailnetBase(request, o.baseUrl)}/s/${token}`,
        public: pub === null ? null : `${pub}/s/${token}`,
      },
    });
  });
};

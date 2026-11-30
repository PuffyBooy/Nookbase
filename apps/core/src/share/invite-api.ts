import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  DOOR_GUEST_PER_MIN,
  doorGuestOpenRequestSchema,
  doorGuestStateSchema,
  friendInviteRedeemSchema,
  friendPortalSchema,
  inviteAcceptRequestSchema,
  inviteAcceptResponseSchema,
  inviteInfoSchema,
  sharePrintParamsSchema,
  sharePrintStatusSchema,
  sharePrintUploadQuerySchema,
} from '@hz/shared';
import { FailureLimiter, loginLimits } from '../auth/rate-limit.js';
import type { Clock } from '../clock.js';
import type { PrintJobService } from '../printer/jobs.js';
import type { StoredFriend } from './friends.js';
import type { InviteService } from './invites.js';
import { WindowLimiter } from './limits.js';
import type { FriendPortalService } from './portal.js';
import {
  SHARE_IP_LIMIT,
  SHARE_LIMIT_WINDOW_MS,
  SHARE_TOKEN_LIMIT,
  ShareError,
  strictOut,
  type ShareVia,
} from './service.js';

const emptyQuery = z.strictObject({});

export interface InviteApiOptions {
  invites: InviteService;
  portal: FriendPortalService;
  now: Clock;
  via: ShareVia;
  token: (request: FastifyRequest) => string | undefined;
  ip: (request: FastifyRequest) => string;
  /** Friend auth with the friend API's limits (friend-routes.ts friendOf). */
  friendOf: (request: FastifyRequest) => Promise<{ friend: StoredFriend; ip: string }>;
  printJobs?: PrintJobService | undefined;
}

interface InviteLimits {
  failures: FailureLimiter;
  ipLimit: WindowLimiter;
  tokenLimit: WindowLimiter;
  doorIp: WindowLimiter;
  doorPress: WindowLimiter;
}

const LIMITS = new WeakMap<InviteService, InviteLimits>();

/**
 * One set of limiters per InviteService, shared by both mounts (tailnet `/s/api` and
 * gateway `/api/share-gateway`): a link gets its budget once, not once per way in.
 */
export function inviteLimits(inv: InviteService, now: Clock): InviteLimits {
  let l = LIMITS.get(inv);
  if (!l) {
    l = {
      failures: new FailureLimiter(loginLimits, now),
      ipLimit: new WindowLimiter(SHARE_IP_LIMIT, SHARE_LIMIT_WINDOW_MS, now),
      tokenLimit: new WindowLimiter(SHARE_TOKEN_LIMIT, SHARE_LIMIT_WINDOW_MS, now),
      doorIp: new WindowLimiter(SHARE_IP_LIMIT, SHARE_LIMIT_WINDOW_MS, now),
      doorPress: new WindowLimiter(DOOR_GUEST_PER_MIN, SHARE_LIMIT_WINDOW_MS, now),
    };
    LIMITS.set(inv, l);
  }
  return l;
}

/**
 * M39 Teil 2 routes of the friend API (tailnet `/s/api`, gateway `/api/share-gateway`):
 * redeeming invitations, the friend's own print access and the guest door link. Each
 * kind of token has its own hash domain, so a token of one kind finds nothing on the
 * routes of another (404). Unknown tokens count as failures per IP (guessing).
 */
export async function inviteApi(app: FastifyInstance, o: InviteApiOptions): Promise<void> {
  const inv = o.invites;
  const { failures, ipLimit, tokenLimit, doorIp, doorPress } = inviteLimits(inv, o.now);

  /** Limits per IP and token, and the guessing guard; then runs `fn`. */
  async function guarded<T>(
    request: FastifyRequest,
    limit: WindowLimiter,
    fn: (token: string | undefined, ip: string) => Promise<T> | T,
  ): Promise<T> {
    const ip = o.ip(request);
    const blocked = failures.check(ip);
    if (blocked.blocked) {
      throw new ShareError(429, 'rate_limited', { retryAfter: blocked.retryAfter });
    }
    const wait = limit.hit(ip);
    if (wait !== null) throw new ShareError(429, 'rate_limited', { retryAfter: wait });
    const token = o.token(request);
    if (token !== undefined && token !== '') {
      const w = tokenLimit.hit(inv.tokenKey(token));
      if (w !== null) throw new ShareError(429, 'rate_limited', { retryAfter: w });
    }
    try {
      return await fn(token, ip);
    } catch (err) {
      if (err instanceof ShareError && err.code === 'not_found') failures.fail(ip);
      throw err;
    }
  }

  // ---- invitation page (/s/e/<token>) ----------------------------------------------

  app.get('/invite', async (request) => {
    emptyQuery.parse(request.query ?? {});
    return guarded(request, ipLimit, (token) => strictOut(inviteInfoSchema, inv.info(token)));
  });

  app.post('/invite/accept', async (request) => {
    const { name } = inviteAcceptRequestSchema.parse(request.body);
    return guarded(request, ipLimit, async (token, ip) =>
      strictOut(inviteAcceptResponseSchema, { token: await inv.accept(token, name, ip) }),
    );
  });

  // ---- friend portal: redeem an invitation, own print access --------------------------

  app.post('/friend/invite', async (request) => {
    const { invite } = friendInviteRedeemSchema.parse(request.body);
    const { friend, ip } = await o.friendOf(request);
    const blocked = failures.check(ip);
    if (blocked.blocked) {
      throw new ShareError(429, 'rate_limited', { retryAfter: blocked.retryAfter });
    }
    let fresh: StoredFriend;
    try {
      fresh = await inv.redeemFor(friend, invite, ip);
    } catch (err) {
      if (err instanceof ShareError && err.code === 'not_found') failures.fail(ip);
      throw err;
    }
    return strictOut(friendPortalSchema, o.portal.portal(fresh, ip, o.via));
  });

  const jobs = o.printJobs;
  if (jobs) {
    const ownPrint = async (request: FastifyRequest) => {
      const { friend, ip } = await o.friendOf(request);
      const owner = inv.ownPrint(friend);
      if (!owner) throw new ShareError(403, 'forbidden');
      return { friend, owner, ip };
    };
    app.get('/friend/print', async (request) => {
      emptyQuery.parse(request.query ?? {});
      const { owner } = await ownPrint(request);
      return strictOut(sharePrintStatusSchema, jobs.friendStatus(owner));
    });
    // Uploads and withdrawals only reach the core in the tailnet: the gateway has no
    // route for them (bodies there are 4 KB at most).
    app.post('/friend/print', async (request, reply) => {
      const { owner } = await ownPrint(request);
      const { name } = sharePrintUploadQuerySchema.parse(request.query ?? {});
      if (request.headers['content-type'] !== 'application/octet-stream') {
        throw new ShareError(400, 'invalid_input');
      }
      const declared = Number(request.headers['content-length']);
      await jobs.submit(owner, name, declared, request.body as Readable);
      return reply.code(201).send(strictOut(sharePrintStatusSchema, jobs.friendStatus(owner)));
    });
    app.delete('/friend/print/:jobId', async (request) => {
      const { owner } = await ownPrint(request);
      const { jobId } = sharePrintParamsSchema.parse(request.params);
      await jobs.withdraw(owner, jobId);
      return strictOut(sharePrintStatusSchema, jobs.friendStatus(owner));
    });
  }

  // ---- guest door link (/s/d/<token>) -------------------------------------------------

  app.get('/door', async (request) => {
    emptyQuery.parse(request.query ?? {});
    return guarded(request, doorIp, (token) =>
      strictOut(doorGuestStateSchema, inv.doorState(token)),
    );
  });

  app.post('/door/open', async (request) => {
    doorGuestOpenRequestSchema.parse(request.body);
    return guarded(request, doorIp, async (token, ip) => {
      // Presses per link and minute (on top of the door's own 10 s interval).
      if (token !== undefined && token !== '') {
        const w = doorPress.hit(inv.tokenKey(token));
        if (w !== null) throw new ShareError(429, 'rate_limited', { retryAfter: w });
      }
      return strictOut(doorGuestStateSchema, await inv.doorOpen(token, ip));
    });
  });
}

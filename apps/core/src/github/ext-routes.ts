import fastifyRateLimit from '@fastify/rate-limit';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import {
  deployResponseSchema,
  githubIdParamsSchema,
  githubJobParamsSchema,
  githubNotifyRequestSchema,
  githubNotifySecretResponseSchema,
  githubNotifySettingsRequestSchema,
  githubNotifySettingsSchema,
  githubPermissionReportSchema,
  githubRepoNumberParamsSchema,
  githubRunParamsSchema,
  githubWorkflowParamsSchema,
  jobListResponseSchema,
  jobLogResponseSchema,
  okResponseSchema,
  pullListResponseSchema,
  previewListResponseSchema,
  previewResponseSchema,
  pullMergeResponseSchema,
  releaseCreateRequestSchema,
  releaseDeployRequestSchema,
  releaseListResponseSchema,
  releaseResponseSchema,
  repoOptionsRequestSchema,
  repoOptionsSchema,
  repoWriteRequestSchema,
  repoWriteResponseSchema,
  runListResponseSchema,
  updateScanResponseSchema,
  workflowDispatchRequestSchema,
  workflowListResponseSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { servers } from '../db/schema.js';
import { HttpError, sendError } from '../http/errors.js';
import { readRepoOptions, writeRepoOptions } from './automation.js';
import type { GithubExt } from './ext.js';
import { isTailnetOrLoopback } from './notify.js';
import type { GithubService } from './service.js';

/** Notify hints per source IP and minute; more are refused with 429. */
const NOTIFY_IP_LIMIT = 30;

export interface GithubExtRoutesOptions {
  db: Db;
  now: Clock;
  github: GithubService;
  ext: GithubExt;
}

/**
 * M25 routes under /api/github (module gate: off = 404). Admin session
 * everywhere; switching write access on, merging, creating a release and
 * deploying a release need step-up. Writing routes refuse with 403 before any
 * request leaves the core when write access of the repo is off.
 */
export const githubExtRoutes: FastifyPluginAsync<GithubExtRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const { github: g, ext } = o;
  const audit = (action: string, target: string | null, details?: Record<string, unknown>): void =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target, ...(details ? { details } : {}) });

  // ---- permissions ---------------------------------------------------------------

  app.get('/github/permissions', async () => {
    const report = ext.report();
    if (!report) throw new HttpError(404, 'not_found');
    return githubPermissionReportSchema.parse(report);
  });

  app.post('/github/permissions/check', async () =>
    githubPermissionReportSchema.parse(await ext.check()),
  );

  // ---- write access ----------------------------------------------------------------

  app.put('/github/repos/:id/write', async (request, reply) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    const { enabled } = repoWriteRequestSchema.parse(request.body);
    const row = g.repoRow(id);
    if (!row) throw new HttpError(404, 'not_found');
    // Switching on needs step-up; switching off is always allowed.
    if (enabled && !hasStepUp(request, o.now)) return sendError(reply, 403, 'step_up_required');
    g.setWriteEnabled(id, enabled);
    audit(enabled ? 'github.write_enabled' : 'github.write_disabled', id, {
      fullName: row.fullName,
    });
    return repoWriteResponseSchema.parse({ repoId: id, enabled: g.writeEnabled(id) });
  });

  // ---- pull requests -----------------------------------------------------------------

  app.get('/github/pulls', async () => pullListResponseSchema.parse(await ext.pulls()));

  app.post('/github/repos/:id/pulls/:number/merge', { preHandler: stepUp }, async (request) => {
    const { id, number } = githubRepoNumberParamsSchema.parse(request.params);
    return pullMergeResponseSchema.parse(await ext.merge(id, number));
  });

  app.post('/github/repos/:id/pulls/:number/update-branch', async (request) => {
    const { id, number } = githubRepoNumberParamsSchema.parse(request.params);
    await ext.updateBranch(id, number);
    return okResponseSchema.parse({ ok: true });
  });

  app.post('/github/repos/:id/pulls/:number/close', async (request) => {
    const { id, number } = githubRepoNumberParamsSchema.parse(request.params);
    await ext.close(id, number);
    return okResponseSchema.parse({ ok: true });
  });

  // ---- actions -------------------------------------------------------------------------

  app.get('/github/repos/:id/runs', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    return runListResponseSchema.parse({ runs: await ext.runs(id) });
  });

  app.get('/github/repos/:id/runs/:runId/jobs', async (request) => {
    const { id, runId } = githubRunParamsSchema.parse(request.params);
    return jobListResponseSchema.parse({ jobs: await ext.jobs(id, runId) });
  });

  app.get('/github/repos/:id/jobs/:jobId/log', async (request) => {
    const { id, jobId } = githubJobParamsSchema.parse(request.params);
    return jobLogResponseSchema.parse(await ext.jobLog(id, jobId));
  });

  app.post('/github/repos/:id/runs/:runId/rerun-failed', async (request) => {
    const { id, runId } = githubRunParamsSchema.parse(request.params);
    await ext.rerunFailed(id, runId);
    return okResponseSchema.parse({ ok: true });
  });

  app.get('/github/repos/:id/workflows', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    return workflowListResponseSchema.parse({ workflows: await ext.workflows(id) });
  });

  app.post('/github/repos/:id/workflows/:workflowId/dispatch', async (request) => {
    const { id, workflowId } = githubWorkflowParamsSchema.parse(request.params);
    const body = workflowDispatchRequestSchema.parse(request.body ?? {});
    await ext.dispatch(id, workflowId, body);
    return okResponseSchema.parse({ ok: true });
  });

  // ---- releases ------------------------------------------------------------------------

  app.get('/github/repos/:id/releases', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    return releaseListResponseSchema.parse(await ext.releases(id));
  });

  app.post('/github/repos/:id/releases', { preHandler: stepUp }, async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    const { targetId } = releaseCreateRequestSchema.parse(request.body);
    return releaseResponseSchema.parse({ release: await ext.createRelease(id, targetId) });
  });

  app.post('/github/targets/:id/release-deploy', { preHandler: stepUp }, async (request, reply) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    const { tag } = releaseDeployRequestSchema.parse(request.body);
    const deploy = await ext.releaseDeploy(id, tag);
    audit('github.release_deploy', id, { tag, sha: deploy.sha, deployId: deploy.id });
    return reply.code(202).send(deployResponseSchema.parse({ deploy }));
  });

  // ---- per-repo options ------------------------------------------------------------------

  app.get('/github/repos/:id/options', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    if (!g.repoRow(id)) throw new HttpError(404, 'not_found');
    return repoOptionsSchema.parse(readRepoOptions(o.db, id));
  });

  app.put('/github/repos/:id/options', async (request, reply) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    const next = repoOptionsRequestSchema.parse(request.body);
    const row = g.repoRow(id);
    if (!row) throw new HttpError(404, 'not_found');
    const cur = readRepoOptions(o.db, id);
    // Previews run PR code on a server: choosing (or changing) the server needs step-up.
    if (
      next.previewServerId !== null &&
      next.previewServerId !== cur.previewServerId &&
      !hasStepUp(request, o.now)
    )
      return sendError(reply, 403, 'step_up_required');
    if (
      next.previewServerId !== null &&
      !o.db
        .select({ id: servers.id })
        .from(servers)
        .where(eq(servers.id, next.previewServerId))
        .get()
    )
      throw new HttpError(404, 'not_found');
    writeRepoOptions(o.db, id, next, o.now());
    audit('github.repo_options', id, { fullName: row.fullName, ...next });
    return repoOptionsSchema.parse(readRepoOptions(o.db, id));
  });

  // ---- update PRs --------------------------------------------------------------------------

  app.get('/github/repos/:id/updates', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    if (!g.repoRow(id)) throw new HttpError(404, 'not_found');
    return updateScanResponseSchema.parse(ext.updater.last(id));
  });

  app.post('/github/repos/:id/updates/scan', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    return updateScanResponseSchema.parse(await ext.updater.scan(id));
  });

  // ---- previews ----------------------------------------------------------------------------

  app.get('/github/previews', async () =>
    previewListResponseSchema.parse({ previews: ext.previews.list() }),
  );

  app.post(
    '/github/repos/:id/pulls/:number/preview',
    { preHandler: stepUp },
    async (request, reply) => {
      const { id, number } = githubRepoNumberParamsSchema.parse(request.params);
      const preview = await ext.previews.create(id, number);
      return reply.code(202).send(previewResponseSchema.parse({ preview }));
    },
  );

  app.delete('/github/previews/:id', async (request) => {
    const { id } = githubIdParamsSchema.parse(request.params);
    await ext.previews.remove(id, 'admin', 'manual');
    return okResponseSchema.parse({ ok: true });
  });

  // ---- "Push aus dem CI" ---------------------------------------------------------------------

  app.get('/github/notify/settings', async () =>
    githubNotifySettingsSchema.parse(ext.notify.settings()),
  );

  app.put('/github/notify/settings', async (request, reply) => {
    const { enabled } = githubNotifySettingsRequestSchema.parse(request.body);
    // Switching on needs step-up; switching off is always allowed.
    if (enabled && !hasStepUp(request, o.now)) return sendError(reply, 403, 'step_up_required');
    ext.notify.setEnabled(enabled);
    audit(enabled ? 'github.notify_enabled' : 'github.notify_disabled', null);
    return githubNotifySettingsSchema.parse(ext.notify.settings());
  });

  app.post('/github/notify/secret', { preHandler: stepUp }, async () => {
    const secret = ext.notify.rotateSecret();
    audit('github.notify_secret', null);
    return githubNotifySecretResponseSchema.parse({ secret });
  });

  // Own scope so the rate limit (per source IP) covers only the public notify hook.
  await app.register(async (scoped) => {
    await scoped.register(fastifyRateLimit, {
      max: NOTIFY_IP_LIMIT,
      timeWindow: 60_000,
      hook: 'onRequest',
      keyGenerator: (request) => request.ip,
      errorResponseBuilder: (_request, ctx) => ({
        statusCode: 429,
        ok: false,
        error: 'rate_limited',
        retryAfter: Math.max(1, Math.ceil(ctx.ttl / 1000)),
      }),
    });
    /**
     * Public (no session) but tailnet only and HMAC-signed. Only a hint to poll;
     * the answer never says whether the repo is tracked.
     */
    scoped.post('/github/notify', async (request, reply) => {
      if (
        request.headers['tailscale-funnel-request'] !== undefined ||
        !isTailnetOrLoopback(request.ip)
      )
        return sendError(reply, 403, 'forbidden');
      if (!ext.notify.settings().enabled) throw new HttpError(404, 'not_found');
      const parsed = githubNotifyRequestSchema.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 401, 'unauthorized');
      const verdict = ext.notify.verify(
        request.headers['x-hz-timestamp'],
        request.headers['x-hz-signature'],
        parsed.data.repo,
      );
      if (verdict === 'off') throw new HttpError(404, 'not_found');
      if (verdict !== 'ok') return sendError(reply, 401, 'unauthorized');
      const repo = g
        .repoList()
        .find((r) => r.fullName.toLowerCase() === parsed.data.repo.toLowerCase());
      if (repo && g.hasToken() && ext.notify.mayPoll(repo.id)) {
        g.poll().catch(() => undefined);
      }
      return reply.code(202).send(okResponseSchema.parse({ ok: true }));
    });
  });
};

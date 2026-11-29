import type { FastifyPluginAsync } from 'fastify';
import {
  deployResponseSchema,
  githubIdParamsSchema,
  githubJobParamsSchema,
  githubPermissionReportSchema,
  githubRepoNumberParamsSchema,
  githubRunParamsSchema,
  githubWorkflowParamsSchema,
  jobListResponseSchema,
  jobLogResponseSchema,
  okResponseSchema,
  pullListResponseSchema,
  pullMergeResponseSchema,
  releaseCreateRequestSchema,
  releaseDeployRequestSchema,
  releaseListResponseSchema,
  releaseResponseSchema,
  repoWriteRequestSchema,
  repoWriteResponseSchema,
  runListResponseSchema,
  workflowDispatchRequestSchema,
  workflowListResponseSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError, sendError } from '../http/errors.js';
import type { GithubExt } from './ext.js';
import type { GithubService } from './service.js';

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
};

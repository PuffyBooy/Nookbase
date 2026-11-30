import type { FastifyPluginAsync } from 'fastify';
import {
  stackApplyDataSchema,
  stackImagesRequestSchema,
  stackJobResponseSchema,
  stackParamsSchema,
  stackPinnedResponseSchema,
  stackPreviewResponseSchema,
  stackRevisionParamsSchema,
  stackRevisionResponseSchema,
  stackRevisionsResponseSchema,
  stackTagsQuerySchema,
  stackTagsResponseSchema,
  stackTemplateDraftResponseSchema,
  stackUpdateAdviceRequestSchema,
  stackUpdateAdviceResponseSchema,
  type StackApplyOutcome,
  type StackImages,
  type StackJob,
  type StackRevision,
  type StackRevisionReason,
  type StackSnapshotData,
  type StackUpdateAdvice,
  type StackUpdateAdviceRequest,
} from '@hz/shared';
import type { AgentHub } from '../agents/hub.js';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import type { ContainerService } from '../containers/service.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { ContainerRow } from '../db/schema.js';
import { HttpError } from '../http/errors.js';
import type { ServerService } from '../servers/service.js';
import { isProtected } from '../throttle/service.js';
import {
  parseImageRef,
  RegistryClient,
  RegistryError,
  type FetchLike,
  type ImageRef,
} from './registry.js';
import {
  agentSnapshot,
  filesChanged,
  recordFromAgent,
  pinnedRef,
  preview,
  revisionImages,
  repoOf,
  RevisionStore,
} from './revisions.js';
import { DOCKER_TEXTS, dockerHttpError } from './routes.js';
import { stackTemplateDraft } from './stack-template.js';

/**
 * M24 "Docker schnell wechseln" (contract: @hz/shared api/stack-revisions.ts).
 * Admin session for every route (global guard). Same guards as the M23 stack
 * actions; nothing from a request body reaches the agent except validated image
 * references (and the agent checks the services again).
 */

/** up (pulls missing images, 10 min) + gate (3 min) + rollback up + gate, with margin. */
export const APPLY_TIMEOUT_MS = 30 * 60_000;
/** Downtime during a job is intended (no alert, no self-heal). */
const JOB_INTENT_MS = APPLY_TIMEOUT_MS;
const SETTLE_MS = 60_000;

/** Fixed German texts (never agent output). */
export const REVISION_TEXTS = {
  applied: 'Neue Version läuft',
  rolledBack: 'Neue Version war nicht gesund, die letzte gute Version läuft wieder',
  rollbackFailed: 'Neue Version war nicht gesund und der Rollback hat nicht geklappt',
  failed: 'Wechsel fehlgeschlagen, am Stack wurde nichts geändert',
  busy: 'Für diesen Stack läuft schon ein Wechsel',
  filesChanged:
    'Die Compose-Datei wurde seit dieser Version geändert: nur die Images werden zurückgeholt',
  notRestorable: (s: string) => `${s}: lokal gebaut, kein Digest, bleibt wie jetzt`,
  noDigest: 'Kein Dienst hat einen Registry-Digest (lokal gebaute Images)',
  registryNotAllowed: 'Tags gibt es nur für Docker Hub, ghcr.io, lscr.io und quay.io',
  registryFailed: 'Registry nicht erreichbar',
  registryNotFound: 'Image in der Registry nicht gefunden',
  sameImageOnly: 'Nur ein anderer Tag desselben Images',
  unknownTag: 'Diesen Tag gibt es in der Registry nicht',
} as const;

/** "Lohnt sich das Update?": registered by the AI module; without it the route is 404. */
export type StackUpdateAdvisor = (
  input: StackUpdateAdviceRequest & { serverId: string; project: string; image: string },
) => Promise<StackUpdateAdvice>;

export interface RevisionRoutesOptions {
  db: Db;
  now: Clock;
  containers: ContainerService;
  servers: ServerService;
  hub: AgentHub;
  alerts?: AlertService;
  gameIdOf?: (row: ContainerRow) => string | null;
  registryFetch?: FetchLike;
  store?: RevisionStore;
  /** Extension point for the AI slice. */
  advisor?: () => StackUpdateAdvisor | null;
}

const REASON: Record<StackJob['kind'], StackRevisionReason> = {
  switch: 'switch',
  images: 'images',
  pin: 'pin',
  unpin: 'unpin',
};

export const revisionRoutes: FastifyPluginAsync<RevisionRoutesOptions> = async (app, o) => {
  const store = o.store ?? new RevisionStore(o.db, o.now);
  const registry = new RegistryClient({
    ...(o.registryFetch ? { fetch: o.registryFetch } : {}),
    now: o.now,
  });
  const jobs = new Map<string, StackJob>();
  const jobKey = (serverId: string, project: string) => `${serverId}/${project}`;
  const audit = (action: string, target: string, details: Record<string, unknown>): void =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target, details });
  const isGame = (row: ContainerRow): boolean =>
    row.gameLabel !== null || (o.gameIdOf?.(row) ?? null) !== null;

  /** The M23 stack guards: server, project from the inventory, protection, games, agent. */
  function stackOf(params: unknown) {
    const p = (params ?? {}) as Record<string, unknown>;
    const { serverId, project } = stackParamsSchema.parse({
      serverId: p.serverId,
      project: p.project,
    });
    const server = o.servers.row(serverId);
    if (!server) throw new HttpError(404, 'not_found');
    const rows = o.containers
      .projectIds({ id: '', serverId, composeProject: project })
      .map((id) => o.containers.row(id))
      .filter((r): r is ContainerRow => r !== undefined);
    if (rows.length === 0) throw new HttpError(404, 'not_found');
    if (rows.some(isProtected)) throw new HttpError(403, 'forbidden');
    if (rows.some(isGame)) throw new HttpError(409, 'conflict', undefined, DOCKER_TEXTS.gameStack);
    return { server, project, rows };
  }

  function connected(serverId: string): void {
    if (!o.hub.isConnected(serverId)) throw new HttpError(409, 'agent_offline');
  }

  const snapshot = (serverId: string, project: string) => agentSnapshot(o.hub, serverId, project);
  const saveCurrent = (serverId: string, project: string, reason: StackRevisionReason) =>
    recordFromAgent(o.hub, store, serverId, project, reason);

  const messageOf = (outcome: StackApplyOutcome): string =>
    outcome === 'applied'
      ? REVISION_TEXTS.applied
      : outcome === 'rolled_back'
        ? REVISION_TEXTS.rolledBack
        : REVISION_TEXTS.rollbackFailed;

  function alert(serverId: string, serverName: string, project: string, job: StackJob): void {
    const alerts = o.alerts;
    if (!alerts) return;
    const key = `stack.${serverId}.${project}`;
    if (job.status === 'applied') {
      if (alerts.active(key)) {
        alerts.resolve(key, { title: `Stack ${project} läuft wieder`, body: serverName });
      }
      return;
    }
    if (job.status === 'rolled_back' || job.status === 'rollback_failed') {
      alerts.raise(
        key,
        job.status === 'rolled_back' ? 'warn' : 'crit',
        job.status === 'rolled_back'
          ? `Stack ${project}: zurück auf die letzte gute Version`
          : `Stack ${project}: Wechsel und Rollback fehlgeschlagen`,
        `${serverName}: ${job.message ?? ''}`.slice(0, 500),
        serverId,
        'container',
      );
    }
  }

  /**
   * Starts a job in the background: baseline revision, stack.apply (up, gate,
   * rollback to the previous override), revision of the result, alert.
   */
  async function startJob(
    params: unknown,
    kind: StackJob['kind'],
    imagesFor: (snap: StackSnapshotData) => StackImages | Promise<StackImages>,
    targetRevisionId: string | null = null,
  ): Promise<StackJob> {
    const { server, project, rows } = stackOf(params);
    connected(server.id);
    const k = jobKey(server.id, project);
    if (jobs.get(k)?.status === 'running') {
      throw new HttpError(409, 'busy', undefined, REVISION_TEXTS.busy);
    }
    const job: StackJob = {
      kind,
      status: 'running',
      startedAt: o.now(),
      finishedAt: null,
      targetRevisionId,
      message: null,
    };
    // Reserve the stack before the first await: a second request gets 409 busy.
    const previous = jobs.get(k);
    jobs.set(k, job);
    let images: StackImages;
    try {
      const { snap } = await saveCurrent(server.id, project, 'manual');
      images = await imagesFor(snap);
    } catch (err) {
      if (previous) jobs.set(k, previous);
      else jobs.delete(k);
      throw err;
    }
    const details = { serverId: server.id, project, images, targetRevisionId };
    audit(`docker.stack.${kind}`, server.id, details);
    for (const r of rows) o.containers.setIntent(r.id, 'restart', JOB_INTENT_MS);

    void (async () => {
      let done: StackJob;
      try {
        const data = stackApplyDataSchema.parse(
          await o.hub.call(
            server.id,
            'stack.apply',
            { project, images, rollback: null },
            { timeoutMs: APPLY_TIMEOUT_MS },
          ),
        );
        if (data.snapshot) {
          store.record(
            server.id,
            project,
            data.snapshot,
            REASON[kind],
            data.outcome === 'applied' ? 'good' : 'unknown',
          );
        }
        if (data.outcome !== 'applied' && targetRevisionId) {
          store.setStatus(server.id, project, targetRevisionId, 'failed');
        }
        done = { ...job, status: data.outcome, message: messageOf(data.outcome) };
        if (data.outcome !== 'applied') {
          audit(`docker.stack.${kind}_rolled_back`, server.id, {
            ...details,
            outcome: data.outcome,
          });
        }
      } catch (err) {
        const e = dockerHttpError(err);
        audit(`docker.stack.${kind}_failed`, server.id, { ...details, error: e.code });
        done = { ...job, status: 'failed', message: REVISION_TEXTS.failed };
      }
      done.finishedAt = o.now();
      jobs.set(k, done);
      for (const r of rows) o.containers.setIntent(r.id, 'restart', SETTLE_MS);
      alert(server.id, server.name, project, done);
    })();
    return job;
  }

  // ---- revisions ---------------------------------------------------------------------

  app.get('/stacks/pinned', async () =>
    stackPinnedResponseSchema.parse({
      stacks: store.pinned().filter((x) => o.servers.row(x.serverId) !== undefined),
    }),
  );

  app.get('/servers/:serverId/stacks/:project/revisions', async (request) => {
    const { server, project } = stackOf(request.params);
    return stackRevisionsResponseSchema.parse({
      revisions: store.list(server.id, project),
      job: jobs.get(jobKey(server.id, project)) ?? null,
    });
  });

  app.post('/servers/:serverId/stacks/:project/revisions', async (request, reply) => {
    const { server, project } = stackOf(request.params);
    connected(server.id);
    const { revision } = await saveCurrent(server.id, project, 'manual');
    audit('docker.stack.revision_saved', server.id, { serverId: server.id, project });
    return reply.code(201).send(stackRevisionResponseSchema.parse({ revision }));
  });

  function revisionOf(params: unknown): StackRevision {
    const { serverId, project, revisionId } = stackRevisionParamsSchema.parse(params);
    const rev = store.get(serverId, project, revisionId);
    if (!rev) throw new HttpError(404, 'not_found');
    return rev;
  }

  function switchPlan(rev: StackRevision, snap: StackSnapshotData) {
    const names = new Set(snap.services.map((s) => s.service));
    const { images, missing } = revisionImages(rev, names);
    const warnings = missing.map(REVISION_TEXTS.notRestorable);
    if (filesChanged(rev, snap)) warnings.unshift(REVISION_TEXTS.filesChanged);
    return { images, warnings };
  }

  app.post('/servers/:serverId/stacks/:project/revisions/:revisionId/preview', async (request) => {
    const { server, project } = stackOf(request.params);
    const rev = revisionOf(request.params);
    connected(server.id);
    const snap = await snapshot(server.id, project);
    const plan = switchPlan(rev, snap);
    return stackPreviewResponseSchema.parse(preview(snap, plan.images, plan.warnings));
  });

  app.post(
    '/servers/:serverId/stacks/:project/revisions/:revisionId/switch',
    async (request, reply) => {
      stackOf(request.params);
      const rev = revisionOf(request.params);
      const job = await startJob(
        request.params,
        'switch',
        (snap) => {
          const { images } = switchPlan(rev, snap);
          if (Object.keys(images).length === 0) {
            throw new HttpError(409, 'conflict', undefined, REVISION_TEXTS.noDigest);
          }
          return images;
        },
        rev.id,
      );
      return reply.code(202).send(stackJobResponseSchema.parse({ job }));
    },
  );

  // ---- images -----------------------------------------------------------------------

  /** Tags from the registry with the errors as fixed texts. */
  async function registryTags(ref: ImageRef): Promise<{ tags: string[]; truncated: boolean }> {
    try {
      return await registry.tags(ref);
    } catch (err) {
      if (err instanceof RegistryError) {
        if (err.code === 'not_found') {
          throw new HttpError(404, 'not_found', undefined, REVISION_TEXTS.registryNotFound);
        }
        if (err.code === 'not_allowed') {
          throw new HttpError(409, 'conflict', undefined, REVISION_TEXTS.registryNotAllowed);
        }
        throw new HttpError(409, 'conflict', undefined, REVISION_TEXTS.registryFailed);
      }
      throw err;
    }
  }

  /**
   * The requested tags resolved on the server: each service must exist, keep its
   * repository and name a tag the registry lists. The result is built from the
   * current image and the registry's own tag string, never from the request text.
   */
  async function resolveImages(snap: StackSnapshotData, wanted: StackImages): Promise<StackImages> {
    // Built as pairs: service names come from the request, so no dynamic property writes.
    const out: [string, string][] = [];
    for (const [service, want] of Object.entries(wanted)) {
      const current = snap.services.find((s) => s.service === service);
      if (!current) throw new HttpError(400, 'invalid_input', undefined, 'Unbekannter Dienst');
      const cur = parseImageRef(current.image);
      const next = parseImageRef(want);
      if (!cur) {
        throw new HttpError(400, 'invalid_input', undefined, REVISION_TEXTS.registryNotAllowed);
      }
      if (!next || next.host !== cur.host || next.repository !== cur.repository || next.digest) {
        throw new HttpError(400, 'invalid_input', undefined, REVISION_TEXTS.sameImageOnly);
      }
      const { tags } = await registryTags(cur);
      const tag = tags.find((t) => t === (next.tag ?? 'latest'));
      if (!tag) throw new HttpError(400, 'invalid_input', undefined, REVISION_TEXTS.unknownTag);
      out.push([current.service, `${repoOf(current.image)}:${tag}`]);
    }
    return Object.fromEntries(out);
  }

  app.post('/servers/:serverId/stacks/:project/images/preview', async (request) => {
    const { server, project } = stackOf(request.params);
    const { images } = stackImagesRequestSchema.parse(request.body ?? {});
    connected(server.id);
    const snap = await snapshot(server.id, project);
    return stackPreviewResponseSchema.parse(preview(snap, await resolveImages(snap, images)));
  });

  app.post('/servers/:serverId/stacks/:project/images', async (request, reply) => {
    stackOf(request.params);
    const { images } = stackImagesRequestSchema.parse(request.body ?? {});
    const job = await startJob(request.params, 'images', async (snap) => ({
      ...(snap.override ?? {}),
      ...(await resolveImages(snap, images)),
    }));
    return reply.code(202).send(stackJobResponseSchema.parse({ job }));
  });

  app.post('/servers/:serverId/stacks/:project/pin', async (request, reply) => {
    const job = await startJob(request.params, 'pin', (snap) => {
      const images: Record<string, string> = { ...(snap.override ?? {}) };
      for (const s of snap.services) {
        const ref = pinnedRef(s);
        if (ref) images[s.service] = ref;
      }
      if (!snap.services.some((s) => s.digest)) {
        throw new HttpError(409, 'conflict', undefined, REVISION_TEXTS.noDigest);
      }
      return images;
    });
    return reply.code(202).send(stackJobResponseSchema.parse({ job }));
  });

  app.post('/servers/:serverId/stacks/:project/unpin', async (request, reply) => {
    const job = await startJob(request.params, 'unpin', () => ({}));
    return reply.code(202).send(stackJobResponseSchema.parse({ job }));
  });

  app.get('/servers/:serverId/stacks/:project/tags', async (request) => {
    const { server, project } = stackOf(request.params);
    const { service } = stackTagsQuerySchema.parse(request.query ?? {});
    const latest = store.list(server.id, project)[0];
    let image = latest?.services.find((s) => s.service === service)?.image;
    if (!image) {
      connected(server.id);
      const snap = await snapshot(server.id, project);
      image = snap.services.find((s) => s.service === service)?.image;
    }
    if (!image) throw new HttpError(404, 'not_found');
    const ref = parseImageRef(image);
    if (!ref)
      throw new HttpError(400, 'invalid_input', undefined, REVISION_TEXTS.registryNotAllowed);
    const { tags, truncated } = await registryTags(ref);
    return stackTagsResponseSchema.parse({
      service,
      image,
      registry: ref.host,
      repository: ref.repository,
      tags,
      truncated,
    });
  });

  // ---- template and advice -------------------------------------------------------------

  app.post('/servers/:serverId/stacks/:project/template-draft', async (request) => {
    const { server, project } = stackOf(request.params);
    let rev = store.list(server.id, project)[0];
    if (!rev) {
      connected(server.id);
      rev = (await saveCurrent(server.id, project, 'manual')).revision;
    }
    return stackTemplateDraftResponseSchema.parse(
      stackTemplateDraft({ project, serverName: server.name, arch: server.arch, revision: rev }),
    );
  });

  app.post('/servers/:serverId/stacks/:project/update-advice', async (request) => {
    const advisor = o.advisor?.() ?? null;
    if (!advisor) throw new HttpError(404, 'not_found');
    const { server, project } = stackOf(request.params);
    const body = stackUpdateAdviceRequestSchema.parse(request.body ?? {});
    const image = store
      .list(server.id, project)[0]
      ?.services.find((s) => s.service === body.service)?.image;
    if (!image) throw new HttpError(404, 'not_found');
    const advice = await advisor({ ...body, serverId: server.id, project, image });
    return stackUpdateAdviceResponseSchema.parse({ advice });
  });
};

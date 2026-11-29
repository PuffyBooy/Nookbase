import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  suggestionApplyRequestSchema,
  suggestionApplyResponseSchema,
  suggestionIdParamsSchema,
  suggestionListQuerySchema,
  suggestionListResponseSchema,
  suggestionPreviewSchema,
  suggestionResponseSchema,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import { applyAction, previewOf, type ActionLookups } from './actions.js';
import type { AdvisorService } from './service.js';

export interface AdvisorRoutesOptions {
  db: Db;
  now: Clock;
  advisor: AdvisorService;
  lookups: ActionLookups;
  /** The root app: "Anwenden" injects the action's route into it. */
  root: FastifyInstance;
}

/**
 * /api/suggestions (stage 1, always on, admin session via the global guard).
 * Contract: @hz/shared api/ai.ts.
 */
export const advisorRoutes: FastifyPluginAsync<AdvisorRoutesOptions> = async (app, o) => {
  const a = o.advisor;
  const audit = (action: string, target: string | null, details: Record<string, unknown>) =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target, details });

  const found = (id: string) => {
    const s = a.get(id);
    if (!s) throw new HttpError(404, 'not_found');
    return s;
  };

  app.get('/suggestions', async (request) => {
    const q = suggestionListQuerySchema.parse(request.query);
    return suggestionListResponseSchema.parse(
      a.list({ ...(q.serverId ? { serverId: q.serverId } : {}), all: q.all === '1' }),
    );
  });

  app.post('/suggestions/refresh', async () => {
    await a.refresh();
    return suggestionListResponseSchema.parse(a.list());
  });

  for (const [verb, fn] of [
    ['dismiss', (id: string) => a.dismiss(id)],
    ['snooze', (id: string) => a.snooze(id)],
    ['restore', (id: string) => a.restore(id)],
  ] as const) {
    app.post(`/suggestions/:id/${verb}`, async (request) => {
      const { id } = suggestionIdParamsSchema.parse(request.params);
      const s = fn(id);
      if (!s) throw new HttpError(404, 'not_found');
      audit(`suggestion.${verb}`, id, { ruleId: s.ruleId, source: s.source });
      return suggestionResponseSchema.parse({ suggestion: s });
    });
  }

  app.get('/suggestions/:id/preview', async (request) => {
    const { id } = suggestionIdParamsSchema.parse(request.params);
    return suggestionPreviewSchema.parse(previewOf(found(id), o.lookups));
  });

  app.post('/suggestions/:id/apply', async (request, reply) => {
    const { id } = suggestionIdParamsSchema.parse(request.params);
    const { confirmName } = suggestionApplyRequestSchema.parse(request.body ?? {});
    // Re-evaluate first: a cause that is already gone cannot be applied.
    a.evaluate();
    const s = found(id);
    if (!s.action) throw new HttpError(409, 'conflict', undefined, 'Vorschlag ohne Aktion.');
    // Validates again (unknown action or params outside the schema: 409).
    previewOf(s, o.lookups);
    const res = await applyAction(o.root, request, s.action, confirmName);
    audit(res.error === null ? 'suggestion.apply' : 'suggestion.apply_failed', id, {
      action: res.type,
      source: s.source,
      status: res.status,
    });
    if (res.error !== null) return reply.code(res.status).send(res.error);
    // The cause may be gone now (game findings are recomputed in the background).
    a.schedule();
    void a.refresh().catch(() => undefined);
    return suggestionApplyResponseSchema.parse({ ok: true, actionType: res.type });
  });
};

import type { FastifyPluginAsync } from 'fastify';
import {
  aiExplainResponseSchema,
  aiPaletteRequestSchema,
  aiPaletteResponseSchema,
  aiPreviewSchema,
  alertExplainResponseSchema,
  explainAlertParamsSchema,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { ExplainService } from './explain.js';
import type { AiService } from './service.js';

export interface AiExtrasRoutesOptions {
  db: Db;
  now: Clock;
  ai: AiService;
  explain: ExplainService;
}

/**
 * M24 extras: "Warum?" (stage 1 under /api/alerts, always on; stage 2 under
 * /api/ai, module gate) and the palette question. Admin session via the global
 * guard. None of these routes runs an action: next steps are suggestions.
 */
export const aiExtrasRoutes: FastifyPluginAsync<AiExtrasRoutesOptions> = async (app, o) => {
  const audit = (action: string, target: string | null, details: Record<string, unknown>) =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target, details });

  app.get('/alerts/:id/explain', async (request) => {
    const { id } = explainAlertParamsSchema.parse(request.params);
    return alertExplainResponseSchema.parse(o.explain.stage1(id));
  });

  app.post('/ai/explain/:id/preview', async (request) => {
    const { id } = explainAlertParamsSchema.parse(request.params);
    return aiPreviewSchema.parse(await o.explain.preview(id));
  });

  app.post('/ai/explain/:id', async (request) => {
    const { id } = explainAlertParamsSchema.parse(request.params);
    const r = await o.explain.explain(id);
    audit('ai.explain', id, {
      certainty: r.certainty,
      cached: r.cached,
      action: r.suggestion?.action?.type ?? null,
    });
    return aiExplainResponseSchema.parse(r);
  });

  app.post('/ai/palette', async (request) => {
    const { text } = aiPaletteRequestSchema.parse(request.body);
    const r = await o.ai.palette(text);
    // The text is the admin's own; the audit keeps only its length.
    audit('ai.palette', null, {
      chars: text.length,
      cached: r.cached,
      actions: r.suggestions.length,
    });
    return aiPaletteResponseSchema.parse(r);
  });
};

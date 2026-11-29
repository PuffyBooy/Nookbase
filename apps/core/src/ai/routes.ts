import type { FastifyPluginAsync } from 'fastify';
import {
  aiAnalyzeResponseSchema,
  aiAskRequestSchema,
  aiAskResponseSchema,
  aiHistoryResponseSchema,
  aiKeyRequestSchema,
  aiPreviewRequestSchema,
  aiPreviewSchema,
  aiSettingsSchema,
  aiSettingsUpdateRequestSchema,
  aiTestResponseSchema,
  aiUsageSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/guard.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { AiService } from './service.js';

export interface AiRoutesOptions {
  db: Db;
  now: Clock;
  ai: AiService;
}

/**
 * /api/ai/* (module `ai`, admin session; the module gate answers 404 while off).
 * The key is write-only: no route ever returns it, only `keySet`.
 */
export const aiRoutes: FastifyPluginAsync<AiRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const audit = (action: string, details: Record<string, unknown> = {}) =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target: null, details });

  app.get('/ai/settings', async () => aiSettingsSchema.parse(o.ai.settings()));

  app.put('/ai/settings', async (request, reply) => {
    const body = aiSettingsUpdateRequestSchema.parse(request.body);
    if (o.ai.changesDestination(body)) {
      // Provider and Ollama URL decide where the snapshot goes.
      await stepUp(request, reply);
      if (reply.sent) return reply;
    }
    const next = o.ai.update(body);
    audit('ai.settings', { keys: Object.keys(body).sort(), provider: next.provider });
    return aiSettingsSchema.parse(next);
  });

  app.put('/ai/key', { preHandler: stepUp }, async (request) => {
    const { key } = aiKeyRequestSchema.parse(request.body);
    const next = o.ai.setKey(key);
    audit('ai.key_set', { provider: next.provider });
    return aiSettingsSchema.parse(next);
  });

  app.delete('/ai/key', { preHandler: stepUp }, async () => {
    const next = o.ai.clearKey();
    audit('ai.key_cleared', { provider: next.provider });
    return aiSettingsSchema.parse(next);
  });

  app.post('/ai/test', async () => {
    const r = await o.ai.test();
    audit('ai.test', { ok: r.ok });
    return aiTestResponseSchema.parse(r);
  });

  app.get('/ai/usage', async () => aiUsageSchema.parse(o.ai.usage()));

  app.get('/ai/history', async () => aiHistoryResponseSchema.parse({ entries: o.ai.history() }));

  app.post('/ai/preview', async (request) => {
    const { question } = aiPreviewRequestSchema.parse(request.body ?? {});
    return aiPreviewSchema.parse(o.ai.build(question).preview);
  });

  app.post('/ai/analyze', async () => {
    const r = await o.ai.analyze();
    audit('ai.analyze', { suggestions: r.suggestions.length, cached: r.cached });
    return aiAnalyzeResponseSchema.parse(r);
  });

  app.post('/ai/ask', async (request) => {
    const { question } = aiAskRequestSchema.parse(request.body);
    const r = await o.ai.ask(question);
    // The question is the admin's own text; the audit keeps only its length.
    audit('ai.ask', { chars: question.length, cached: r.cached });
    return aiAskResponseSchema.parse(r);
  });
};

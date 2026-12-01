import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  accountBalanceResultSchema,
  accountBalanceSetSchema,
  financeAccountIdSchema,
  FINANCE_IMAGE_MAX_BYTES,
  FINANCE_IMAGE_TYPES,
  financeOverviewQuerySchema,
  financeOverviewSchema,
  financeServiceSchema,
  financeSettingsNeedsStepUp,
  financeSettingsSchema,
  financeSettingsUpdateSchema,
  financeSourcesSchema,
  financeTestResultSchema,
  goalCreateSchema,
  goalDepositSchema,
  goalIdSchema,
  goalImageQuerySchema,
  goalListSchema,
  goalUpdateSchema,
  goalViewSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import { WindowLimiter } from '../share/limits.js';
import type { GoalImageType } from './images.js';
import type { FinanceService } from './service.js';

/** POST /api/finance/test/:service per service and minute. */
export const FINANCE_TESTS_PER_MIN = 5;

const serviceParamsSchema = z.strictObject({ service: financeServiceSchema });
const goalParamsSchema = z.strictObject({ id: goalIdSchema });
const accountParamsSchema = z.strictObject({ id: financeAccountIdSchema });
const noQuerySchema = z.strictObject({});

function declaredImageType(request: FastifyRequest): GoalImageType | null {
  const raw = request.headers['content-type'];
  const type = (typeof raw === 'string' ? raw : '').split(';')[0]?.trim().toLowerCase() ?? '';
  return FINANCE_IMAGE_TYPES.find((t) => t === type) ?? null;
}

export interface FinanceRoutesOptions {
  db: Db;
  now: Clock;
  finance: FinanceService;
}

/**
 * /api/finance (api/finance.ts). Admin session (global guard), module gate
 * `finance` (404 module_disabled). Step-up: every change of URL, token or CA,
 * DELETE settings and the account balance (the one write to Firefly). Responses are read back from the store and go through the
 * shared schemas, never the request body. Goal ids are checked with
 * goalIdSchema before anything else (they name the image file).
 */
export const financeRoutes: FastifyPluginAsync<FinanceRoutesOptions> = async (app, o) => {
  const svc = o.finance;
  const stepUp = requireStepUp(o.now);
  const testLimiter = new WindowLimiter(FINANCE_TESTS_PER_MIN, 60_000, o.now);
  const audit = (action: string, target: string | null, details?: Record<string, unknown>): void =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target, ...(details ? { details } : {}) });

  // ---- settings -----------------------------------------------------------------------

  app.get('/finance/settings', async () => financeSettingsSchema.parse(svc.settings()));

  app.put('/finance/settings', async (request) => {
    const body = financeSettingsUpdateSchema.parse(request.body);
    if (financeSettingsNeedsStepUp(body) && !hasStepUp(request, o.now)) {
      throw new HttpError(403, 'step_up_required');
    }
    const r = svc.updateSettings(body);
    // Only what changed, never a value.
    audit('finance.settings', null, { ...r });
    return financeSettingsSchema.parse(svc.settings());
  });

  app.delete('/finance/settings/:service', { preHandler: stepUp }, async (request) => {
    const { service } = serviceParamsSchema.parse(request.params);
    svc.clearSettings(service);
    audit('finance.settings_cleared', service);
    return financeSettingsSchema.parse(svc.settings());
  });

  app.post('/finance/test/:service', async (request) => {
    const { service } = serviceParamsSchema.parse(request.params);
    const wait = testLimiter.hit(service);
    if (wait !== null) throw new HttpError(429, 'rate_limited', wait);
    return financeTestResultSchema.parse(await svc.test(service));
  });

  // ---- overview -----------------------------------------------------------------------

  app.get('/finance/overview', async (request) => {
    const q = financeOverviewQuerySchema.parse(request.query ?? {});
    const current = svc.currentMonth();
    const month = q.month ?? current;
    if (month > current) {
      throw new HttpError(400, 'invalid_input', undefined, 'Monat liegt in der Zukunft');
    }
    return financeOverviewSchema.parse(await svc.overview(month));
  });

  app.get('/finance/sources', async (request) => {
    noQuerySchema.parse(request.query ?? {});
    return financeSourcesSchema.parse(await svc.sources());
  });

  // The only write to Firefly: opening balance of one asset account (step-up).
  app.post('/finance/accounts/:id/balance', { preHandler: stepUp }, async (request) => {
    const { id } = accountParamsSchema.parse(request.params);
    const body = accountBalanceSetSchema.parse(request.body);
    const r = await svc.setAccountBalance(id, body.balanceCents);
    // No amount in the audit log.
    audit('finance.account_balance', id);
    return accountBalanceResultSchema.parse(r);
  });

  // ---- goals --------------------------------------------------------------------------

  app.get('/finance/goals', async () => goalListSchema.parse({ goals: await svc.goalList() }));

  app.post('/finance/goals', async (request) => {
    const body = goalCreateSchema.parse(request.body);
    const view = await svc.createGoalView(body);
    audit('finance.goal_created', view.id, { source: view.source.kind });
    return goalViewSchema.parse(view);
  });

  app.patch('/finance/goals/:id', async (request) => {
    const { id } = goalParamsSchema.parse(request.params);
    const patch = goalUpdateSchema.parse(request.body);
    const view = await svc.updateGoal(id, patch);
    audit('finance.goal_updated', id, { fields: Object.keys(patch).sort() });
    return goalViewSchema.parse(view);
  });

  app.delete('/finance/goals/:id', async (request, reply) => {
    const { id } = goalParamsSchema.parse(request.params);
    await svc.deleteGoal(id);
    audit('finance.goal_deleted', id);
    return reply.code(204).send();
  });

  app.post('/finance/goals/:id/deposit', async (request) => {
    const { id } = goalParamsSchema.parse(request.params);
    const body = goalDepositSchema.parse(request.body);
    const view = await svc.deposit(id, body);
    audit('finance.goal_deposit', id, { amountCents: body.amountCents });
    return goalViewSchema.parse(view);
  });

  app.delete('/finance/goals/:id/image', async (request) => {
    const { id } = goalParamsSchema.parse(request.params);
    const view = await svc.deleteImage(id);
    audit('finance.goal_image_removed', id);
    return goalViewSchema.parse(view);
  });

  app.get(
    '/finance/goals/:id/image',
    {
      // After the guard's API `no-store`: still never stored, and never in a shared cache.
      onSend: async (_request, reply) => {
        void reply.header('cache-control', 'private, no-store');
      },
    },
    async (request, reply) => {
      const { id } = goalParamsSchema.parse(request.params);
      goalImageQuerySchema.parse(request.query ?? {});
      const img = await svc.readImage(id);
      if (!img) throw new HttpError(404, 'not_found');
      return reply
        .header('content-type', img.type)
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "sandbox; default-src 'none'")
        .header('content-disposition', 'inline')
        .send(img.data);
    },
  );

  // Raw image upload: the three image parsers exist only in this child context.
  await app.register(async (child) => {
    child.addContentTypeParser(
      [...FINANCE_IMAGE_TYPES],
      { parseAs: 'buffer', bodyLimit: FINANCE_IMAGE_MAX_BYTES },
      (_req, body, done) => done(null, body),
    );
    child.put(
      '/finance/goals/:id/image',
      { bodyLimit: FINANCE_IMAGE_MAX_BYTES },
      async (request) => {
        const { id } = goalParamsSchema.parse(request.params);
        const declared = declaredImageType(request);
        const body: unknown = request.body;
        if (declared === null || !Buffer.isBuffer(body)) {
          throw new HttpError(400, 'invalid_input', undefined, 'Nur PNG, JPEG oder WebP');
        }
        if (body.length > FINANCE_IMAGE_MAX_BYTES) {
          throw new HttpError(400, 'invalid_input', undefined, 'Bild zu groß (höchstens 1 MB)');
        }
        const view = await svc.setImage(id, body, declared);
        audit('finance.goal_image', id, { type: declared, bytes: body.length });
        return goalViewSchema.parse(view);
      },
    );
  });
};

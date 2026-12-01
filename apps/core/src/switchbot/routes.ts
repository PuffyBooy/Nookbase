import type { FastifyPluginAsync } from 'fastify';
import {
  switchbotCommandRequestSchema,
  switchbotCommandResultSchema,
  switchbotDeviceParamsSchema,
  switchbotEventsResponseSchema,
  switchbotSettingsSchema,
  switchbotSettingsUpdateSchema,
  switchbotStateSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import { WindowLimiter } from '../share/limits.js';
import type { SwitchbotService } from './service.js';

/** POST /api/switchbot/refresh per minute (each one costs several cloud requests). */
export const SWITCHBOT_REFRESH_PER_MIN = 3;
/** Commands per minute (all devices together). */
export const SWITCHBOT_COMMANDS_PER_MIN = 20;

export interface SwitchbotRoutesOptions {
  db: Db;
  now: Clock;
  switchbot: SwitchbotService;
}

/**
 * /api/switchbot (api/switchbot.ts). Admin session (global guard), module gate
 * `switchbot`. Step-up: every settings change, forgetting the credentials and every
 * unlock (checked before the body, so a stolen session learns nothing). Responses are
 * read back from the service, never the request body.
 */
export const switchbotRoutes: FastifyPluginAsync<SwitchbotRoutesOptions> = async (app, o) => {
  const svc = o.switchbot;
  const stepUp = requireStepUp(o.now);
  const refreshLimiter = new WindowLimiter(SWITCHBOT_REFRESH_PER_MIN, 60_000, o.now);
  const commandLimiter = new WindowLimiter(SWITCHBOT_COMMANDS_PER_MIN, 60_000, o.now);

  app.get('/switchbot', async () => switchbotStateSchema.parse(svc.state()));

  app.post('/switchbot/refresh', async () => {
    const wait = refreshLimiter.hit('refresh');
    if (wait !== null) throw new HttpError(429, 'rate_limited', wait);
    await svc.poll(true);
    return switchbotStateSchema.parse(svc.state());
  });

  app.get('/switchbot/settings', async () => switchbotSettingsSchema.parse(svc.settings()));

  app.put('/switchbot/settings', { preHandler: stepUp }, async (request) => {
    const body = switchbotSettingsUpdateSchema.parse(request.body);
    const changed = svc.updateSettings(body);
    // Only what changed, never a value.
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'switchbot.settings',
      target: null,
      details: changed,
    });
    return switchbotSettingsSchema.parse(svc.settings());
  });

  app.delete('/switchbot/settings/credentials', { preHandler: stepUp }, async () => {
    svc.clearCredentials();
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'switchbot.credentials_cleared',
      target: null,
    });
    return switchbotSettingsSchema.parse(svc.settings());
  });

  app.post('/switchbot/devices/:source/:id/command', async (request) => {
    const raw = request.body as { command?: unknown } | null | undefined;
    // Step-up before anything else for an unlock: a stolen session must not unlock,
    // and must not learn whether the device exists.
    if (raw && typeof raw === 'object' && raw.command === 'unlock' && !hasStepUp(request, o.now)) {
      throw new HttpError(403, 'step_up_required');
    }
    const { source, id } = switchbotDeviceParamsSchema.parse(request.params);
    const body = switchbotCommandRequestSchema.parse(request.body);
    const wait = commandLimiter.hit('command');
    if (wait !== null) throw new HttpError(429, 'rate_limited', wait);
    const r = await svc.command(source, id, body.command);
    return switchbotCommandResultSchema.parse({
      ok: true,
      at: new Date(r.at).toISOString(),
      device: r.device,
    });
  });

  app.get('/switchbot/events', async () =>
    switchbotEventsResponseSchema.parse({ events: svc.events() }),
  );
};

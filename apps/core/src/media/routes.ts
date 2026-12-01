import type { FastifyPluginAsync } from 'fastify';
import { mediaParamsSchema, mediaSettingsSchema } from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import type { MediaService } from './service.js';

export interface MediaRoutesOptions {
  db: Db;
  now: Clock;
  media: MediaService;
}

/** Store pictures (admin session through the global guard). */
export const mediaRoutes: FastifyPluginAsync<MediaRoutesOptions> = async (app, o) => {
  app.get('/media/:kind/:id/:variant', async (request, reply) => {
    const p = mediaParamsSchema.parse(request.params);
    const img = await o.media.get(p);
    if (!img) throw new HttpError(404, 'not_found');
    return reply
      .header('content-type', img.mime)
      .header('cache-control', 'private, max-age=86400')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .send(img.data);
  });

  app.get('/settings/media', async () => mediaSettingsSchema.parse(o.media.settings()));

  app.put('/settings/media', async (request) => {
    const body = mediaSettingsSchema.parse(request.body);
    o.media.setSettings(body);
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'settings.media',
      target: null,
      details: { online: body.online },
    });
    return mediaSettingsSchema.parse(o.media.settings());
  });
};

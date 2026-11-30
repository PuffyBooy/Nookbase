import type { FastifyPluginAsync } from 'fastify';
import {
  appearanceResponseSchema,
  appearanceUpdateRequestSchema,
  checkLogo,
  LOGO_MAX_BYTES,
  LOGO_MIME_TYPES,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import type { AppearanceService } from './service.js';

export interface AppearanceRoutesOptions {
  db: Db;
  now: Clock;
  appearance: AppearanceService;
}

/**
 * M42 routes (admin session through the global guard). The answer is always built from
 * the stored state, never from the request body.
 */
export const appearanceRoutes: FastifyPluginAsync<AppearanceRoutesOptions> = async (app, o) => {
  const audit = (action: string, details: Record<string, unknown>): void =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target: null, details });

  app.get('/settings/appearance', async () => appearanceResponseSchema.parse(o.appearance.get()));

  app.put('/settings/appearance', async (request) => {
    const body = appearanceUpdateRequestSchema.parse(request.body);
    const changed = o.appearance.update(body);
    // Field names only: the name itself is not secret, but audits stay small.
    if (changed.length > 0) audit('settings.appearance', { fields: changed });
    return appearanceResponseSchema.parse(o.appearance.get());
  });

  app.get('/settings/appearance/logo', async (_request, reply) => {
    const logo = o.appearance.logo();
    if (!logo) throw new HttpError(404, 'not_found');
    return reply
      .header('content-type', logo.mime)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('content-disposition', 'inline')
      .header('cache-control', 'private, max-age=86400')
      .send(logo.data);
  });

  app.delete('/settings/appearance/logo', async () => {
    if (o.appearance.removeLogo()) audit('settings.appearance.logo_removed', {});
    return appearanceResponseSchema.parse(o.appearance.get());
  });

  // JSON update and raw logo upload: the image parsers exist only in this child context.
  await app.register(async (child) => {
    child.addContentTypeParser(
      [...LOGO_MIME_TYPES],
      { parseAs: 'buffer', bodyLimit: LOGO_MAX_BYTES },
      (_req, body, done) => done(null, body),
    );
    child.put('/settings/appearance/logo', { bodyLimit: LOGO_MAX_BYTES }, async (request) => {
      const body: unknown = request.body;
      if (!Buffer.isBuffer(body)) throw new HttpError(415, 'invalid_input');
      const check = checkLogo(body, String(request.headers['content-type'] ?? ''));
      if (!check.ok) {
        throw new HttpError(
          check.reason === 'too_large' ? 413 : check.reason === 'unsupported_type' ? 415 : 400,
          'invalid_input',
        );
      }
      o.appearance.setLogo(check.info.mime, body);
      audit('settings.appearance.logo', { type: check.info.mime, bytes: body.length });
      return appearanceResponseSchema.parse(o.appearance.get());
    });
  });
};

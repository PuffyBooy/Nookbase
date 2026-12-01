import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  doorEventsResponseSchema,
  doorImageParamsSchema,
  doorOpenRequestSchema,
  doorOpenResponseSchema,
  doorSettingsSchema,
  doorStateSchema,
  wallDoorOpenRequestSchema,
  wallDoorStateSchema,
} from '@hz/shared';
import { hasStepUp, requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import type { DoorImageType } from './images.js';
import type { DoorService } from './service.js';

export interface DoorRoutesOptions {
  db: Db;
  now: Clock;
  door: DoorService;
}

function sendImage(reply: FastifyReply, img: { data: Buffer; type: DoorImageType }): FastifyReply {
  return reply
    .header('content-type', img.type)
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', "sandbox; default-src 'none'")
    .header('content-disposition', 'inline')
    .header('cache-control', 'private, no-store')
    .send(img.data);
}

const noStore = {
  // After the guard's API `no-store`: images are never kept in a shared cache.
  onSend: async (_request: unknown, reply: FastifyReply) => {
    void reply.header('cache-control', 'private, no-store');
  },
};

/**
 * /api/door/* (module door) needs the admin session (global guard); opening needs
 * step-up and `confirm: true`, changing opener, camera or wall permission needs
 * step-up. /api/wall/door* additionally accept the wall device cookie (guard:
 * DEVICE_API_ROUTES, DEVICE_POST_ROUTES); opening there needs an allowed device,
 * an open ring window and a fresh TOTP code. Images never go through the share
 * gateway (/s, /api/share-gateway have no door routes).
 */
export const doorRoutes: FastifyPluginAsync<DoorRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const door = o.door;

  app.get('/door', async () => doorStateSchema.parse(door.state()));

  app.get('/door/events', async () => doorEventsResponseSchema.parse({ events: door.events() }));

  app.get('/door/settings', async () => doorSettingsSchema.parse(door.settings()));

  app.put('/door/settings', async (request) => {
    const body = doorSettingsSchema.parse(request.body);
    if (door.needsStepUp(body) && !hasStepUp(request, o.now)) {
      throw new HttpError(403, 'step_up_required');
    }
    const saved = door.setSettings(body);
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'door.settings',
      target: null,
      details: {
        ringEntity: saved.ringEntity,
        openerEntity: saved.openerEntity,
        openerBot: saved.openerBot,
        cameraEntity: saved.cameraEntity,
        announceEntity: saved.announceEntity,
        arrivalEntity: saved.arrivalEntity,
        retentionDays: saved.retentionDays,
        wallOpenDevices: saved.wallOpenDevices.length,
      },
    });
    return doorSettingsSchema.parse(saved);
  });

  // Step-up first (a stolen session must not open the door), then confirm.
  app.post('/door/open', { preHandler: stepUp }, async (request) => {
    doorOpenRequestSchema.parse(request.body);
    const at = await door.open('phone', null);
    return doorOpenResponseSchema.parse({ ok: true, openedAt: new Date(at).toISOString() });
  });

  app.get('/door/images/:id', noStore, async (request, reply) => {
    const { id } = doorImageParamsSchema.parse(request.params);
    const img = await door.readImage(id);
    if (!img) throw new HttpError(404, 'not_found');
    return sendImage(reply, img);
  });

  app.get('/door/camera', noStore, async (_request, reply) =>
    sendImage(reply, await door.cameraNow()),
  );

  // ---- wall device ---------------------------------------------------------------------

  app.get('/wall/door', async (request) => {
    if (!request.auth && !request.wallDevice) throw new HttpError(401, 'unauthorized');
    return wallDoorStateSchema.parse(door.wallState(request.wallDevice?.id ?? null));
  });

  app.get('/wall/door/image', noStore, async (request, reply) => {
    if (!request.auth && !request.wallDevice) throw new HttpError(401, 'unauthorized');
    const img = await door.wallImage(request.wallDevice?.id ?? null);
    if (!img) throw new HttpError(404, 'not_found');
    return sendImage(reply, img);
  });

  app.post('/wall/door/open', async (request) => {
    // Only a wall device opens here; the admin uses /api/door/open with step-up.
    const device = request.wallDevice;
    if (!device) throw new HttpError(403, 'forbidden');
    const body = wallDoorOpenRequestSchema.parse(request.body);
    const at = await door.wallOpen(device.id, body.code);
    return doorOpenResponseSchema.parse({ ok: true, openedAt: new Date(at).toISOString() });
  });
};

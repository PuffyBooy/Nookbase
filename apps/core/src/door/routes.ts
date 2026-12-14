import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import {
  DOOR_ANDROID_APK_MAX_BYTES,
  DOOR_ANDROID_INPUT_PER_MIN,
  DOOR_ANDROID_SCREEN_PER_MIN,
  doorAndroidCheckSchema,
  doorAndroidConfirmSchema,
  doorAndroidInputSchema,
  doorAndroidInstallSchema,
  doorAndroidOkSchema,
  doorAndroidPickRequestSchema,
  doorAndroidPickSchema,
  doorAndroidScreenSchema,
  doorAndroidStatusSchema,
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
import { WindowLimiter } from '../share/limits.js';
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
        openerAndroid: saved.openerAndroid,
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

  // ---- virtual Android (setup screen) ----------------------------------------------------
  // Whoever controls the screen can press the open button in the app: everything that
  // shows or touches the screen needs step-up, like opening itself.

  const inputs = new WindowLimiter(DOOR_ANDROID_INPUT_PER_MIN, 60_000, o.now);
  const screens = new WindowLimiter(DOOR_ANDROID_SCREEN_PER_MIN, 60_000, o.now);
  const limit = (l: WindowLimiter): void => {
    const wait = l.hit('admin');
    if (wait !== null) throw new HttpError(429, 'rate_limited', wait);
  };

  app.get('/door/android', async () => doorAndroidStatusSchema.parse(await door.androidStatus()));

  app.get('/door/android/screen', { preHandler: stepUp }, async () => {
    limit(screens);
    const s = await door.android.screen();
    return doorAndroidScreenSchema.parse({
      image: s.png.toString('base64'),
      width: s.width,
      height: s.height,
    });
  });

  // The text of an input (login form) is never logged or stored.
  app.post('/door/android/input', { preHandler: stepUp }, async (request) => {
    const input = doorAndroidInputSchema.parse(request.body);
    limit(inputs);
    await door.android.input(input);
    // Kind only: a tap may press the open button, the text is never written anywhere.
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'door.android_input',
      target: 'door',
      details: { kind: input.kind },
    });
    return doorAndroidOkSchema.parse({ ok: true });
  });

  app.post('/door/android/launch', { preHandler: stepUp }, async (request) => {
    doorAndroidConfirmSchema.parse(request.body);
    limit(inputs);
    const adopted = await door.androidLaunch();
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'door.android_launch',
      target: 'door',
      details: { adopted },
    });
    return doorAndroidOkSchema.parse({ ok: true });
  });

  app.post('/door/android/check', { preHandler: stepUp }, async (request) => {
    doorAndroidConfirmSchema.parse(request.body);
    limit(inputs);
    return doorAndroidCheckSchema.parse({ found: await door.android.check() });
  });

  app.post('/door/android/pick', { preHandler: stepUp }, async (request) => {
    const { x, y } = doorAndroidPickRequestSchema.parse(request.body);
    limit(inputs);
    return doorAndroidPickSchema.parse({ button: await door.android.pick(x, y) });
  });

  // Raw APK upload, only in this child context.
  await app.register(async (child) => {
    child.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: DOOR_ANDROID_APK_MAX_BYTES },
      (_req, body, done) => done(null, body),
    );
    child.post(
      '/door/android/apk',
      { preHandler: stepUp, bodyLimit: DOOR_ANDROID_APK_MAX_BYTES },
      async (request) => {
        const body: unknown = request.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          throw new HttpError(400, 'invalid_input', undefined, 'APK-Datei fehlt');
        }
        const pkg = await door.android.install(body);
        // Install route has step-up, like a settings change of the opener.
        const adopted = await door.androidAdopt(pkg).catch(() => false);
        writeAudit(o.db, o.now(), {
          actor: 'admin',
          action: 'door.android_install',
          target: 'door',
          details: { package: pkg, bytes: body.length, adopted },
        });
        return doorAndroidInstallSchema.parse({ ok: true, package: pkg, adopted });
      },
    );
  });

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

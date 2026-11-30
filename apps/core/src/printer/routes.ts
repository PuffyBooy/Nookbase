import type { FastifyPluginAsync } from 'fastify';
import type { Readable } from 'node:stream';
import {
  printerCameraQuerySchema,
  printerControlRequestSchema,
  printerCreateRequestSchema,
  printerFileParamsSchema,
  printerFilesResponseSchema,
  printerHistoryResponseSchema,
  printerListResponseSchema,
  printerParamsSchema,
  printerPrintRequestSchema,
  printerProbeResponseSchema,
  printerStopRequestSchema,
  printerTrustRequestSchema,
  printerUpdateRequestSchema,
  printerUploadQuerySchema,
  printerViewSchema,
  printerWallCameraQuerySchema,
  printerWallResponseSchema,
  printJobApproveRequestSchema,
  printJobListResponseSchema,
  printJobParamsSchema,
  printJobViewSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import type { PrintJobService } from './jobs.js';
import type { PrinterService } from './service.js';

/** Routes of api/printer.ts. Views are built from the stored config, never from the body. */
export function printerRoutes(
  svc: PrinterService,
  jobs: PrintJobService,
  now: Clock,
): FastifyPluginAsync {
  return async (app) => {
    const stepUp = requireStepUp(now);

    // Uploads arrive as a raw stream; the service counts and checks every byte.
    app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
      done(null, payload);
    });

    app.get('/printer', async () => printerListResponseSchema.parse({ printers: svc.list() }));

    // Adding a printer stores an access code and lets an agent reach a LAN device: step-up.
    app.post('/printer', { preHandler: stepUp }, async (request, reply) => {
      const body = printerCreateRequestSchema.parse(request.body);
      const view = svc.create(body);
      return reply.code(201).send(printerViewSchema.parse(view));
    });

    // Wall tablet (wall cookie, see DEVICE_API_ROUTES) or admin: no ids, no addresses.
    app.get('/printer/wall', async () => printerWallResponseSchema.parse(svc.wall()));

    app.get('/printer/wall/camera', async (request, reply) => {
      const { i } = printerWallCameraQuerySchema.parse(request.query ?? {});
      const jpeg = await svc.wallCamera(i);
      return reply
        .header('content-type', 'image/jpeg')
        .header('cache-control', 'no-store')
        .send(jpeg);
    });

    // M30 friends' print jobs: nothing prints before the admin approves (step-up).
    app.get('/printer/jobs', async () => printJobListResponseSchema.parse(jobs.adminList()));

    app.post('/printer/jobs/:id/approve', { preHandler: stepUp }, async (request) => {
      const { id } = printJobParamsSchema.parse(request.params);
      const body = printJobApproveRequestSchema.parse(request.body ?? {});
      return printJobViewSchema.parse(await jobs.approve(id, body));
    });

    app.post('/printer/jobs/:id/reject', async (request) => {
      const { id } = printJobParamsSchema.parse(request.params);
      return printJobViewSchema.parse(await jobs.reject(id));
    });

    // Name, model and camera are cosmetic; code, device, agent, control and the friends'
    // quota change what can reach or move the printer: those need step-up.
    app.put(
      '/printer/:id',
      {
        preHandler: async (request, reply) => {
          const { id } = printerParamsSchema.parse(request.params);
          const body = printerUpdateRequestSchema.parse(request.body);
          if (svc.updateNeedsStepUp(id, body)) return stepUp(request, reply);
          return undefined;
        },
      },
      async (request) => {
        const { id } = printerParamsSchema.parse(request.params);
        const body = printerUpdateRequestSchema.parse(request.body);
        return printerViewSchema.parse(await svc.update(id, body));
      },
    );

    app.delete('/printer/:id', { preHandler: stepUp }, async (request, reply) => {
      const { id } = printerParamsSchema.parse(request.params);
      await svc.remove(id);
      return reply.code(204).send();
    });

    app.post('/printer/:id/probe', async (request) => {
      const { id } = printerParamsSchema.parse(request.params);
      return printerProbeResponseSchema.parse(await svc.probe(id));
    });

    // Pinning a certificate decides which device gets the access code: step-up.
    app.post('/printer/:id/trust', { preHandler: stepUp }, async (request) => {
      const { id } = printerParamsSchema.parse(request.params);
      const body = printerTrustRequestSchema.parse(request.body);
      return printerViewSchema.parse(await svc.trust(id, body));
    });

    app.post('/printer/:id/control', async (request, reply) => {
      const { id } = printerParamsSchema.parse(request.params);
      const body = printerControlRequestSchema.parse(request.body);
      await svc.control(id, body);
      return reply.code(204).send();
    });

    // Cancelling throws away the print: step-up plus the printer name.
    app.post('/printer/:id/stop', { preHandler: stepUp }, async (request, reply) => {
      const { id } = printerParamsSchema.parse(request.params);
      const { confirmName } = printerStopRequestSchema.parse(request.body);
      await svc.stopPrint(id, confirmName);
      return reply.code(204).send();
    });

    // Starting heats nozzle and bed and moves the printer: step-up.
    app.post('/printer/:id/print', { preHandler: stepUp }, async (request, reply) => {
      const { id } = printerParamsSchema.parse(request.params);
      const body = printerPrintRequestSchema.parse(request.body);
      await svc.print(id, body);
      return reply.code(204).send();
    });

    app.get('/printer/:id/files', async (request) => {
      const { id } = printerParamsSchema.parse(request.params);
      return printerFilesResponseSchema.parse(await svc.files(id));
    });

    app.post('/printer/:id/files', async (request) => {
      const { id } = printerParamsSchema.parse(request.params);
      const { name } = printerUploadQuerySchema.parse(request.query ?? {});
      if (request.headers['content-type'] !== 'application/octet-stream') {
        throw new HttpError(415, 'invalid_input');
      }
      const declared = Number(request.headers['content-length']);
      await svc.upload(id, name, declared, request.body as Readable);
      return printerFilesResponseSchema.parse(await svc.files(id));
    });

    app.delete('/printer/:id/files/:name', async (request, reply) => {
      const { id, name } = printerFileParamsSchema.parse(request.params);
      await svc.deleteFile(id, name);
      return reply.code(204).send();
    });

    app.get('/printer/:id/camera', async (request, reply) => {
      const { id } = printerParamsSchema.parse(request.params);
      printerCameraQuerySchema.parse(request.query ?? {});
      const jpeg = await svc.camera(id);
      return reply
        .header('content-type', 'image/jpeg')
        .header('cache-control', 'no-store')
        .send(jpeg);
    });

    app.get('/printer/:id/history', async (request) => {
      const { id } = printerParamsSchema.parse(request.params);
      return printerHistoryResponseSchema.parse(svc.history(id));
    });
  };
}

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  fileRequestCreateResponseSchema,
  fileRequestCreateSchema,
  fileRequestIdParamsSchema,
  fileRequestLinkResponseSchema,
  fileRequestsResponseSchema,
  fileUploadResponseSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import type { FileRequestService } from './service.js';

export interface FileRequestRoutesOptions {
  now: Clock;
  files: FileRequestService;
  /** Public base of the share gateway, or null when there is no usable public way. */
  publicBase: () => string | null;
  baseUrl: string | undefined;
}

/** Base of tailnet links: HZ_BASE_URL, else the Host of this (tailnet) request. */
function tailnetBase(request: FastifyRequest, baseUrl: string | undefined): string {
  if (baseUrl) return baseUrl.replace(/\/+$/, '');
  const host = typeof request.headers.host === 'string' ? request.headers.host : '127.0.0.1';
  return `https://${host}`;
}

/**
 * Admin side of the Datei-Sammel-Links (module filerequest, admin session + Origin from
 * the global guard). Creating a link and releasing an unscanned file need step-up;
 * revoking works at once (the safe direction). Answers are built from the stored data,
 * never from the request.
 */
export const fileRequestRoutes: FastifyPluginAsync<FileRequestRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const f = o.files;
  const idOf = (params: unknown): string => fileRequestIdParamsSchema.parse(params).id;

  app.get('/file-requests', async () => {
    const { links, uploads } = f.list();
    return fileRequestsResponseSchema.parse({
      links,
      uploads,
      scanner: f.scannerKind,
      root: f.root,
      gateway: o.publicBase() !== null,
      printQueue: f.hasPrintHook(),
    });
  });

  app.post('/file-requests', { preHandler: stepUp }, async (request, reply) => {
    const body = fileRequestCreateSchema.parse(request.body);
    const { link, token } = f.create(body);
    const publicBase = o.publicBase();
    return reply.code(201).send(
      fileRequestCreateResponseSchema.parse({
        link,
        urls: {
          tailnet: `${tailnetBase(request, o.baseUrl)}/s/u/${token}`,
          public: publicBase === null ? null : `${publicBase}/s/u/${token}`,
        },
      }),
    );
  });

  app.post('/file-requests/:id/revoke', async (request) => {
    const link = f.revoke(idOf(request.params));
    if (!link) throw new HttpError(404, 'not_found');
    return fileRequestLinkResponseSchema.parse({ link });
  });

  app.post('/file-requests/uploads/:id/release', { preHandler: stepUp }, async (request) => {
    const upload = await f.release(idOf(request.params));
    if (!upload) throw new HttpError(404, 'not_found');
    return fileUploadResponseSchema.parse({ upload });
  });

  app.post('/file-requests/uploads/:id/rescan', async (request) => {
    const upload = f.rescan(idOf(request.params));
    if (!upload) throw new HttpError(404, 'not_found');
    return fileUploadResponseSchema.parse({ upload });
  });

  app.delete('/file-requests/uploads/:id', async (request) => {
    const upload = await f.remove(idOf(request.params));
    if (!upload) throw new HttpError(404, 'not_found');
    return fileUploadResponseSchema.parse({ upload });
  });
};

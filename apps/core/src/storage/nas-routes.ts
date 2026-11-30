import type { FastifyPluginAsync } from 'fastify';
import {
  nasMountInputSchema,
  nasMountParamsSchema,
  nasResponseSchema,
  nasSshInputSchema,
  nasSshScanResponseSchema,
  nasSshTrustInputSchema,
} from '@hz/shared';
import { RpcError } from '../agents/hub.js';
import { requireStepUp } from '../auth/guard.js';
import type { Clock } from '../clock.js';
import { HttpError } from '../http/errors.js';
import { rpcHttpError } from '../servers/routes.js';
import { NasError, type NasService } from './nas.js';
import { SshFailure } from './nas-ssh.js';

export interface NasRoutesOptions {
  nas: NasService;
  now: Clock;
}

const SSH_TEXT: Record<SshFailure['code'], string> = {
  not_configured: 'SSH ist noch nicht eingerichtet.',
  host_key_unknown: 'Host-Schlüssel noch nicht bestätigt.',
  host_key_mismatch: 'Der Host-Schlüssel stimmt nicht mit dem bestätigten überein.',
  host_key_type: 'Das NAS bietet keinen ed25519-Host-Schlüssel an.',
  auth: 'Der Schlüssel wurde vom NAS nicht angenommen.',
  unreachable: 'NAS nicht erreichbar.',
  timeout: 'Zeitüberschreitung.',
  failed: 'SSH-Verbindung fehlgeschlagen.',
};

/** Maps service errors to HTTP; never passes agent or SSH messages through. */
function httpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof RpcError) return rpcHttpError(err);
  if (err instanceof SshFailure) {
    return new HttpError(502, 'agent_error', undefined, SSH_TEXT[err.code]);
  }
  if (err instanceof NasError) {
    switch (err.code) {
      case 'unknown_server':
      case 'password_required':
      case 'too_many':
        return new HttpError(400, 'invalid_input');
      case 'not_found':
        return new HttpError(404, 'not_found');
      case 'offline':
        return new HttpError(409, 'agent_offline');
      case 'busy':
        return new HttpError(409, 'busy');
      case 'not_configured':
        return new HttpError(409, 'conflict');
      case 'fingerprint_changed':
        return new HttpError(
          409,
          'conflict',
          undefined,
          'Der Host-Schlüssel hat sich seit dem Abrufen geändert. Bitte neu abrufen.',
        );
    }
  }
  return new HttpError(500, 'internal');
}

/**
 * M41 NAS (contract in @hz/shared api/nas.ts). Prefix /api; module gate `storage`.
 * Admin session for all; step-up for anything that stores secrets, moves trust or
 * takes a share away from running containers.
 */
export const nasRoutes: FastifyPluginAsync<NasRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const view = () => nasResponseSchema.parse(o.nas.view());
  const wrap = async (fn: () => Promise<void> | void) => {
    try {
      await fn();
    } catch (err) {
      throw httpError(err);
    }
    return view();
  };

  app.get('/storage/nas', async () => view());

  app.put('/storage/nas/mounts/:name', { preHandler: stepUp }, async (request) => {
    const { name } = nasMountParamsSchema.parse(request.params);
    const body = nasMountInputSchema.parse(request.body);
    return wrap(() => o.nas.putMount(name, body));
  });
  app.post('/storage/nas/mounts/:name/mount', async (request) => {
    const { name } = nasMountParamsSchema.parse(request.params);
    return wrap(() => o.nas.mount(name));
  });
  app.post('/storage/nas/mounts/:name/unmount', { preHandler: stepUp }, async (request) => {
    const { name } = nasMountParamsSchema.parse(request.params);
    return wrap(() => o.nas.unmount(name));
  });
  app.delete('/storage/nas/mounts/:name', { preHandler: stepUp }, async (request) => {
    const { name } = nasMountParamsSchema.parse(request.params);
    return wrap(() => o.nas.remove(name));
  });

  app.put('/storage/nas/ssh', { preHandler: stepUp }, async (request) => {
    const body = nasSshInputSchema.parse(request.body);
    return wrap(() => o.nas.putSsh(body));
  });
  app.post('/storage/nas/ssh/key', { preHandler: stepUp }, async () => wrap(() => o.nas.newKey()));
  app.delete('/storage/nas/ssh', { preHandler: stepUp }, async () => wrap(() => o.nas.deleteSsh()));
  app.post('/storage/nas/ssh/scan', async () => {
    try {
      return nasSshScanResponseSchema.parse(await o.nas.scan());
    } catch (err) {
      throw httpError(err);
    }
  });
  app.post('/storage/nas/ssh/trust', { preHandler: stepUp }, async (request) => {
    const { fingerprint } = nasSshTrustInputSchema.parse(request.body);
    return wrap(() => o.nas.trust(fingerprint));
  });
  app.post('/storage/nas/ssh/refresh', async () => wrap(() => o.nas.refresh()));
};

import type { FastifyInstance } from 'fastify';
import { decodedPath } from '../auth/guard.js';

/** The only path prefix the share gateway node may reach on the core. */
export const SHARE_NODE_ALLOWED_PREFIX = '/api/share-gateway/';

/**
 * M26: the share gateway node (own Tailscale node `hz-share`, reachable from the
 * internet through Funnel) may reach the core only for the gateway API. The ACL already
 * limits it to Core:443; this hook makes sure that, even then, no other route answers to
 * it (login, admin API, agent WebSocket, web app, tailnet share pages): plain 404.
 *
 * The client IP is the tailnet address `tailscale serve` reports (trustProxy, loopback
 * only), so it cannot be spoofed from outside.
 */
export function shareNodeFence(app: FastifyInstance, nodeIps: () => readonly string[]): void {
  app.addHook('onRequest', async (request, reply) => {
    const ips = nodeIps();
    if (ips.length === 0 || !ips.includes(request.ip)) return undefined;
    const path = decodedPath(request.url);
    if (path !== null && path.startsWith(SHARE_NODE_ALLOWED_PREFIX)) return undefined;
    return reply.code(404).type('text/plain; charset=utf-8').send('Nicht gefunden');
  });
}

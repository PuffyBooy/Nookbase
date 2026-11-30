import type { FastifyPluginAsync } from 'fastify';
import { mapResponseSchema } from '@hz/shared';
import type { Clock } from '../clock.js';
import { buildMap, type MapInput } from './build.js';

export interface MapRoutesOptions {
  now: Clock;
  /** Reads the current data of all modules (switched-off modules give empty parts). */
  sources: () => Omit<MapInput, 'now'>;
}

/**
 * M37 Live-Karte: GET /api/map (admin session through the global guard, read only).
 * The response is parsed with the strict shared schema, so no field outside it can
 * leave the core (no addresses, URLs or secrets).
 */
export const mapRoutes: FastifyPluginAsync<MapRoutesOptions> = async (app, o) => {
  app.get('/map', async () => mapResponseSchema.parse(buildMap({ now: o.now(), ...o.sources() })));
};

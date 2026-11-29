import type { FastifyPluginAsync } from 'fastify';
import {
  gameIdParamsSchema,
  gameSettingsResponseSchema,
  gameSettingsUpdateRequestSchema,
  gameSettingsUpdateResponseSchema,
  gameSuggestionsResponseSchema,
} from '@hz/shared';
import { requireStepUp } from '../auth/index.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import { rpcHttpError } from '../servers/routes.js';
import type { GameService } from './service.js';
import type { GameSettingsService } from './settings.js';
import type { GameFindingCache } from '../advisor/index.js';
import type { AdvisorService } from '../advisor/service.js';

export interface GameSettingsRoutesOptions {
  db: Db;
  now: Clock;
  games: GameService;
  settings: GameSettingsService;
  /** The suggestions of a game are the advisor's (same ids, state and "Anwenden"). */
  advisor: AdvisorService;
  gameCache?: GameFindingCache;
}

function asHttp(err: unknown): HttpError {
  return err instanceof HttpError ? err : rpcHttpError(err);
}

/**
 * M24 routes (packages/shared/src/api/game-settings.ts). Admin session everywhere
 * (global guard), module games (gate). Changing a setting has the same rules as
 * changing template values (PUT /games/:id): session only, plus step-up for
 * settings marked `stepUp` (whitelist). No free RCON command goes through here.
 */
export const gameSettingsRoutes: FastifyPluginAsync<GameSettingsRoutesOptions> = async (app, o) => {
  const stepUp = requireStepUp(o.now);
  const rowOf = (params: unknown) => {
    const { id } = gameIdParamsSchema.parse(params);
    const row = o.games.row(id);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  };

  app.get('/games/:id/settings', async (request) => {
    const row = rowOf(request.params);
    return gameSettingsResponseSchema.parse(await o.settings.view(row.id));
  });

  app.put('/games/:id/settings', async (request, reply) => {
    const row = rowOf(request.params);
    const body = gameSettingsUpdateRequestSchema.parse(request.body);
    if (o.settings.stepUpKeys(row, body.values).length > 0) {
      // FastifyReply is thenable, so check `sent` instead of the return value.
      await stepUp(request, reply);
      if (reply.sent) return reply;
    }
    let res;
    try {
      res = await o.settings.update(row.id, body.values);
    } catch (err) {
      const e = asHttp(err);
      if (e.status >= 500 || e.code === 'agent_offline') {
        writeAudit(o.db, o.now(), {
          actor: 'admin',
          action: 'game.settings_failed',
          target: row.id,
          details: { name: row.name, keys: Object.keys(body.values).sort(), error: e.code },
        });
      }
      throw e;
    }
    // Values come from the checked result (never echoed from the request).
    const values: Record<string, unknown> = {};
    for (const v of res.view.settings) {
      if (Object.hasOwn(body.values, v.setting.key)) values[v.setting.key] = v.value;
    }
    writeAudit(o.db, o.now(), {
      actor: 'admin',
      action: 'game.settings_changed',
      target: row.id,
      details: {
        name: row.name,
        values,
        live: res.results.filter((r) => r.applied === 'live').map((r) => r.key),
      },
    });
    return gameSettingsUpdateResponseSchema.parse(res);
  });

  app.get('/games/:id/suggestions', async (request) => {
    const row = rowOf(request.params);
    if (o.gameCache) {
      await o.gameCache.refreshGame(row.id);
      o.advisor.evaluate();
    }
    const suggestions = o.advisor
      .list({ all: true })
      .suggestions.filter((s) => s.target?.kind === 'game' && s.target.id === row.id);
    return gameSuggestionsResponseSchema.parse({
      suggestions: suggestions.slice(0, 50),
      skipped: o.gameCache?.skipped(row.id) ?? [],
    });
  });
};

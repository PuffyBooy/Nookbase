import type Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ContainerInfo, ServerDetail } from '@hz/shared';
import { aiRoutes } from '../ai/routes.js';
import { AiService } from '../ai/service.js';
import {
  defaultAiFetch,
  type AiFetch,
  type AiLookup,
  type AiProviderClient,
  type ProviderConfig,
} from '../ai/providers.js';
import { nextWallClock } from '../calendar.js';
import type { Clock } from '../clock.js';
import type { ContainerService } from '../containers/service.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import { containers as containersTable } from '../db/schema.js';
import type { GameService } from '../games/service.js';
import type { ModuleService } from '../modules/service.js';
import type { OpsServices } from '../ops/index.js';
import type { Scheduler } from '../scheduler.js';
import type { ServerService } from '../servers/service.js';
import type { ActionLookups } from './actions.js';
import { advisorRoutes } from './routes.js';
import { AdvisorService } from './service.js';

export interface AdvisorSetupDeps {
  db: Db;
  sqlite: Database.Database;
  box: SecretBox;
  now: Clock;
  log: FastifyBaseLogger;
  servers: ServerService;
  containers: ContainerService;
  games: GameService;
  modules: ModuleService;
  ops: OpsServices;
  scheduler: Scheduler;
  /** AI transport (tests: a fake, never the network). */
  aiFetch?: AiFetch;
  aiLookup?: AiLookup;
  /** Tests: a fake model instead of the provider clients. */
  aiProvider?: (cfg: ProviderConfig) => AiProviderClient;
}

function parse<T>(json: string | null): T | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/**
 * M24: Vorschläge (stage 1, always on) and the optional AI module `ai`.
 * Rules run after each inventory; the AI adds its suggestions to the same list
 * while the module is on.
 */
export async function setupAdvisor(
  app: FastifyInstance,
  d: AdvisorSetupDeps,
): Promise<{ advisor: AdvisorService; ai: AiService }> {
  const rowsOf = (serverId: string) =>
    d.db.select().from(containersTable).where(eq(containersTable.serverId, serverId)).all();
  const cpuLimitOf = (infoJson: string): number | null =>
    parse<Partial<ContainerInfo>>(infoJson)?.cpuLimit ?? null;

  const advisor = new AdvisorService({
    db: d.db,
    sqlite: d.sqlite,
    now: d.now,
    sources: {
      servers: () =>
        d.servers.list().map((s) => ({ id: s.id, name: s.name, connected: s.connected })),
      detail: (id) => d.servers.detail(id),
      isVirtual: (id) => d.servers.isVirtual(id),
      containerRows: rowsOf,
      protectedContainer: (row) => {
        const s = d.containers.summary(row.id);
        return { protected: s?.protected ?? false, gameId: s?.gameId ?? null };
      },
      games: () => (d.modules.enabled('games') ? d.games.list() : []),
      vulnscan: () => (d.modules.enabled('vulnscan') ? d.ops.vulnscan.state() : null),
    },
    onRuleError: (ruleId, err) =>
      d.log.error(
        { ruleId, err: err instanceof Error ? err.name : 'error' },
        'advisor rule failed',
      ),
  });
  d.servers.onInventoryStored(() => advisor.schedule());

  const ai = new AiService({
    db: d.db,
    box: d.box,
    now: d.now,
    fetch: d.aiFetch ?? defaultAiFetch,
    ...(d.aiLookup ? { lookup: d.aiLookup } : {}),
    ...(d.aiProvider ? { provider: d.aiProvider } : {}),
    enabled: () => d.modules.enabled('ai'),
    sources: {
      advisor,
      details: () => {
        const m = new Map<string, ServerDetail>();
        for (const s of d.servers.list()) {
          const det = d.servers.detail(s.id);
          if (det) m.set(s.id, det);
        }
        return m;
      },
      containers: () =>
        d.containers.list().map((c) => {
          const row = d.containers.row(c.id);
          return { ...c, cpuLimit: row ? cpuLimitOf(row.infoJson) : null };
        }),
      games: () => (d.modules.enabled('games') ? d.games.list() : []),
    },
  });
  advisor.addSource(() => ai.suggestions());

  // Daily analysis at the configured time, only while switched on (default off).
  let cancelAuto: (() => void) | null = null;
  const scheduleAuto = (): void => {
    cancelAuto?.();
    cancelAuto = null;
    const s = ai.settings();
    if (!s.autoAnalysis.enabled) return;
    const [h, m] = s.autoAnalysis.time.split(':').map(Number);
    cancelAuto = d.scheduler.at(
      'ai.autoAnalysis',
      (from) => nextWallClock(from, { hour: h ?? 3, minute: m ?? 30 }),
      async () => {
        if (!d.modules.enabled('ai') || !ai.settings().keySet) return;
        try {
          await ai.analyze();
        } catch (err) {
          d.log.warn({ err: err instanceof Error ? err.name : 'error' }, 'ai auto analysis failed');
        }
      },
    );
  };
  scheduleAuto();
  ai.onSettingsChange(scheduleAuto);

  const lookups: ActionLookups = {
    container: (id) => {
      const row = d.containers.row(id);
      return row
        ? { name: row.name, serverId: row.serverId, cpuLimit: cpuLimitOf(row.infoJson) }
        : null;
    },
    server: (id) => {
      const det = d.servers.detail(id);
      return det
        ? {
            name: det.server.name,
            updates: det.updates?.total ?? null,
            rebootRequired: det.rebootRequired === true,
          }
        : null;
    },
    game: (id) => {
      const g = d.games.summary(id);
      if (!g) return null;
      const mem = g.values.MEMORY;
      return {
        name: g.name,
        memory: typeof mem === 'string' ? mem : null,
        autoStopMinutes: g.autoStopMinutes,
      };
    },
  };

  app.addHook('onClose', async () => advisor.stop());
  await app.register(advisorRoutes, {
    prefix: '/api',
    db: d.db,
    now: d.now,
    advisor,
    lookups,
    root: app,
  });
  await app.register(aiRoutes, { prefix: '/api', db: d.db, now: d.now, ai });
  return { advisor, ai };
}

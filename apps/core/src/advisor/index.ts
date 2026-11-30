import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ContainerInfo, ServerDetail } from '@hz/shared';
import { aiRoutes } from '../ai/routes.js';
import { ExplainService } from '../ai/explain.js';
import { aiExtrasRoutes } from '../ai/extras-routes.js';
import type { AlertService } from '../alerts/service.js';
import type { ContainerRow } from '../db/schema.js';
import type { MetricsStore } from '../metrics/store.js';
import { AiService } from '../ai/service.js';
import {
  defaultAiFetch,
  type AiFetch,
  type AiLookup,
  type AiProviderClient,
  type ProviderConfig,
} from '../ai/providers.js';
import type { ReleaseFetch } from '../ai/stack-advice.js';
import { nextWallClock } from '../calendar.js';
import type { Clock } from '../clock.js';
import type { ContainerService } from '../containers/service.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import { containers as containersTable } from '../db/schema.js';
import type { GameService } from '../games/service.js';
import type { GameFindings, GameSuggestionService } from '../games/suggestions.js';
import type { RevisionStore } from '../docker/revisions.js';
import type { ModuleService } from '../modules/service.js';
import type { OpsServices } from '../ops/index.js';
import type { Scheduler } from '../scheduler.js';
import type { ServerService } from '../servers/service.js';
import type { ActionLookups } from './actions.js';
import type { Finding } from './rules.js';
import { advisorRoutes } from './routes.js';
import { AdvisorService } from './service.js';

/** Automatic recomputation of the game rules after inventories at most this often. */
const GAME_REFRESH_MS = 15 * 60_000;

/**
 * Game findings per game, recomputed in the background (the rules are async:
 * Modrinth, statistics). The advisor reads the cache synchronously.
 */
export class GameFindingCache {
  private readonly byGame = new Map<string, GameFindings>();
  private lastAll = 0;
  private running: Promise<void> | null = null;

  constructor(
    private readonly deps: {
      service: GameSuggestionService;
      games: GameService;
      enabled: () => boolean;
      now: Clock;
      log: FastifyBaseLogger;
    },
  ) {}

  findings(): Finding[] {
    if (!this.deps.enabled()) return [];
    return [...this.byGame.values()].flatMap((g) => g.findings);
  }

  skipped(gameId: string): GameFindings['skipped'] {
    return this.byGame.get(gameId)?.skipped ?? [];
  }

  /** Recomputes one game (the game tab). A game that is gone is dropped. */
  async refreshGame(gameId: string): Promise<void> {
    if (!this.deps.games.row(gameId)) {
      this.byGame.delete(gameId);
      return;
    }
    this.byGame.set(gameId, await this.deps.service.list(gameId));
  }

  /** Recomputes all games; one at a time, a failing game keeps its last result. */
  refreshAll(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      this.lastAll = this.deps.now();
      if (!this.deps.enabled()) {
        this.byGame.clear();
        return;
      }
      const ids = new Set(this.deps.games.list().map((g) => g.id));
      for (const id of this.byGame.keys()) if (!ids.has(id)) this.byGame.delete(id);
      for (const id of ids) {
        try {
          await this.refreshGame(id);
        } catch (err) {
          this.deps.log.warn(
            { gameId: id, err: err instanceof Error ? err.name : 'error' },
            'game suggestions failed',
          );
        }
      }
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** After an inventory: at most every 15 minutes. */
  due(): boolean {
    return this.deps.now() - this.lastAll >= GAME_REFRESH_MS;
  }
}

export interface AdvisorSetupDeps {
  db: Db;
  sqlite: Database.Database;
  box: SecretBox;
  now: Clock;
  log: FastifyBaseLogger;
  servers: ServerService;
  containers: ContainerService;
  games: GameService;
  /** M24 game rules (statistics, Modrinth): cached here, shown with all suggestions. */
  gameSuggestions?: GameSuggestionService;
  /** Settings of a game marked stepUp (whitelist), for the preview of game.setSetting. */
  gameSetting?: (gameId: string, key: string) => { label: string; stepUp: boolean } | null;
  modules: ModuleService;
  ops: OpsServices;
  /** M24 stack revisions (for the preview of stack.* actions). */
  stackRevisions?: RevisionStore;
  scheduler: Scheduler;
  /** AI transport (tests: a fake, never the network). */
  aiFetch?: AiFetch;
  aiLookup?: AiLookup;
  /** Tests: a fake model instead of the provider clients. */
  aiProvider?: (cfg: ProviderConfig) => AiProviderClient;
  /** Public GitHub release notes for the stack update advice (tests: a fake). */
  aiReleaseFetch?: ReleaseFetch;
  /** M24 "Warum?": alerts, metrics and at most N log lines of a container. */
  alerts: AlertService;
  metrics: MetricsStore;
  explainLogs: (row: ContainerRow, lines: number) => Promise<string[]>;
  /** M24 Wunschliste: open wishes for the AI snapshot. */
  wishes?: () => { gameId: string; label: string; votes: number; note: string }[];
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
): Promise<{
  advisor: AdvisorService;
  ai: AiService;
  gameCache: GameFindingCache | null;
  explain: ExplainService;
}> {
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
  let gameCache: GameFindingCache | null = null;
  if (d.gameSuggestions) {
    const cache = new GameFindingCache({
      service: d.gameSuggestions,
      games: d.games,
      enabled: () => d.modules.enabled('games'),
      now: d.now,
      log: d.log,
    });
    gameCache = cache;
    advisor.addFindingSource(() => cache.findings());
    advisor.addRefresher(() => cache.refreshAll());
  }
  d.servers.onInventoryStored(() => {
    advisor.schedule();
    if (gameCache?.due()) {
      void gameCache
        .refreshAll()
        .then(() => advisor.schedule())
        .catch(() => undefined);
    }
  });

  const ai = new AiService({
    db: d.db,
    box: d.box,
    now: d.now,
    fetch: d.aiFetch ?? defaultAiFetch,
    ...(d.aiLookup ? { lookup: d.aiLookup } : {}),
    ...(d.aiProvider ? { provider: d.aiProvider } : {}),
    ...(d.aiReleaseFetch ? { releaseFetch: d.aiReleaseFetch } : {}),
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
      wishes: () => (d.modules.enabled('games') && d.wishes ? d.wishes() : []),
    },
  });
  advisor.addSource(() => ai.suggestions());

  // M24 "Warum?": stage-1 next steps always, AI ones only while the module is on.
  const explain = new ExplainService({
    db: d.db,
    now: d.now,
    alerts: d.alerts,
    container: (serverId, name) =>
      d.db
        .select()
        .from(containersTable)
        .where(and(eq(containersTable.serverId, serverId), eq(containersTable.name, name)))
        .get(),
    gameOf: (row) => {
      if (!d.modules.enabled('games')) return null;
      const gameId = d.containers.summary(row.id)?.gameId ?? null;
      const g = gameId ? d.games.summary(gameId) : null;
      if (!g) return null;
      const mem = g.values.MEMORY;
      return { id: g.id, name: g.name, memory: typeof mem === 'string' ? mem : null };
    },
    server: (id) => d.servers.detail(id),
    samples: (serverId, since) => d.metrics.samples(serverId, since),
    logs: d.explainLogs,
    ai,
  });
  advisor.addSource(() => explain.suggestions('rule'));
  ai.addSuggestionSource(() => explain.suggestions('ai'));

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
        // M36: also with only the local model (no cloud key).
        if (!ai.ready()) return;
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
        serverName: g.serverName,
        memory: typeof mem === 'string' ? mem : null,
        autoStopMinutes: g.autoStopMinutes,
      };
    },
    gameSetting: (gameId, key) => d.gameSetting?.(gameId, key) ?? null,
    stackRevision: (serverId, project, revisionId) => {
      const rev = d.stackRevisions?.get(serverId, project, revisionId);
      return rev ? { createdAt: rev.createdAt, images: rev.services.map((x) => x.image) } : null;
    },
    stackImages: (serverId, project) =>
      d.stackRevisions?.list(serverId, project)[0]?.services.map((x) => x.image) ?? null,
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
  await app.register(aiExtrasRoutes, { prefix: '/api', db: d.db, now: d.now, ai, explain });
  return { advisor, ai, gameCache, explain };
}

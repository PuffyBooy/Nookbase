import type { FastifyBaseLogger } from 'fastify';
import type { AgentHub } from '../agents/hub.js';
import type { AiService } from '../ai/service.js';
import type { FetchLike } from '../checks/rdap.js';
import type { Clock } from '../clock.js';
import type { CloudService } from '../cloud/service.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import type { ModuleService } from '../modules/service.js';
import type { Scheduler } from '../scheduler.js';
import type { ServerService } from '../servers/service.js';
import type { ShareService } from '../share/service.js';
import { zonedFormat } from '../timezone.js';
import {
  ANNOUNCE_NOW,
  ANNOUNCE_WAIT,
  AUTOSCALE_TICK_MS,
  AutoscaleService,
  type AutoscaleOps,
} from './autoscale.js';
import type { MigrationService } from './migrate.js';
import type { GameNotifier } from './notify.js';
import { PackImportService } from './pack-import.js';
import type { PlusRoutesOptions } from './plus.js';
import type { GameScheduleService } from './schedules.js';
import type { GameService } from './service.js';
import type { GameSettingsService } from './settings.js';
import { WorldService } from './worlds.js';

/** M27 services (decorated as hzCore.gamePlus). */
export interface GamePlus {
  packs: PackImportService;
  worlds: WorldService;
  autoscale: AutoscaleService;
  /** The production wiring of the autoscaler (tested against M11/M15 in core tests). */
  autoscaleOps: AutoscaleOps;
  routeOptions: PlusRoutesOptions;
}

/** Short RCON versions of the announcements (rconFixed allows ASCII letters only). */
const RCON_TEXT: Record<string, string> = {
  [ANNOUNCE_WAIT]: 'Server zieht um sobald niemand spielt - Adresse bleibt gleich',
  [ANNOUNCE_NOW]: 'Server zieht jetzt um - in ein paar Minuten wieder da - Adresse bleibt gleich',
};
const WAIT_STEP_MS = 10_000;
const WAIT_MAX_MS = 30 * 60_000;

export function setupGamePlus(d: {
  db: Db;
  now: Clock;
  box: SecretBox;
  log: FastifyBaseLogger;
  hub: AgentHub;
  games: GameService;
  servers: ServerService;
  cloud: CloudService;
  modules: ModuleService;
  ai: AiService;
  shares: ShareService;
  scheduler: Scheduler;
  gameNotifier: GameNotifier;
  gameSchedules: GameScheduleService;
  gameSettings: GameSettingsService;
  /** The M11 migration service (exists once its routes are registered). */
  migration: () => MigrationService | null;
  fetch?: FetchLike;
  /** Pauses of long jobs (tests: none). */
  sleep?: (ms: number) => Promise<void>;
}): GamePlus {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const packs = new PackImportService({
    db: d.db,
    now: d.now,
    box: d.box,
    games: d.games,
    log: d.log,
    sleep,
    ...(d.fetch ? { fetch: d.fetch } : {}),
  });
  d.shares.setFriendPack((id) => packs.friendPack(id));
  const worlds = new WorldService({ db: d.db, now: d.now, games: d.games });
  const hhmm = zonedFormat('de-AT', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

  const machineOf = (serverId: string) =>
    d.cloud.overview().machines.find((m) => m.serverId === serverId);

  const ops: AutoscaleOps = {
    exists: (id) => d.games.row(id) !== undefined,
    serverOf: (id) => d.games.row(id)?.serverId ?? null,
    sample: (id) => {
      const s = d.games.summary(id);
      return { players: s?.players?.online ?? null, tps: s?.tps ?? null };
    },
    busy: (id) => d.games.isBusy(id),
    isCloud: (serverId) => d.cloud.ownsServer(serverId),
    overBudget: () => d.cloud.budget().state === 'over',
    pricesConfirmed: (serverId) => machineOf(serverId)?.cost.source === 'live',
    clock: (ms) => hhmm().format(ms),
    announce: async (id, text) => {
      const row = d.games.row(id);
      const t = row ? d.games.templates.get(row.templateId)?.template : undefined;
      const say = t?.rcon.sayCommand;
      const msg = RCON_TEXT[text];
      if (say && msg && d.games.isRunning(id)) {
        await d.games.rconFixed(id, say.replace('{msg}', msg)).catch(() => undefined);
      }
      await d.gameNotifier.announce(id, text).catch(() => false);
    },
    backup: async (id) => (await d.games.backupNow(id)).ok,
    ensureRunning: async (serverId) => {
      if (!(await d.cloud.ensureRunning(serverId, 'autoscale'))) return false;
      for (let waited = 0; waited < WAIT_MAX_MS; waited += WAIT_STEP_MS) {
        if (d.hub.isConnected(serverId)) return true;
        await sleep(WAIT_STEP_MS);
      }
      return d.hub.isConnected(serverId);
    },
    migrate: async (id, target) => {
      const m = d.migration();
      if (!m) return false;
      m.begin(id, { targetServerId: target });
      // The migration runs in the background of its service; wait for it, then poll
      // in case it is still settling (e.g. the relay re-target).
      await m.idle();
      for (let waited = 0; waited < WAIT_MAX_MS * 4; waited += WAIT_STEP_MS) {
        const phase = m.latest(id)?.phase;
        if (phase === 'done') return true;
        if (phase === 'failed') return false;
        await sleep(WAIT_STEP_MS);
      }
      return false;
    },
  };
  const autoscale = new AutoscaleService({ db: d.db, now: d.now, ops });
  d.scheduler.every('games.autoscale', AUTOSCALE_TICK_MS, async () => {
    if (d.modules.enabled('games') && d.modules.enabled('cloud')) await autoscale.tick();
  });

  const routeOptions: PlusRoutesOptions = {
    db: d.db,
    now: d.now,
    games: d.games,
    servers: d.servers,
    cloud: {
      enabled: () => d.modules.enabled('cloud'),
      offered: () => d.modules.enabled('cloud') && d.cloud.settings().status !== 'off',
      machines: () =>
        d.cloud
          .overview()
          .machines.filter((m): m is typeof m & { serverId: string } => m.serverId !== null)
          .map((m) => ({ serverId: m.serverId, name: m.name, size: m.size })),
    },
    ai: d.ai,
    packs,
    worlds,
    autoscale,
    shares: d.shares,
    schedules: d.gameSchedules,
    settings: d.gameSettings,
  };
  return { packs, worlds, autoscale, autoscaleOps: ops, routeOptions };
}

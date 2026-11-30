import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import {
  BRIEFING_DEFAULT_WINDOW_MS,
  BRIEFING_MAX_NAMES,
  BRIEFING_MAX_WINDOW_MS,
  BRIEFING_VISIT_GAP_MS,
  briefingResponseSchema,
  wallBriefingSchema,
  type BriefingItem,
  type BriefingResponse,
  type BriefingSkipped,
  type BriefingStatus,
  type BriefingTodo,
  type BriefingTone,
  type ModuleId,
  type ServerSummary,
  type UpdatesResponse,
  type WallBriefing,
} from '@hz/shared';
import { fromLocal, localTime } from '../calendar.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import {
  alerts,
  auditLog,
  checkResults,
  checks,
  containers,
  deployTargets,
  deploys,
  gameBackups,
  gamePlayerSessions,
  gameServers,
  githubRepos,
  scheduledTasks,
  selfhealEvents,
  speedtestResults,
  taskRuns,
  updateRuns,
  whitelistRequests,
  wichtigRestarts,
} from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { clockTime } from '../format.js';
import { wallSentence } from '../wall/service.js';

/**
 * M35 briefing (api/briefing.ts, docs/M35-BRIEFING-PLAN.md). Collects counts from the
 * existing tables and turns them into short German lines. Rules only, no AI: an
 * optional summarizer (BriefingSummarizer) is the extension point and is not set.
 *
 * Audit entries are read by `action`, `ts` and `target` only. `details_json` is never
 * selected, so nothing a caller put there can reach the briefing.
 */

/** Optional AI summary of the facts; returns null to keep the rule text only. */
export type BriefingSummarizer = (facts: BriefingFacts) => string | null;

export interface BriefingFacts {
  since: number;
  until: number;
  items: BriefingItem[];
  todos: BriefingTodo[];
  status: BriefingStatus;
}

export interface BriefingDeps {
  db: Db;
  now: Clock;
  modules: { enabled(id: ModuleId): boolean };
  servers: () => ServerSummary[];
  /** UpdateService.response(); null when the update service is not wired. */
  updates?: () => UpdatesResponse | null;
  summarizer?: BriefingSummarizer;
  /**
   * Number of open suggestions (M24, not merged yet). Once wired, `suggestions` leaves
   * `skipped` and a todo `suggestions_open` appears.
   */
  suggestions?: () => number;
}

interface OpenAlert {
  level: string;
  serverId: string | null;
  ackedAt: number | null;
}

/** Per admin user, in the settings table (no migration). */
const userStateSchema = z.object({
  readAt: z.number().int().nullable().default(null),
  lastSeenAt: z.number().int().nullable().default(null),
  visitStart: z.number().int().nullable().default(null),
});
type UserState = z.infer<typeof userStateSchema>;

export const briefingUserKey = (userId: number): string => `briefing.user.${userId}`;
/** The visit marker is written at most this often. */
const TOUCH_MS = 60_000;
/** Speedtest outlier: download below this share of the 30-day median. */
const SPEED_OUTLIER_SHARE = 0.5;
const SPEED_MIN_SAMPLES = 5;
const DAY_MS = 24 * 60 * 60_000;
/** Task runs are searched from this long before the window (longer than any task timeout). */
const TASK_LOOKBACK_MS = DAY_MS;
/** Ended player sessions are searched from this long before the window. */
const SESSION_LOOKBACK_MS = DAY_MS;
/** The wall polls every 15 s; its briefing line is recomputed at most once a minute. */
export const WALL_CACHE_MS = 60_000;

/** Wall: the night starts at 22:00 local time. */
const WALL_FROM_HOUR = 22;

/** Sources the briefing would use but that keep no history on this hub (listed in `skipped`). */
export const BRIEFING_SKIPPED: readonly BriefingSkipped[] = ['devices', 'suggestions'];

const intFmt = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 0 });
const mbitFmt = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 });

function n(v: number): string {
  return intFmt.format(v);
}

function plural(v: number, one: string, many: string): string {
  return `${n(v)} ${v === 1 ? one : many}`;
}

/** "nginx, db, gitea +2" (distinct, in first-seen order). */
function names(list: (string | null | undefined)[]): string {
  const uniq = [...new Set(list.filter((x): x is string => !!x))];
  const shown = uniq.slice(0, BRIEFING_MAX_NAMES).join(', ');
  const more = uniq.length - BRIEFING_MAX_NAMES;
  return more > 0 ? `${shown} +${n(more)}` : shown;
}

function withNames(head: string, list: (string | null | undefined)[]): string {
  const s = names(list);
  return s ? `${head}: ${s}` : head;
}

function dayKey(ms: number): string {
  const w = localTime(ms);
  return `${w.year}-${w.month}-${w.day}`;
}

/** "Seit 07:45", "Seit gestern 23:10", "Seit 24.11. 23:10". */
export function sinceLabel(since: number, now: number): string {
  const t = clockTime(since);
  if (dayKey(since) === dayKey(now)) return `Seit ${t}`;
  const w = localTime(now);
  if (dayKey(since) === dayKey(fromLocal(w.year, w.month, w.day - 1, 12, 0))) {
    return `Seit gestern ${t}`;
  }
  const s = localTime(since);
  return `Seit ${String(s.day).padStart(2, '0')}.${String(s.month).padStart(2, '0')}. ${t}`;
}

/** Start of the current wall night window: the last 22:00 local time. */
export function wallWindowStart(now: number): number {
  const w = localTime(now);
  return fromLocal(
    w.year,
    w.month,
    w.hour >= WALL_FROM_HOUR ? w.day : w.day - 1,
    WALL_FROM_HOUR,
    0,
  );
}

function worst(tones: BriefingTone[]): BriefingTone {
  if (tones.includes('crit')) return 'crit';
  if (tones.includes('warn')) return 'warn';
  return 'ok';
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] ?? null) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export class BriefingService {
  constructor(private readonly deps: BriefingDeps) {}

  private on(id: ModuleId): boolean {
    return this.deps.modules.enabled(id);
  }

  private userState(userId: number): UserState {
    const p = userStateSchema.safeParse(readSetting(this.deps.db, briefingUserKey(userId)) ?? {});
    return p.success ? p.data : { readAt: null, lastSeenAt: null, visitStart: null };
  }

  /**
   * Moves the visit marker: a fetch after more than BRIEFING_VISIT_GAP_MS of silence
   * starts a new visit whose window begins where the last one ended.
   */
  private touch(userId: number, now: number): UserState {
    const st = this.userState(userId);
    let next = st;
    if (st.lastSeenAt === null) {
      next = { ...st, lastSeenAt: now };
    } else if (now - st.lastSeenAt > BRIEFING_VISIT_GAP_MS) {
      next = { ...st, visitStart: st.lastSeenAt, lastSeenAt: now };
    } else if (now - st.lastSeenAt >= TOUCH_MS) {
      next = { ...st, lastSeenAt: now };
    }
    if (next !== st) writeSetting(this.deps.db, briefingUserKey(userId), next, now);
    return next;
  }

  /** GET /api/briefing for one admin user. */
  get(userId: number): BriefingResponse {
    const now = this.deps.now();
    return this.build(this.touch(userId, now), now);
  }

  /** POST /api/briefing/read: everything up to `at` (never in the future) is read. */
  markRead(userId: number, at: number): BriefingResponse {
    const now = this.deps.now();
    const st = this.touch(userId, now);
    const readAt = Math.min(Math.max(at, st.readAt ?? 0), now);
    const next = { ...st, readAt };
    writeSetting(this.deps.db, briefingUserKey(userId), next, now);
    return this.build(next, now);
  }

  private window(
    st: UserState,
    now: number,
  ): { since: number; kind: BriefingResponse['sinceKind'] } {
    const floor = now - BRIEFING_MAX_WINDOW_MS;
    const visit = st.visitStart;
    let since = now - BRIEFING_DEFAULT_WINDOW_MS;
    let kind: BriefingResponse['sinceKind'] = 'default';
    if (visit !== null) {
      since = visit;
      kind = 'last_visit';
    }
    if (st.readAt !== null && (visit === null || st.readAt > visit)) {
      since = st.readAt;
      kind = 'last_read';
    }
    return { since: Math.max(since, floor), kind };
  }

  private build(st: UserState, now: number): BriefingResponse {
    const { since, kind } = this.window(st, now);
    const items = this.items(since, now);
    // One query for the open alerts of this request (status and todos share it).
    const open = this.openAlerts();
    const todos = this.todos(open);
    const status = this.status(open);
    const summary = this.summary(since, now, items, todos);
    const ai = this.deps.summarizer?.({ since, until: now, items, todos, status }) ?? null;
    return briefingResponseSchema.parse({
      since: new Date(since).toISOString(),
      sinceKind: kind,
      sinceLabel: sinceLabel(since, now),
      generatedAt: new Date(now).toISOString(),
      readAt: st.readAt === null ? null : new Date(st.readAt).toISOString(),
      unread: items.length > 0,
      summary,
      aiSummary: ai === null ? null : ai.slice(0, 1000),
      status,
      items,
      todos,
      skipped: this.skipped(),
    });
  }

  // ---- current state ---------------------------------------------------------------

  /** Sources without data; `suggestions` drops out once a suggestions source is wired. */
  private skipped(): BriefingSkipped[] {
    return BRIEFING_SKIPPED.filter((s) => s !== 'suggestions' || !this.deps.suggestions);
  }

  private openAlerts(): OpenAlert[] {
    return this.deps.db
      .select({ level: alerts.level, serverId: alerts.serverId, ackedAt: alerts.ackedAt })
      .from(alerts)
      .where(inArray(alerts.state, ['open', 'acked']))
      .all();
  }

  private status(all: OpenAlert[]): BriefingStatus {
    const servers = this.deps.servers();
    const open = all.filter((a) => a.ackedAt === null);
    const up = servers.filter((s) => s.status !== 'crit' && s.status !== 'off').length;
    const crit = open.filter((a) => a.level === 'crit').length;
    const warn = open.filter((a) => a.level === 'warn').length;
    const tone: BriefingTone =
      servers.length === 0
        ? 'off'
        : crit > 0 || servers.some((s) => s.status === 'crit')
          ? 'crit'
          : warn > 0 || servers.some((s) => s.status === 'warn')
            ? 'warn'
            : 'ok';
    return {
      tone,
      sentence: wallSentence(
        servers,
        open.map((a) => ({ level: a.level, serverId: a.serverId })),
      ),
      serversTotal: servers.length,
      serversUp: up,
      alertsCrit: crit,
      alertsWarn: warn,
    };
  }

  // ---- what happened ---------------------------------------------------------------

  private items(since: number, until: number): BriefingItem[] {
    const out: (BriefingItem | null)[] = [
      this.alertsItem(since, until),
      this.restartsItem(since, until),
      this.on('selfheal') ? this.selfhealItem(since, until) : null,
      this.updatesItem(since, until),
      this.on('games') ? this.backupsItem(since, until) : null,
      this.on('tasks') ? this.tasksItem(since, until) : null,
      this.on('github') ? this.deploysItem(since, until) : null,
      this.on('games') ? this.gamesItem(since, until) : null,
      this.checksItem(since, until),
      this.on('speedtest') ? this.speedtestItem(since, until) : null,
    ];
    return out.filter((x): x is BriefingItem => x !== null);
  }

  private alertsItem(since: number, until: number): BriefingItem | null {
    const db = this.deps.db;
    const opened = db
      .select({ level: alerts.level })
      .from(alerts)
      .where(and(gt(alerts.openedAt, since), lte(alerts.openedAt, until)))
      .all();
    const resolved = db
      .select({ id: alerts.id })
      .from(alerts)
      .where(
        // state first: uses alerts_state_opened instead of a scan (no index on resolved_at).
        and(
          eq(alerts.state, 'resolved'),
          isNotNull(alerts.resolvedAt),
          gt(alerts.resolvedAt, since),
          lte(alerts.resolvedAt, until),
        ),
      )
      .all().length;
    if (opened.length === 0 && resolved === 0) return null;
    const crit = opened.filter((a) => a.level === 'crit').length;
    const parts: string[] = [];
    if (opened.length) {
      parts.push(
        plural(opened.length, 'neue Meldung', 'neue Meldungen') +
          (crit ? ` (${n(crit)} kritisch)` : ''),
      );
    }
    if (resolved) parts.push(`${n(resolved)} behoben`);
    return {
      category: 'alerts',
      tone: crit ? 'crit' : opened.some((a) => a.level === 'warn') ? 'warn' : 'info',
      text: parts.join(', '),
      count: opened.length + resolved,
      href: '/alerts',
    };
  }

  /** Audit by action/ts/target only (details_json is never read). */
  private auditTargets(actions: string[], since: number, until: number, actor?: string): string[] {
    return this.deps.db
      .select({ target: auditLog.target })
      .from(auditLog)
      .where(
        and(
          inArray(auditLog.action, actions),
          gt(auditLog.ts, since),
          lte(auditLog.ts, until),
          actor === undefined ? undefined : eq(auditLog.actor, actor),
        ),
      )
      .orderBy(asc(auditLog.ts))
      .all()
      .map((r) => r.target ?? '');
  }

  private containerNames(ids: string[]): Map<string, string> {
    const uniq = [...new Set(ids.filter(Boolean))];
    if (uniq.length === 0) return new Map();
    return new Map(
      this.deps.db
        .select({ id: containers.id, name: containers.name })
        .from(containers)
        .where(inArray(containers.id, uniq))
        .all()
        .map((r) => [r.id, r.name]),
    );
  }

  private gameNames(ids: string[]): Map<string, string> {
    const uniq = [...new Set(ids.filter(Boolean))];
    if (uniq.length === 0) return new Map();
    return new Map(
      this.deps.db
        .select({ id: gameServers.id, name: gameServers.name })
        .from(gameServers)
        .where(inArray(gameServers.id, uniq))
        .all()
        .map((r) => [r.id, r.name]),
    );
  }

  /**
   * Manual restarts: `container.restart` is audited before the agent acts and a failure
   * adds `container.restart_failed` (actor admin), so each failure cancels one attempt.
   * Automatic restarts of `wichtig` containers come from wichtig_restarts (with `ok`).
   */
  private restartsItem(since: number, until: number): BriefingItem | null {
    const attempts = this.auditTargets(['container.restart'], since, until, 'admin');
    const failedManual = this.auditTargets(['container.restart_failed'], since, until, 'admin');
    const manual = [...attempts];
    const failed: string[] = [];
    for (const id of failedManual) {
      const i = manual.indexOf(id);
      if (i === -1) continue;
      manual.splice(i, 1);
      failed.push(id);
    }
    const autoRows = this.deps.db
      .select({ containerId: wichtigRestarts.containerId, ok: wichtigRestarts.ok })
      .from(wichtigRestarts)
      .where(and(gt(wichtigRestarts.ts, since), lte(wichtigRestarts.ts, until)))
      .orderBy(asc(wichtigRestarts.ts))
      .all();
    const auto = autoRows.filter((r) => r.ok).map((r) => r.containerId);
    for (const r of autoRows) if (!r.ok) failed.push(r.containerId);
    const ok = manual.length + auto.length;
    if (ok === 0 && failed.length === 0) return null;
    const map = this.containerNames([...failed, ...manual, ...auto]);
    const parts: string[] = [];
    if (ok) {
      parts.push(
        plural(ok, 'Neustart', 'Neustarts') +
          (auto.length ? ` (${n(auto.length)} automatisch)` : ''),
      );
    }
    if (failed.length) {
      parts.push(
        ok
          ? `${n(failed.length)} fehlgeschlagen`
          : `${plural(failed.length, 'Neustart', 'Neustarts')} fehlgeschlagen`,
      );
    }
    return {
      category: 'restarts',
      tone: failed.length ? 'warn' : 'info',
      text: withNames(
        parts.join(', '),
        [...failed, ...manual, ...auto].map((id) => map.get(id)),
      ),
      count: ok + failed.length,
      href: '/containers',
    };
  }

  private selfhealItem(since: number, until: number): BriefingItem | null {
    const rows = this.deps.db
      .select({ container: selfhealEvents.container, action: selfhealEvents.action })
      .from(selfhealEvents)
      .where(and(gt(selfhealEvents.at, since), lte(selfhealEvents.at, until)))
      .orderBy(asc(selfhealEvents.at))
      .all();
    const restarts = rows.filter((r) => r.action === 'restart');
    const gaveUp = rows.filter((r) => r.action === 'gave_up' || r.action === 'restart_failed');
    if (restarts.length === 0 && gaveUp.length === 0) return null;
    const parts = [];
    if (restarts.length) parts.push(plural(restarts.length, 'Selbstheilung', 'Selbstheilungen'));
    if (gaveUp.length) parts.push(`${n(gaveUp.length)} ohne Erfolg`);
    return {
      category: 'selfheal',
      tone: gaveUp.length ? 'warn' : 'info',
      text: withNames(
        parts.join(', '),
        [...gaveUp, ...restarts].map((r) => r.container),
      ),
      count: restarts.length + gaveUp.length,
      href: '/automation',
    };
  }

  private updatesItem(since: number, until: number): BriefingItem | null {
    const rows = this.deps.db
      .select({ status: updateRuns.status, server: updateRuns.serverName })
      .from(updateRuns)
      .where(
        and(
          isNotNull(updateRuns.finishedAt),
          gt(updateRuns.finishedAt, since),
          lte(updateRuns.finishedAt, until),
          inArray(updateRuns.status, ['updated', 'rolled_back', 'failed', 'timeout']),
        ),
      )
      .orderBy(asc(updateRuns.finishedAt))
      .all();
    if (rows.length === 0) return null;
    const ok = rows.filter((r) => r.status === 'updated');
    const bad = rows.filter((r) => r.status !== 'updated');
    const parts = [];
    if (ok.length) parts.push(plural(ok.length, 'Update eingespielt', 'Updates eingespielt'));
    if (bad.length) parts.push(`${n(bad.length)} fehlgeschlagen oder zurückgerollt`);
    return {
      category: 'updates',
      tone: bad.length ? 'warn' : 'ok',
      text: withNames(
        parts.join(', '),
        [...bad, ...ok].map((r) => r.server),
      ),
      count: rows.length,
      href: '/servers',
    };
  }

  private backupsItem(since: number, until: number): BriefingItem | null {
    const ok = this.deps.db
      .select({ gameId: gameBackups.gameId })
      .from(gameBackups)
      .where(and(gt(gameBackups.createdAt, since), lte(gameBackups.createdAt, until)))
      .all();
    const failed = this.auditTargets(['game.backup_failed'], since, until);
    if (ok.length === 0 && failed.length === 0) return null;
    if (failed.length === 0) {
      return {
        category: 'backups',
        tone: 'ok',
        text: `${plural(ok.length, 'Backup', 'Backups')} ok`,
        count: ok.length,
        href: '/games',
      };
    }
    const map = this.gameNames(failed);
    const head =
      `${plural(failed.length, 'Backup', 'Backups')} fehlgeschlagen` +
      (ok.length ? `, ${n(ok.length)} ok` : '');
    return {
      category: 'backups',
      tone: 'crit',
      text: withNames(
        head,
        failed.map((id) => map.get(id)),
      ),
      count: ok.length + failed.length,
      href: '/games',
    };
  }

  private tasksItem(since: number, until: number): BriefingItem | null {
    // Index task_runs_task (task_id, started_at): runs started at most TASK_LOOKBACK_MS
    // before the window; finished_at is checked afterwards.
    const tasks = this.deps.db
      .select({ id: scheduledTasks.id, name: scheduledTasks.name })
      .from(scheduledTasks)
      .all();
    if (tasks.length === 0) return null;
    const nameOf = new Map(tasks.map((t) => [t.id, t.name]));
    const rows = this.deps.db
      .select({ taskId: taskRuns.taskId, state: taskRuns.state, finishedAt: taskRuns.finishedAt })
      .from(taskRuns)
      .where(
        and(
          inArray(
            taskRuns.taskId,
            tasks.map((t) => t.id),
          ),
          gt(taskRuns.startedAt, since - TASK_LOOKBACK_MS),
          lte(taskRuns.startedAt, until),
        ),
      )
      .all()
      .filter(
        (r) =>
          (r.state === 'ok' || r.state === 'failed') &&
          r.finishedAt !== null &&
          r.finishedAt > since &&
          r.finishedAt <= until,
      )
      .map((r) => ({ state: r.state, name: nameOf.get(r.taskId) ?? null }));
    if (rows.length === 0) return null;
    const failed = rows.filter((r) => r.state === 'failed');
    const head = failed.length
      ? `${plural(failed.length, 'Aufgabe', 'Aufgaben')} fehlgeschlagen, ${n(rows.length - failed.length)} ok`
      : `${plural(rows.length, 'Aufgabe', 'Aufgaben')} gelaufen, alle ok`;
    return {
      category: 'tasks',
      tone: failed.length ? 'warn' : 'ok',
      text: failed.length
        ? withNames(
            head,
            failed.map((r) => r.name),
          )
        : head,
      count: rows.length,
      href: '/automation',
    };
  }

  private deploysItem(since: number, until: number): BriefingItem | null {
    const rows = this.deps.db
      .select({ status: deploys.status, repo: githubRepos.fullName })
      .from(deploys)
      .innerJoin(deployTargets, eq(deploys.targetId, deployTargets.id))
      .leftJoin(githubRepos, eq(deployTargets.repoId, githubRepos.id))
      .where(and(gt(deploys.startedAt, since), lte(deploys.startedAt, until)))
      .orderBy(asc(deploys.startedAt))
      .all();
    if (rows.length === 0) return null;
    const failed = rows.filter((r) => r.status === 'failed');
    const head =
      plural(rows.length, 'Deploy', 'Deploys') +
      (failed.length ? `, ${n(failed.length)} fehlgeschlagen` : '');
    return {
      category: 'deploys',
      tone: failed.length ? 'crit' : 'info',
      text: withNames(
        head,
        [...failed, ...rows].map((r) => r.repo?.split('/').pop()),
      ),
      count: rows.length,
      href: '/github',
    };
  }

  private gamesItem(since: number, until: number): BriefingItem | null {
    // Open sessions via game_player_sessions_open (game_id, ended_at IS NULL); ended ones
    // via game_player_sessions_game (game_id, started_at) with a bounded range (started at
    // most SESSION_LOOKBACK_MS before the window), ended_at is checked afterwards.
    const games = this.deps.db
      .select({ id: gameServers.id, name: gameServers.name })
      .from(gameServers)
      .all();
    if (games.length === 0) return null;
    const nameOf = new Map(games.map((g) => [g.id, g.name]));
    const ids = games.map((g) => g.id);
    const pick = {
      gameId: gamePlayerSessions.gameId,
      player: gamePlayerSessions.player,
      startedAt: gamePlayerSessions.startedAt,
    };
    const open = this.deps.db
      .select(pick)
      .from(gamePlayerSessions)
      .where(and(inArray(gamePlayerSessions.gameId, ids), isNull(gamePlayerSessions.endedAt)))
      .all();
    const ended = this.deps.db
      .select({ ...pick, endedAt: gamePlayerSessions.endedAt })
      .from(gamePlayerSessions)
      .where(
        and(
          inArray(gamePlayerSessions.gameId, ids),
          gt(gamePlayerSessions.startedAt, since - SESSION_LOOKBACK_MS),
          lte(gamePlayerSessions.startedAt, until),
        ),
      )
      .all()
      .filter((r) => r.endedAt !== null && r.endedAt > since);
    const rows = [...open, ...ended]
      .filter((r) => r.startedAt <= until)
      .map((r) => ({ player: r.player, game: nameOf.get(r.gameId) ?? null }));
    if (rows.length === 0) return null;
    const players = new Set(rows.map((r) => r.player)).size;
    const head = `${plural(players, 'Spieler', 'Spieler')} in ${plural(rows.length, 'Sitzung', 'Sitzungen')}`;
    return {
      category: 'games',
      tone: 'info',
      text: withNames(
        head,
        rows.map((r) => r.game),
      ),
      count: rows.length,
      href: '/games',
    };
  }

  private checksItem(since: number, until: number): BriefingItem | null {
    const rows = this.deps.db
      .select({ checkId: checkResults.checkId, name: checks.name })
      .from(checkResults)
      .innerJoin(checks, eq(checkResults.checkId, checks.id))
      .where(
        and(eq(checkResults.ok, false), gt(checkResults.ts, since), lte(checkResults.ts, until)),
      )
      .orderBy(asc(checkResults.ts))
      .all();
    if (rows.length === 0) return null;
    const ids = new Set(rows.map((r) => r.checkId));
    return {
      category: 'checks',
      tone: 'warn',
      text: withNames(
        `${plural(ids.size, 'Website', 'Websites')} mit ${plural(rows.length, 'Fehlschlag', 'Fehlschlägen')}`,
        rows.map((r) => r.name),
      ),
      count: ids.size,
      href: '/websites',
    };
  }

  private speedtestItem(since: number, until: number): BriefingItem | null {
    const db = this.deps.db;
    const inWindow = db
      .select({ ok: speedtestResults.ok, down: speedtestResults.downloadMbps })
      .from(speedtestResults)
      .where(and(gt(speedtestResults.at, since), lte(speedtestResults.at, until)))
      .all();
    if (inWindow.length === 0) return null;
    const history = db
      .select({ down: speedtestResults.downloadMbps })
      .from(speedtestResults)
      .where(
        and(
          eq(speedtestResults.ok, true),
          gte(speedtestResults.at, until - 30 * DAY_MS),
          lte(speedtestResults.at, since),
        ),
      )
      .all()
      .map((r) => r.down)
      .filter((v): v is number => v !== null);
    const med = history.length >= SPEED_MIN_SAMPLES ? median(history) : null;
    const failed = inWindow.filter((r) => !r.ok).length;
    const slow =
      med === null
        ? []
        : inWindow.filter((r) => r.ok && r.down !== null && r.down < med * SPEED_OUTLIER_SHARE);
    if (failed === 0 && slow.length === 0) return null;
    const parts = [];
    if (slow.length && med !== null) {
      const low = Math.min(...slow.map((r) => r.down ?? 0));
      parts.push(
        `${plural(slow.length, 'Speedtest', 'Speedtests')} langsam (${mbitFmt.format(low)} statt ${mbitFmt.format(med)} Mbit/s)`,
      );
    }
    if (failed) parts.push(`${plural(failed, 'Speedtest', 'Speedtests')} fehlgeschlagen`);
    return {
      category: 'speedtest',
      tone: 'warn',
      text: parts.join(', '),
      count: slow.length + failed,
      href: '/internet',
    };
  }

  // ---- what is waiting -------------------------------------------------------------

  private todos(open: OpenAlert[]): BriefingTodo[] {
    const out: BriefingTodo[] = [];
    const unacked = open.filter((a) => a.ackedAt === null);
    if (unacked.length) {
      out.push({
        kind: 'alerts_unacked',
        tone: unacked.some((a) => a.level === 'crit') ? 'crit' : 'warn',
        text: `${plural(unacked.length, 'Meldung', 'Meldungen')} nicht bestätigt`,
        count: unacked.length,
        href: '/alerts',
      });
    }
    const upd = this.deps.updates?.() ?? null;
    if (upd) {
      const pending = upd.servers.filter(
        (s) => (s.os?.total ?? 0) > 0 || s.agent.upToDate === false || s.core?.upToDate === false,
      );
      if (pending.length) {
        const security = upd.servers.reduce((a, s) => a + (s.os?.security ?? 0), 0);
        out.push({
          kind: 'updates_pending',
          tone: security > 0 ? 'warn' : 'info',
          text: withNames(
            `Updates offen auf ${plural(pending.length, 'Server', 'Servern')}` +
              (security ? ` (${n(security)} Sicherheit)` : ''),
            pending.map((s) => s.name),
          ),
          count: pending.length,
          href: '/servers',
        });
      }
      const reboot = upd.servers.filter((s) => s.rebootRequired === true);
      if (reboot.length) {
        out.push({
          kind: 'reboot_needed',
          tone: 'warn',
          text: withNames(
            'Neustart nötig',
            reboot.map((s) => s.name),
          ),
          count: reboot.length,
          href: '/servers',
        });
      }
    }
    if (this.on('games')) {
      const wl = this.deps.db
        .select({ id: whitelistRequests.id })
        .from(whitelistRequests)
        .where(eq(whitelistRequests.state, 'pending'))
        .all().length;
      if (wl) {
        out.push({
          kind: 'whitelist_requests',
          tone: 'info',
          text: `${plural(wl, 'Whitelist-Anfrage', 'Whitelist-Anfragen')} warten`,
          count: wl,
          href: '/games',
        });
      }
    }
    const suggestions = this.deps.suggestions?.() ?? 0;
    if (suggestions > 0) {
      out.push({
        kind: 'suggestions_open',
        tone: 'info',
        text: `${plural(suggestions, 'Vorschlag', 'Vorschläge')} offen`,
        count: suggestions,
        href: null,
      });
    }
    const down = this.deps.db
      .select({ name: checks.name })
      .from(checks)
      .where(and(eq(checks.enabled, true), eq(checks.status, 'crit')))
      .all();
    if (down.length) {
      out.push({
        kind: 'checks_down',
        tone: 'crit',
        text: withNames(
          `${plural(down.length, 'Website', 'Websites')} gerade nicht erreichbar`,
          down.map((r) => r.name),
        ),
        count: down.length,
        href: '/websites',
      });
    }
    return out;
  }

  // ---- text ------------------------------------------------------------------------

  private summary(
    since: number,
    now: number,
    items: BriefingItem[],
    todos: BriefingTodo[],
  ): string {
    const label = sinceLabel(since, now);
    const happened = items.length
      ? `${label}: ${items.map((i) => i.text.split(':')[0]).join(', ')}.`
      : `${label} ist nichts passiert.`;
    const open = todos.length
      ? ` Offen: ${todos.map((t) => t.text.split(':')[0]).join(', ')}.`
      : '';
    // The status sentence already heads the page (shell header) and is not repeated.
    return `${happened}${open}`.slice(0, 1000);
  }

  private wallCache: { at: number; value: WallBriefing } | null = null;

  /** Compact wall variant (since 22:00): counts only, no names. Cached WALL_CACHE_MS. */
  wall(): WallBriefing {
    const now = this.deps.now();
    const c = this.wallCache;
    if (c && now >= c.at && now - c.at < WALL_CACHE_MS) return c.value;
    const value = this.wallFresh(now);
    this.wallCache = { at: now, value };
    return value;
  }

  private wallFresh(now: number): WallBriefing {
    const since = wallWindowStart(now);
    const items = this.items(since, now);
    const parts = items.map((i) => {
      switch (i.category) {
        case 'alerts':
          // Counts only ("2 neue Meldungen (1 kritisch), 1 behoben"), never titles.
          return i.text;
        case 'restarts':
          // Head without the names: "2 Neustarts (1 automatisch), 1 fehlgeschlagen".
          return i.text.split(':')[0] ?? '';
        case 'selfheal':
          return plural(i.count, 'Selbstheilung', 'Selbstheilungen');
        case 'updates':
          return plural(i.count, 'Update', 'Updates');
        case 'backups':
          return i.tone === 'crit' ? 'Backup fehlgeschlagen' : 'Backups ok';
        case 'tasks':
          return i.tone === 'ok' ? 'Aufgaben ok' : 'Aufgabe fehlgeschlagen';
        case 'deploys':
          return plural(i.count, 'Deploy', 'Deploys');
        case 'games':
          return plural(i.count, 'Spielsitzung', 'Spielsitzungen');
        case 'checks':
          return plural(i.count, 'Website-Ausfall', 'Website-Ausfälle');
        case 'speedtest':
          return 'Internet langsam';
      }
    });
    return wallBriefingSchema.parse({
      label: `Seit ${clockTime(since)}`,
      sentence: parts.length ? `${parts.join(', ')}.` : 'Nichts Besonderes.',
      tone: worst(items.map((i) => i.tone)),
    });
  }
}

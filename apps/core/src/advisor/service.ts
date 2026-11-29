import type Database from 'better-sqlite3';
import {
  SUGGESTION_SNOOZE_DAYS,
  type ContainerInfo,
  type GameSummary,
  type ListeningPort,
  type PortMapping,
  type ServerDetail,
  type Suggestion,
  type SuggestionListResponse,
  type VulnScanState,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { sha256Hex } from '../crypto.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import type { ContainerRow } from '../db/schema.js';
import {
  ADVISOR_RULES,
  runRules,
  type AdvisorContainer,
  type AdvisorGame,
  type AdvisorInput,
  type AdvisorRule,
  type AdvisorServer,
  type Finding,
} from './rules.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
export const ADVISOR_STATE_SETTING = 'advisor.state';
/** Forget the state of a cause that has not been seen for this long. */
const FORGET_AFTER_MS = 30 * DAY;
/** Re-evaluate on a list request when the last run is older than this. */
const STALE_MS = 60_000;
/** Debounce after an inventory: several servers report within seconds. */
const DEBOUNCE_MS = 2_000;

interface CauseState {
  firstSeenAt: number;
  lastSeenAt: number;
  dismissedAt?: number;
  snoozedUntil?: number;
}

export interface AdvisorSources {
  servers(): { id: string; name: string; connected: boolean }[];
  detail(id: string): ServerDetail | null;
  isVirtual(id: string): boolean;
  containerRows(serverId: string): ContainerRow[];
  protectedContainer(row: ContainerRow): { protected: boolean; gameId: string | null };
  games(): GameSummary[];
  /** null while the vulnscan module is off. */
  vulnscan(): VulnScanState | null;
}

export interface AdvisorDeps {
  db: Db;
  sqlite: Database.Database;
  now: Clock;
  sources: AdvisorSources;
  rules?: readonly AdvisorRule[];
  onRuleError?: (ruleId: string, err: unknown) => void;
}

/** Stable id of a cause: rule + key. */
export function suggestionId(ruleId: string, key: string): string {
  return sha256Hex(`suggestion:${ruleId}:${key}`).slice(0, 24);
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
 * Stage-1 suggestions (docs/M24-KI-PLAN.md): runs the rules after each inventory
 * (debounced) and on demand, keeps first-seen, dismissed and snoozed per cause
 * in `settings` (no migration), and lets other modules (the AI) add their own
 * suggestions through `addSource`.
 */
export class AdvisorService {
  private findings: Finding[] = [];
  private evaluatedAt: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly extra = new Set<() => Suggestion[]>();
  private readonly findingSources = new Set<() => Finding[]>();
  private readonly refreshers = new Set<() => Promise<void>>();
  private readonly rules: readonly AdvisorRule[];

  constructor(private readonly deps: AdvisorDeps) {
    this.rules = deps.rules ?? ADVISOR_RULES;
  }

  /** Another source of suggestions (AI). Its ids must not clash with rule ids. */
  addSource(fn: () => Suggestion[]): () => void {
    this.extra.add(fn);
    return () => this.extra.delete(fn);
  }

  /**
   * Findings computed elsewhere (game rules need Modrinth and statistics, so they
   * are cached by their module). They get the same state as rule findings:
   * first seen, dismissed, snoozed, forgotten after 30 days.
   */
  addFindingSource(fn: () => Finding[]): () => void {
    this.findingSources.add(fn);
    return () => this.findingSources.delete(fn);
  }

  /** Async work that updates a finding source; awaited by refresh(). */
  addRefresher(fn: () => Promise<void>): () => void {
    this.refreshers.add(fn);
    return () => this.refreshers.delete(fn);
  }

  /** "Neu prüfen": updates the finding sources (errors are skipped), then evaluates. */
  async refresh(): Promise<Finding[]> {
    await Promise.all([...this.refreshers].map((fn) => fn().catch(() => undefined)));
    return this.evaluate();
  }

  /** Called after an inventory was stored. */
  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.evaluate();
    }, DEBOUNCE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ---- input -----------------------------------------------------------------------

  private hourly(serverId: string, column: 'ram' | 'swap' | 'disk_max', since: number) {
    return this.deps.sqlite
      .prepare(
        `SELECT ts, ${column} AS v FROM metrics_1h WHERE server_id = ? AND ts >= ? AND ${column} IS NOT NULL ORDER BY ts`,
      )
      .all(serverId, since) as { ts: number; v: number }[];
  }

  private playedHours(gameId: string, since: number): number {
    const row = this.deps.sqlite
      .prepare(
        'SELECT COUNT(*) AS n FROM game_player_hours WHERE game_id = ? AND hour_ts >= ? AND peak > 0',
      )
      .get(gameId, since) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  input(): AdvisorInput {
    const now = this.deps.now();
    const src = this.deps.sources;
    const servers: AdvisorServer[] = [];
    for (const s of src.servers()) {
      const d = src.detail(s.id);
      if (!d) continue;
      const containers: AdvisorContainer[] = src.containerRows(s.id).map((row) => {
        const info = parse<Partial<ContainerInfo>>(row.infoJson) ?? {};
        const ctl = src.protectedContainer(row);
        return {
          id: row.id,
          name: row.name,
          image: row.image,
          state: row.state,
          health: row.health,
          cpuLimit: info.cpuLimit,
          protected: ctl.protected || info.role !== undefined,
          gameId: ctl.gameId ?? (row.gameLabel ? `label:${row.gameLabel}` : null),
          ports: parse<PortMapping[]>(row.portsJson) ?? [],
        };
      });
      servers.push({
        id: s.id,
        name: s.name,
        online: s.connected || src.isVirtual(s.id),
        cpuCores: d.system?.cpuCores ?? null,
        ramPct: d.server.ramPct,
        ramHours: this.hourly(s.id, 'ram', now - 7 * DAY).map((r) => r.v),
        swapHours: this.hourly(s.id, 'swap', now - DAY).map((r) => r.v),
        diskHours: this.hourly(s.id, 'disk_max', now - 7 * DAY).map((r) => ({
          ts: r.ts + HOUR / 2,
          pct: r.v,
        })),
        updates: d.updates,
        rebootRequired: d.rebootRequired,
        fail2banBanned: d.fail2banBanned,
        listeningPorts: d.listeningPorts as ListeningPort[],
        containers,
      });
    }
    const games: AdvisorGame[] = src.games().map((g) => ({
      id: g.id,
      name: g.name,
      serverId: g.serverId,
      serverName: g.serverName,
      lastBackupAt: g.lastBackupAt === null ? null : Date.parse(g.lastBackupAt),
      playedHours14d: this.playedHours(g.id, now - 14 * DAY),
    }));
    const vs = src.vulnscan();
    const vulns = vs
      ? vs.results.map((r) => ({
          serverId: r.serverId,
          serverName: r.serverName,
          containerName: r.containerName,
          critical: r.scan.counts.critical,
          high: r.scan.counts.high,
        }))
      : null;
    return { now, servers, games, vulns };
  }

  // ---- state -----------------------------------------------------------------------

  private readState(): Record<string, CauseState> {
    const raw = readSetting(this.deps.db, ADVISOR_STATE_SETTING);
    if (!raw || typeof raw !== 'object') return {};
    return raw as Record<string, CauseState>;
  }

  private writeState(s: Record<string, CauseState>): void {
    writeSetting(this.deps.db, ADVISOR_STATE_SETTING, s, this.deps.now());
  }

  /** Runs the rules now and updates first/last seen. */
  evaluate(): Finding[] {
    const now = this.deps.now();
    const found = runRules(this.input(), this.rules, this.deps.onRuleError);
    const seen = new Set(found.map((f) => `${f.ruleId}\u0000${f.key}`));
    for (const src of this.findingSources) {
      let more: Finding[];
      try {
        more = src();
      } catch (err) {
        this.deps.onRuleError?.('source', err);
        continue;
      }
      for (const f of more) {
        const k = `${f.ruleId}\u0000${f.key}`;
        if (seen.has(k)) continue;
        seen.add(k);
        found.push(f);
      }
    }
    const state = this.readState();
    for (const f of found) {
      const id = suggestionId(f.ruleId, f.key);
      const st = state[id];
      if (st) st.lastSeenAt = now;
      else state[id] = { firstSeenAt: now, lastSeenAt: now };
    }
    const kept = Object.fromEntries(
      Object.entries(state).filter(([, st]) => now - st.lastSeenAt <= FORGET_AFTER_MS),
    );
    this.writeState(kept);
    this.findings = found;
    this.evaluatedAt = now;
    return found;
  }

  private fresh(): void {
    if (this.evaluatedAt === null || this.deps.now() - this.evaluatedAt > STALE_MS) this.evaluate();
  }

  private toSuggestion(f: Finding, state: Record<string, CauseState>): Suggestion | null {
    const now = this.deps.now();
    const id = suggestionId(f.ruleId, f.key);
    const st = state[id] ?? { firstSeenAt: now, lastSeenAt: now };
    if (f.minAgeMs !== undefined && now - st.firstSeenAt < f.minAgeMs) return null;
    return {
      id,
      source: 'rule',
      ruleId: f.ruleId,
      area: f.area,
      severity: f.severity,
      title: f.title,
      why: f.why,
      evidence: f.evidence,
      serverId: f.serverId,
      serverName: f.serverName,
      target: f.target,
      action: f.action,
      firstSeenAt: new Date(st.firstSeenAt).toISOString(),
      ...this.stateOf(id, state),
    };
  }

  private stateOf(
    id: string,
    state: Record<string, CauseState>,
  ): Pick<Suggestion, 'state' | 'snoozedUntil'> {
    const st = state[id];
    const now = this.deps.now();
    if (st?.dismissedAt !== undefined) return { state: 'dismissed', snoozedUntil: null };
    if (st?.snoozedUntil !== undefined && st.snoozedUntil > now) {
      return { state: 'snoozed', snoozedUntil: new Date(st.snoozedUntil).toISOString() };
    }
    return { state: 'open', snoozedUntil: null };
  }

  /** All current suggestions (rules and extra sources), with their state. */
  all(): Suggestion[] {
    this.fresh();
    const state = this.readState();
    const rule = this.findings
      .map((f) => this.toSuggestion(f, state))
      .filter((s): s is Suggestion => s !== null);
    const extra: Suggestion[] = [];
    for (const fn of this.extra) {
      for (const s of fn()) extra.push({ ...s, ...this.stateOf(s.id, state) });
    }
    const order = { crit: 0, warn: 1, info: 2 } as const;
    return [...rule, ...extra].sort(
      (a, b) =>
        order[a.severity] - order[b.severity] ||
        a.area.localeCompare(b.area) ||
        a.title.localeCompare(b.title),
    );
  }

  get(id: string): Suggestion | null {
    return this.all().find((s) => s.id === id) ?? null;
  }

  list(opts: { serverId?: string; all?: boolean } = {}): SuggestionListResponse {
    const every = this.all().filter(
      (s) => opts.serverId === undefined || s.serverId === opts.serverId,
    );
    const open = every.filter((s) => s.state === 'open');
    const counts = { crit: 0, warn: 0, info: 0 };
    for (const s of open) counts[s.severity] += 1;
    return {
      suggestions: opts.all ? every : open,
      counts,
      hidden: every.length - open.length,
      evaluatedAt: this.evaluatedAt === null ? null : new Date(this.evaluatedAt).toISOString(),
    };
  }

  private mutate(id: string, fn: (st: CauseState) => void): Suggestion | null {
    const s = this.get(id);
    if (!s) return null;
    const state = this.readState();
    const now = this.deps.now();
    const st = state[id] ?? { firstSeenAt: Date.parse(s.firstSeenAt), lastSeenAt: now };
    fn(st);
    state[id] = st;
    this.writeState(state);
    return this.get(id);
  }

  /** "Ausblenden": hidden while the cause stays. */
  dismiss(id: string): Suggestion | null {
    return this.mutate(id, (st) => {
      st.dismissedAt = this.deps.now();
      delete st.snoozedUntil;
    });
  }

  /** "Später": hidden for SUGGESTION_SNOOZE_DAYS days. */
  snooze(id: string): Suggestion | null {
    return this.mutate(id, (st) => {
      st.snoozedUntil = this.deps.now() + SUGGESTION_SNOOZE_DAYS * DAY;
      delete st.dismissedAt;
    });
  }

  restore(id: string): Suggestion | null {
    return this.mutate(id, (st) => {
      delete st.snoozedUntil;
      delete st.dismissedAt;
    });
  }
}

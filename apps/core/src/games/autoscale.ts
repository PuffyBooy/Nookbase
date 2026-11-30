import { like } from 'drizzle-orm';
import { z } from 'zod';
import {
  AUTOSCALE_BLOCK_TEXT,
  autoscaleRuleSchema,
  decideAutoscale,
  type AutoscaleBlock,
  type AutoscaleRule,
  type AutoscaleState,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { settings } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';

/**
 * M27 auto scaling (docs/M27-M28-PLAN.md "Auto-Skalierung auf Azure").
 *
 * One rule per game (off by default) in settings `game.autoscale.<id>`. Every
 * tick takes a sample (players, TPS) and runs decideAutoscale. A due move runs
 * only when nobody is online, or at the rule's time with an announcement, never
 * over budget and never without a confirmed (live) price for the big machine.
 *
 * The move itself: announce, backup, start the target machine (Azure, M22),
 * then the M11 migration (world over Tailscale with sha256, relay target of
 * M15 switched, old container stopped). Friends keep the relay address.
 */

export const autoscaleKey = (gameId: string): string => `game.autoscale.${gameId}`;
const KEY_RE = /^game\.autoscale\.([A-Za-z0-9_-]{8,64})$/;
export const AUTOSCALE_TICK_MS = 60_000;

export const ANNOUNCE_WAIT =
  'Der Server zieht bald auf einen anderen Rechner um, sobald niemand mehr spielt. Die Adresse bleibt gleich.';
export const ANNOUNCE_NOW =
  'Der Server zieht jetzt um und ist in ein paar Minuten wieder da. Die Adresse bleibt gleich.';

/** What the service needs from the rest of the core (fakes in tests). */
export interface AutoscaleOps {
  /** Game ids that exist. */
  exists(gameId: string): boolean;
  serverOf(gameId: string): string | null;
  sample(gameId: string): { players: number | null; tps: number | null };
  busy(gameId: string): boolean;
  isCloud(serverId: string): boolean;
  overBudget(): boolean;
  /** Live (not estimated) price of the machine behind `serverId`. */
  pricesConfirmed(serverId: string): boolean;
  /** "HH:MM" in the core's time zone. */
  clock(ms: number): string;
  announce(gameId: string, text: string): Promise<void>;
  backup(gameId: string): Promise<boolean>;
  /** Starts a sleeping cloud machine; true once its agent is connected. */
  ensureRunning(serverId: string): Promise<boolean>;
  /** Runs the M11 migration to completion; true when the game runs on the target. */
  migrate(gameId: string, targetServerId: string): Promise<boolean>;
}

interface Mem {
  pending: 'up' | 'down' | null;
  since: number | null;
  blocked: AutoscaleBlock | null;
  announced: boolean;
  lastMoveAt: number | null;
  lastText: string | null;
  /** The last move failed (status crit until the next good one). */
  lastFailed: boolean;
}

const POSITION_TEXT = {
  small: 'Läuft auf dem normalen Server.',
  big: 'Läuft auf dem großen Server.',
  other: 'Läuft auf keinem der beiden Server, die Regel wartet.',
} as const;

const storedSchema = z.object({ rule: z.unknown() });

export class AutoscaleService {
  private readonly mem = new Map<string, Mem>();
  private readonly moving = new Set<string>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: { db: Db; now: Clock; ops: AutoscaleOps }) {}

  rule(gameId: string): AutoscaleRule | null {
    const s = storedSchema.safeParse(readSetting(this.deps.db, autoscaleKey(gameId)));
    if (!s.success || s.data.rule === null) return null;
    const r = autoscaleRuleSchema.safeParse(s.data.rule);
    return r.success ? r.data : null;
  }

  setRule(gameId: string, rule: AutoscaleRule | null): void {
    writeSetting(this.deps.db, autoscaleKey(gameId), { rule }, this.deps.now());
    this.mem.delete(gameId);
  }

  private memOf(gameId: string): Mem {
    let m = this.mem.get(gameId);
    if (!m) {
      m = {
        pending: null,
        since: null,
        blocked: null,
        announced: false,
        lastMoveAt: null,
        lastText: null,
        lastFailed: false,
      };
      this.mem.set(gameId, m);
    }
    return m;
  }

  private position(rule: AutoscaleRule, serverId: string | null): 'small' | 'big' | 'other' {
    if (serverId === rule.smallServerId) return 'small';
    if (serverId === rule.bigServerId) return 'big';
    return 'other';
  }

  state(gameId: string): AutoscaleState {
    const rule = this.rule(gameId);
    const m = this.memOf(gameId);
    const iso = (ms: number | null): string | null =>
      ms === null ? null : new Date(ms).toISOString();
    const position = rule ? this.position(rule, this.deps.ops.serverOf(gameId)) : 'other';
    const active = rule?.enabled === true;
    const status = !active
      ? 'off'
      : m.lastFailed
        ? 'crit'
        : m.blocked !== null || position === 'other'
          ? 'warn'
          : 'ok';
    const text = !rule
      ? 'Keine Regel.'
      : !active
        ? 'Regel ausgeschaltet.'
        : [
            POSITION_TEXT[position],
            m.pending === 'up'
              ? 'Umzug auf den großen Server fällig.'
              : m.pending === 'down'
                ? 'Umzug zurück fällig.'
                : null,
            m.blocked ? AUTOSCALE_BLOCK_TEXT[m.blocked] : null,
            m.lastText ? `Zuletzt: ${m.lastText}` : null,
          ]
            .filter((x): x is string => x !== null)
            .join(' ');
    return {
      position,
      pending: m.pending,
      since: iso(m.since),
      blocked: m.blocked,
      lastMoveAt: iso(m.lastMoveAt),
      lastText: m.lastText,
      status,
      text,
    };
  }

  /** Game ids with a stored rule. */
  private ruleIds(): string[] {
    const rows = this.deps.db
      .select({ key: settings.key })
      .from(settings)
      .where(like(settings.key, 'game.autoscale.%'))
      .all();
    return rows.map((r) => KEY_RE.exec(r.key)?.[1]).filter((x): x is string => x !== undefined);
  }

  async tick(): Promise<void> {
    const ops = this.deps.ops;
    for (const gameId of this.ruleIds()) {
      if (this.moving.has(gameId) || !ops.exists(gameId)) continue;
      const rule = this.rule(gameId);
      if (!rule?.enabled) continue;
      const m = this.memOf(gameId);
      const position = this.position(rule, ops.serverOf(gameId));
      const now = this.deps.now();
      const s = ops.sample(gameId);
      const d = decideAutoscale({
        rule,
        position,
        sample: { at: now, players: s.players, tps: s.tps },
        pending: m.pending,
        since: m.since,
        overBudget: ops.overBudget(),
        pricesConfirmed: ops.pricesConfirmed(rule.bigServerId),
        clock: ops.clock(now),
      });
      if (d.pending !== m.pending) m.announced = false;
      m.pending = d.pending;
      m.since = d.since;
      let blocked = d.blocked;
      if (d.move === 'up' && !ops.isCloud(rule.bigServerId)) blocked = 'not_cloud';
      if (d.move !== null && ops.busy(gameId)) blocked = 'busy';
      m.blocked = blocked;
      if (blocked === 'players_online' && rule.announce && !m.announced) {
        m.announced = true;
        await ops.announce(gameId, ANNOUNCE_WAIT).catch(() => undefined);
      }
      if (d.move === null || blocked !== null) continue;
      const target = d.move === 'up' ? rule.bigServerId : rule.smallServerId;
      const playersNow = s.players ?? 0;
      this.moving.add(gameId);
      const p = this.move(gameId, d.move, target, rule, playersNow > 0).finally(() => {
        this.moving.delete(gameId);
      });
      this.running.add(p);
      void p.finally(() => this.running.delete(p));
    }
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private async move(
    gameId: string,
    dir: 'up' | 'down',
    target: string,
    rule: AutoscaleRule,
    withPlayers: boolean,
  ): Promise<void> {
    const ops = this.deps.ops;
    const m = this.memOf(gameId);
    const done = (ok: boolean, text: string): void => {
      m.lastMoveAt = this.deps.now();
      m.lastText = text;
      m.lastFailed = !ok;
      m.pending = null;
      m.since = null;
      m.announced = false;
      writeAudit(this.deps.db, this.deps.now(), {
        actor: 'system',
        action: ok ? 'game.autoscale_moved' : 'game.autoscale_failed',
        target: gameId,
        details: { dir, target, text },
      });
    };
    if (rule.announce && withPlayers)
      await ops.announce(gameId, ANNOUNCE_NOW).catch(() => undefined);
    if (!(await ops.backup(gameId))) return done(false, 'Backup fehlgeschlagen, kein Umzug.');
    if (ops.isCloud(target) && !(await ops.ensureRunning(target))) {
      return done(false, 'Zielserver startet nicht, kein Umzug.');
    }
    const ok = await ops.migrate(gameId, target).catch(() => false);
    done(
      ok,
      ok
        ? dir === 'up'
          ? 'Auf den großen Server umgezogen.'
          : 'Zurück auf den normalen Server umgezogen.'
        : 'Umzug fehlgeschlagen, der Server läuft am alten Platz weiter.',
    );
  }
}

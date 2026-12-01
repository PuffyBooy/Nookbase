import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  FINANCE_MAX_CENTS,
  FINANCE_MAX_GOALS,
  goalSchema,
  type FinanceError,
  type Goal,
  type GoalView,
} from '@hz/shared';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { addMonths, currentMonth, monthDiff, monthOfDate } from './months.js';

export const GOALS_SETTING = 'finance.goals';
export const GOAL_DEPOSITS_KEPT = 24;
/** Window of deposits that sets the pace of a manual goal. */
export const PACE_WINDOW_MS = 90 * 24 * 60 * 60_000;
const MONTH_MS = 30 * 24 * 60 * 60_000;
/** Forecasts further away are "never" (null). */
const MAX_FORECAST_MONTHS = 1200;

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** `g_` + 12 random [a-z0-9] (rejection sampling, no modulo bias). */
export function newGoalId(): string {
  let out = '';
  while (out.length < 12) {
    for (const b of randomBytes(16)) {
      if (b < 252 && out.length < 12) out += ID_ALPHABET[b % 36];
    }
  }
  return `g_${out}`;
}

/** Goals in `settings`; every entry is checked with goalSchema on read. */
export class GoalStore {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  list(): Goal[] {
    const raw = readSetting(this.db, GOALS_SETTING);
    const arr = z.array(z.unknown()).safeParse(raw);
    if (!arr.success) return [];
    const out: Goal[] = [];
    const seen = new Set<string>();
    for (const item of arr.data) {
      const g = goalSchema.safeParse(item);
      if (!g.success || seen.has(g.data.id)) continue;
      seen.add(g.data.id);
      out.push(g.data);
      if (out.length >= FINANCE_MAX_GOALS) break;
    }
    return out.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
  }

  get(id: string): Goal | null {
    return this.list().find((g) => g.id === id) ?? null;
  }

  save(goals: Goal[]): void {
    writeSetting(
      this.db,
      GOALS_SETTING,
      goals.map((g) => goalSchema.parse(g)),
      this.now(),
    );
  }

  /** Replaces one goal (validated). */
  put(goal: Goal): void {
    const list = this.list();
    const i = list.findIndex((g) => g.id === goal.id);
    if (i === -1) list.push(goal);
    else list[i] = goal;
    this.save(list);
  }

  remove(id: string): boolean {
    const list = this.list();
    const next = list.filter((g) => g.id !== id);
    if (next.length === list.length) return false;
    this.save(next);
    return true;
  }
}

/** Current value of a goal's source: cents, or an error (null cents). */
export interface SourceValue {
  cents: number | null;
  error: FinanceError | null;
}

/** Saving per month of a goal (deposits of the last 90 days, else the plan). */
export function goalPace(goal: Goal, now: number): number | null {
  return goalPaceOf(goal, now)?.cents ?? null;
}

function goalPaceOf(
  goal: Goal,
  now: number,
): { cents: number; source: 'deposits' | 'plan' } | null {
  if (goal.source.kind === 'manual') {
    const from = Math.max(goal.createdAt, now - PACE_WINDOW_MS);
    const sum = goal.deposits.filter((d) => d.at >= from).reduce((a, d) => a + d.amountCents, 0);
    const months = Math.max(1, (now - from) / MONTH_MS);
    const pace = Math.round(sum / months);
    if (pace > 0) return { cents: Math.min(FINANCE_MAX_CENTS, pace), source: 'deposits' };
  }
  return goal.monthlyCents === null ? null : { cents: goal.monthlyCents, source: 'plan' };
}

export function goalView(goal: Goal, value: SourceValue, now: number): GoalView {
  const month = currentMonth(now);
  const current = value.cents;
  const progress = current === null ? 0 : Math.min(1, Math.max(0, current / goal.targetCents));
  let forecastMonth: string | null = null;
  let neededPerMonthCents: number | null = null;
  const pace = goalPaceOf(goal, now);
  if (current !== null) {
    const remaining = goal.targetCents - current;
    if (remaining <= 0) {
      forecastMonth = goal.reachedAt === null ? month : currentMonth(goal.reachedAt);
      neededPerMonthCents = goal.deadline === null ? null : 0;
    } else {
      if (pace !== null && pace.cents > 0) {
        const months = Math.ceil(remaining / pace.cents);
        if (months <= MAX_FORECAST_MONTHS) forecastMonth = addMonths(month, months);
      }
      if (goal.deadline !== null) {
        const left = Math.max(1, monthDiff(month, monthOfDate(goal.deadline)));
        neededPerMonthCents = Math.min(FINANCE_MAX_CENTS, Math.ceil(remaining / left));
      }
    }
  }
  return {
    ...goal,
    currentCents:
      current === null ? null : Math.max(-FINANCE_MAX_CENTS, Math.min(FINANCE_MAX_CENTS, current)),
    progress,
    forecastMonth,
    neededPerMonthCents,
    paceCents: pace?.cents ?? null,
    paceSource: pace?.source ?? null,
    sourceError: value.error,
  };
}

/** A goal with deadline whose forecast is later than the deadline (or unknown). */
export function goalBehind(v: GoalView): boolean {
  if (v.deadline === null || v.archived || v.currentCents === null) return false;
  if (v.currentCents >= v.targetCents) return false;
  if (v.forecastMonth === null) return v.monthlyCents !== null || v.deposits.length > 0;
  return v.forecastMonth > monthOfDate(v.deadline);
}

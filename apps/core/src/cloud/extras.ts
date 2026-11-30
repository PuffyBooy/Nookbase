import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { CLOUD_BUDGET_DEFAULT_EUR } from '@hz/shared';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import { settings as settingsTable } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';

/**
 * M33 state next to the cloud_machines table, in `settings` (no migration):
 * - `cloud.budget`: total budget over all clouds { limitEur, hardStop };
 * - `cloud.machine.<id>`: per machine the provider ids, deletion protection, auto-off,
 *   the price cap and the budget exemption of a start over budget;
 * - `cloud.spent`: cost of machines deleted this month, per provider (the budget keeps
 *   counting them after the row is gone).
 */

const BUDGET_KEY = 'cloud.budget';
/** M22 kept the budget in the Azure settings; read once as the default. */
const LEGACY_AZURE_KEY = 'cloud.azure.settings';

const budgetSchema = z.object({
  limitEur: z.number().min(1).max(10_000),
  hardStop: z.boolean().catch(true),
});
export type BudgetSettings = z.infer<typeof budgetSchema>;

const SPENT_KEY = 'cloud.spent';
const spentSchema = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  byProvider: z.record(z.string().regex(/^[a-z]{2,20}$/), z.number().nonnegative().max(1e6)),
});

export class BudgetStore {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  get(): BudgetSettings {
    const p = budgetSchema.safeParse(readSetting(this.db, BUDGET_KEY));
    if (p.success) return p.data;
    const legacy = z
      .object({ budgetEurPerMonth: z.number().min(1).max(10_000) })
      .safeParse(readSetting(this.db, LEGACY_AZURE_KEY));
    return {
      limitEur: legacy.success ? legacy.data.budgetEurPerMonth : CLOUD_BUDGET_DEFAULT_EUR,
      hardStop: true,
    };
  }

  /** Cost of machines deleted in `month`, per provider (other months: empty). */
  spent(month: string): Record<string, number> {
    const p = spentSchema.safeParse(readSetting(this.db, SPENT_KEY));
    return p.success && p.data.month === month ? p.data.byProvider : {};
  }

  /** Freezes the month cost of a deleted machine (`month` from HZ_TIMEZONE). */
  addSpent(month: string, provider: string, eur: number): void {
    if (!(eur > 0)) return;
    const byProvider = { ...this.spent(month) };
    byProvider[provider] = Math.round(((byProvider[provider] ?? 0) + eur) * 10_000) / 10_000;
    writeSetting(this.db, SPENT_KEY, { month, byProvider }, this.now());
  }

  set(patch: Partial<BudgetSettings>): BudgetSettings {
    const next = { ...this.get(), ...patch };
    writeSetting(this.db, BUDGET_KEY, next, this.now());
    return next;
  }
}

const refsSchema = z.record(z.string().regex(/^[a-zA-Z]{1,30}$/), z.string().max(300));

const metaSchema = z.object({
  refs: refsSchema.catch({}),
  protected: z.boolean().catch(false),
  offAt: z
    .string()
    .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
    .nullable()
    .catch(null),
  offDays: z.array(z.number().int().min(1).max(7)).max(7).catch([]),
  /** Compute price cap per month of the confirmed size (EUR), null = none. */
  monthCapEur: z.number().nonnegative().nullable().catch(null),
  freeTier: z.boolean().catch(false),
  /** Size facts of extra providers (Azure takes them from its fixed list). */
  vcpus: z.number().nonnegative().catch(0),
  ramGb: z.number().nonnegative().catch(0),
  /** YYYY-MM: started or ordered over budget with step-up, the hard stop skips it. */
  budgetExemptMonth: z.string().nullable().catch(null),
  /** YYYY-MM-DD of the last auto-off (one per day). */
  lastAutoOffDay: z.string().nullable().catch(null),
});
export type MachineMeta = z.infer<typeof metaSchema>;

export const EMPTY_META: MachineMeta = metaSchema.parse({});

export class MachineMetaStore {
  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  private key(id: string): string {
    return `cloud.machine.${id}`;
  }

  get(id: string): MachineMeta {
    const p = metaSchema.safeParse(readSetting(this.db, this.key(id)) ?? {});
    return p.success ? p.data : { ...EMPTY_META };
  }

  patch(id: string, patch: Partial<MachineMeta>): MachineMeta {
    const next = { ...this.get(id), ...patch };
    writeSetting(this.db, this.key(id), next, this.now());
    return next;
  }

  saveRefs(id: string, patch: Record<string, string | null>): void {
    const refs: Record<string, string> = { ...this.get(id).refs };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) Reflect.deleteProperty(refs, k);
      else refs[k] = v;
    }
    this.patch(id, { refs: refsSchema.parse(refs) });
  }

  remove(id: string): void {
    this.db
      .delete(settingsTable)
      .where(eq(settingsTable.key, this.key(id)))
      .run();
  }
}

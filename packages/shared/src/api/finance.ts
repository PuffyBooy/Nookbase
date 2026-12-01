import { z } from 'zod';
import { caCertSchema, integrationUrlSchema } from './integrations.js';

/**
 * M43 "Finanzen" (ROADMAP M43, docs/M43-FINANZEN-PLAN.md). Module `finance` (off by default).
 *
 * The hub does not keep a ledger itself. Bookings live in Firefly III (App-Store
 * template `firefly-iii`), which pulls bank transactions over PSD2 (Enable Banking)
 * with its Data Importer. The depot lives in Ghostfolio (template `ghostfolio`).
 * This module reads both over their REST APIs and adds what they lack: savings
 * goals with a picture that fills up, a monthly overview and rule based hints.
 * AI is not part of this module (later via the M24 module `ai`, always optional).
 *
 * Rules for every outgoing request: the same as M14 (`integrations/http.ts`):
 * integrationUrlSchema, no redirects, 8 s timeout, 4 MB cap, self-signed only with
 * a pasted CA. Tokens are AES-256-GCM encrypted in `settings`, the API only says
 * `tokenSet`. Changing a URL, token or CA needs step-up; when the origin changes
 * without a new token in the same request, the stored token is dropped.
 * Error codes are fixed (FINANCE_ERRORS), never the remote body.
 *
 * Read only, with one exception: POST /api/finance/accounts/:id/balance (step-up)
 * sets the opening balance of one Firefly asset account so that its current
 * balance matches the bank (the bank import brings bookings, never a balance).
 * Ghostfolio is never written. Goals of source `manual` are stored in the hub.
 *
 * Routes (admin session, 404 module_disabled when off):
 * GET    /api/finance/settings                 -> FinanceSettings
 * PUT    /api/finance/settings                 FinanceSettingsUpdate -> FinanceSettings (step-up, see financeSettingsNeedsStepUp)
 * DELETE /api/finance/settings/:service        service = firefly|ghostfolio, forget URL/token/CA (step-up)
 * POST   /api/finance/test/:service            -> FinanceTestResult (tries the stored connection)
 * GET    /api/finance/overview?month=YYYY-MM   -> FinanceOverview (default: current month, Europe/Vienna or HZ_TZ)
 * GET    /api/finance/sources                  -> FinanceSources (accounts + piggy banks to link goals)
 * POST   /api/finance/accounts/:id/balance     AccountBalanceSet -> AccountBalanceResult (step-up)
 * GET    /api/finance/goals                    -> { goals: GoalView[] }
 * POST   /api/finance/goals                    GoalCreate -> GoalView (max FINANCE_MAX_GOALS)
 * PATCH  /api/finance/goals/:id                GoalUpdate -> GoalView
 * DELETE /api/finance/goals/:id                -> 204 (also deletes its image)
 * POST   /api/finance/goals/:id/deposit        GoalDeposit -> GoalView (only source manual)
 * PUT    /api/finance/goals/:id/image          raw body image/png|image/jpeg|image/webp, <= FINANCE_IMAGE_MAX_BYTES -> GoalView
 * DELETE /api/finance/goals/:id/image          -> GoalView (back to the preset)
 * GET    /api/finance/goals/:id/image          -> the image (nosniff, CSP sandbox, private cache)
 *
 * Amounts are integer cents. Firefly sends decimal strings ("1234.50"); the core
 * converts them exactly (no float math) with parseAmountToCents.
 *
 * Alerts:
 * - `finance:sync` (warn): Firefly unreachable or token rejected 3 polls in a row.
 * - `finance:stale:<accountId>` (info): an asset account linked to a bank got no new
 *   transaction for FINANCE_STALE_DAYS days ("Bank-Abgleich prüfen: Freigabe
 *   vermutlich abgelaufen"). PSD2 consents run out after 90 to 180 days.
 * - `finance:goal:<id>` (info, once): a goal reached 100 %.
 */

export const FINANCE_SERVICES = ['firefly', 'ghostfolio'] as const;
export const financeServiceSchema = z.enum(FINANCE_SERVICES);
export type FinanceService = z.infer<typeof financeServiceSchema>;

export const FINANCE_MAX_GOALS = 30;
export const FINANCE_IMAGE_MAX_BYTES = 1024 * 1024;
export const FINANCE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const FINANCE_STALE_DAYS = 10;
/** Poll of Firefly/Ghostfolio (cache of overview/sources, stale/sync alerts). */
export const FINANCE_POLL_MS = 15 * 60_000;
/** Max amount (100 Mio. €) for goals and deposits. */
export const FINANCE_MAX_CENTS = 10_000_000_000;

export const FINANCE_ERRORS = [
  'not_configured',
  'unauthorized',
  'unreachable',
  'timeout',
  'tls',
  'redirect',
  'bad_response',
] as const;
export const financeErrorSchema = z.enum(FINANCE_ERRORS);
export type FinanceError = z.infer<typeof financeErrorSchema>;

/** German texts for FINANCE_ERRORS (UI and alerts). */
export const FINANCE_ERROR_TEXT: Record<FinanceError, string> = {
  not_configured: 'Nicht eingerichtet',
  unauthorized: 'Token abgelehnt',
  unreachable: 'Nicht erreichbar',
  timeout: 'Zeitüberschreitung',
  tls: 'TLS-Fehler (Zertifikat prüfen)',
  redirect: 'Weiterleitung (Adresse prüfen)',
  bad_response: 'Unerwartete Antwort',
};

// ---- Amounts -------------------------------------------------------------------------

export const centsSchema = z.number().int().min(-FINANCE_MAX_CENTS).max(FINANCE_MAX_CENTS);
export const positiveCentsSchema = z.number().int().min(1).max(FINANCE_MAX_CENTS);

/**
 * Exact decimal string -> cents ("1234.5" -> 123450, "-0.07" -> -7). Rounds half
 * away from zero after the second decimal. null for anything that is not a plain
 * decimal number or is out of range.
 */
export function parseAmountToCents(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    value = value.toFixed(6);
  }
  if (typeof value !== 'string') return null;
  const m = /^\s*([+-])?(\d{1,15})(?:\.(\d{1,12}))?\s*$/.exec(value);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const whole = Number(m[2]);
  const frac = (m[3] ?? '').padEnd(3, '0');
  let cents = whole * 100 + Number(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1;
  if (!Number.isSafeInteger(cents) || cents > FINANCE_MAX_CENTS * 10) return null;
  return cents === 0 ? 0 : sign * cents;
}

// ---- Settings ------------------------------------------------------------------------

export const financeServiceSettingsSchema = z.strictObject({
  url: z.string().max(200).nullable(),
  tokenSet: z.boolean(),
  caCertSet: z.boolean(),
  /** Result of the last poll; null before the first one. */
  lastOkAt: z.number().int().nullable(),
  lastError: financeErrorSchema.nullable(),
});
export type FinanceServiceSettings = z.infer<typeof financeServiceSettingsSchema>;

export const financeSettingsSchema = z.strictObject({
  firefly: financeServiceSettingsSchema,
  ghostfolio: financeServiceSettingsSchema,
  /** Installed App-Store apps that fit (prefill for the URL fields). */
  suggestions: z.array(
    z.strictObject({
      service: financeServiceSchema,
      appId: z.string().max(64),
      url: z.string().max(200),
    }),
  ),
});
export type FinanceSettings = z.infer<typeof financeSettingsSchema>;

/** Firefly: Personal Access Token (JWT, long). Ghostfolio: security token of the user. */
export const financeTokenSchema = z
  .string()
  .min(16)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/, { message: 'Token ohne Leer- und Sonderzeichen' });

const financeServiceUpdateSchema = z.strictObject({
  url: integrationUrlSchema.nullable().optional(),
  token: financeTokenSchema.optional(),
  caCert: caCertSchema.nullable().optional(),
});

export const financeSettingsUpdateSchema = z
  .strictObject({
    firefly: financeServiceUpdateSchema.optional(),
    ghostfolio: financeServiceUpdateSchema.optional(),
  })
  .refine((v) => v.firefly !== undefined || v.ghostfolio !== undefined, {
    message: 'nothing to update',
  });
export type FinanceSettingsUpdate = z.infer<typeof financeSettingsUpdateSchema>;

/** Every change of URL, token or CA needs step-up (there is nothing else to change). */
export function financeSettingsNeedsStepUp(body: FinanceSettingsUpdate): boolean {
  return [body.firefly, body.ghostfolio].some(
    (s) =>
      s !== undefined && (s.url !== undefined || s.token !== undefined || s.caCert !== undefined),
  );
}

export const financeTestResultSchema = z.strictObject({
  ok: z.boolean(),
  error: financeErrorSchema.nullable(),
  /** Firefly/Ghostfolio version when ok. */
  version: z.string().max(40).nullable(),
});
export type FinanceTestResult = z.infer<typeof financeTestResultSchema>;

// ---- Overview ------------------------------------------------------------------------

export const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'YYYY-MM' });

export const financeOverviewQuerySchema = z.strictObject({
  month: monthSchema.optional(),
});

export const financeMonthSchema = z.strictObject({
  month: monthSchema,
  incomeCents: centsSchema,
  /** Positive number (money spent). */
  expenseCents: centsSchema,
});
export type FinanceMonth = z.infer<typeof financeMonthSchema>;

export const financeCategorySchema = z.strictObject({
  /** Firefly category name, "Ohne Kategorie" for none. */
  name: z.string().max(120),
  expenseCents: centsSchema,
  /** Same category in the month before (for the arrow). */
  prevExpenseCents: centsSchema,
});

export const financeAccountSchema = z.strictObject({
  id: z.string().max(32),
  name: z.string().max(120),
  balanceCents: centsSchema,
  /** ISO 4217, accounts in other currencies are listed but not summed. */
  currency: z.string().length(3),
  /** Last 4 IBAN characters, never the full IBAN. */
  ibanEnd: z.string().max(4).nullable(),
  lastTransactionAt: z.number().int().nullable(),
  stale: z.boolean(),
});
export type FinanceAccount = z.infer<typeof financeAccountSchema>;

/** Firefly account id in a route (digits only). */
export const financeAccountIdSchema = z.string().regex(/^\d{1,12}$/);

/** The real balance from the bank app; the hub adjusts the opening balance to it. */
export const accountBalanceSetSchema = z.strictObject({ balanceCents: centsSchema });
export type AccountBalanceSet = z.infer<typeof accountBalanceSetSchema>;

export const accountBalanceResultSchema = z.strictObject({
  /** Balance Firefly reports after the change. */
  balanceCents: centsSchema,
  /** New opening balance and its date (YYYY-MM-DD). */
  openingBalanceCents: centsSchema,
  openingBalanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type AccountBalanceResult = z.infer<typeof accountBalanceResultSchema>;

export const FINANCE_HINT_KINDS = [
  'category_up',
  'category_down',
  'savings_rate',
  'negative_month',
  'goal_reached',
  'goal_behind',
  'stale_account',
] as const;

/** Rule based hints (no AI). The UI builds the German sentence from the fields. */
export const financeHintSchema = z.strictObject({
  kind: z.enum(FINANCE_HINT_KINDS),
  /** Category, goal or account name. */
  subject: z.string().max(120).nullable(),
  amountCents: centsSchema.nullable(),
  /** Share 0..1 (savings rate) or change in percent points (category). */
  ratio: z.number().min(-100).max(100).nullable(),
});
export type FinanceHint = z.infer<typeof financeHintSchema>;

export const financePortfolioSchema = z.strictObject({
  valueCents: centsSchema,
  investedCents: centsSchema,
  /** Total performance (net), 0.12 = +12 %. */
  performance: z.number().min(-1).max(1000).nullable(),
  currency: z.string().length(3),
});

export const financeOverviewSchema = z.strictObject({
  month: monthSchema,
  currency: z.string().length(3),
  firefly: z.strictObject({ ok: z.boolean(), error: financeErrorSchema.nullable() }),
  ghostfolio: z.strictObject({ ok: z.boolean(), error: financeErrorSchema.nullable() }),
  incomeCents: centsSchema,
  expenseCents: centsSchema,
  /** income - expense. */
  netCents: centsSchema,
  /** net / income, null when income is 0. */
  savingsRate: z.number().min(-100).max(1).nullable(),
  /** Sum of asset accounts in `currency`. */
  balanceCents: centsSchema,
  /** balance + portfolio value (when Ghostfolio is set). */
  netWorthCents: centsSchema,
  /** The 12 months ending with `month`, oldest first. */
  months: z.array(financeMonthSchema).max(12),
  /** Top 8 expense categories of `month`, largest first. */
  categories: z.array(financeCategorySchema).max(8),
  accounts: z.array(financeAccountSchema).max(100),
  portfolio: financePortfolioSchema.nullable(),
  hints: z.array(financeHintSchema).max(10),
  /** Time of the data (cache). */
  fetchedAt: z.number().int().nullable(),
});
export type FinanceOverview = z.infer<typeof financeOverviewSchema>;

export const financeSourcesSchema = z.strictObject({
  accounts: z.array(
    z.strictObject({
      id: z.string().max(32),
      name: z.string().max(120),
      balanceCents: centsSchema,
    }),
  ),
  piggyBanks: z.array(
    z.strictObject({
      id: z.string().max(32),
      name: z.string().max(120),
      currentCents: centsSchema,
      targetCents: centsSchema.nullable(),
    }),
  ),
});
export type FinanceSources = z.infer<typeof financeSourcesSchema>;

// ---- Goals ---------------------------------------------------------------------------

/** Built-in pictures (SVG in packages/ui, fill from bottom). */
export const GOAL_PRESETS = [
  'motorrad',
  'auto',
  'fahrrad',
  'reise',
  'haus',
  'laptop',
  'konsole',
  'kamera',
  'notgroschen',
  'geschenk',
  'ring',
  'sparschwein',
] as const;
export const goalPresetSchema = z.enum(GOAL_PRESETS);
export type GoalPreset = z.infer<typeof goalPresetSchema>;

export const goalIdSchema = z.string().regex(/^g_[a-z0-9]{12}$/);

const fireflyIdSchema = z.string().regex(/^\d{1,12}$/);

export const goalSourceSchema = z.discriminatedUnion('kind', [
  /** Amount kept in the hub, changed with deposits. */
  z.strictObject({ kind: z.literal('manual'), savedCents: centsSchema }),
  /** Firefly piggy bank ("Sparschwein"): current amount comes from Firefly. */
  z.strictObject({ kind: z.literal('firefly_piggy'), piggyBankId: fireflyIdSchema }),
  /** Balance of a Firefly asset account (e.g. a savings account). */
  z.strictObject({ kind: z.literal('firefly_account'), accountId: fireflyIdSchema }),
  /** Value of the Ghostfolio portfolio. */
  z.strictObject({ kind: z.literal('portfolio') }),
]);
export type GoalSource = z.infer<typeof goalSourceSchema>;

const dateSchema = z.iso.date();

export const goalNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\p{Cc}<>]+$/u, { message: 'Keine Steuerzeichen oder spitzen Klammern' });

export const goalCreateSchema = z.strictObject({
  name: goalNameSchema,
  targetCents: positiveCentsSchema,
  source: goalSourceSchema,
  preset: goalPresetSchema,
  /** Optional deadline; then the view says how much per month is needed. */
  deadline: dateSchema.nullable().optional(),
  /** Planned saving per month (for the forecast when there is no history yet). */
  monthlyCents: positiveCentsSchema.nullable().optional(),
});
export type GoalCreate = z.infer<typeof goalCreateSchema>;

export const goalUpdateSchema = goalCreateSchema
  .partial()
  .extend({ archived: z.boolean().optional(), order: z.number().int().min(0).max(1000).optional() })
  .refine((v) => Object.keys(v).length >= 1, { message: 'nothing to update' });
export type GoalUpdate = z.infer<typeof goalUpdateSchema>;

export const goalDepositSchema = z.strictObject({
  /** Negative = withdrawal. */
  amountCents: centsSchema.refine((c) => c !== 0, { message: 'Betrag darf nicht 0 sein' }),
  note: z
    .string()
    .trim()
    .max(80)
    .regex(/^[^\p{Cc}<>]*$/u)
    .optional(),
});
export type GoalDeposit = z.infer<typeof goalDepositSchema>;

export const goalSchema = z.strictObject({
  id: goalIdSchema,
  name: goalNameSchema,
  targetCents: positiveCentsSchema,
  source: goalSourceSchema,
  preset: goalPresetSchema,
  deadline: dateSchema.nullable(),
  monthlyCents: positiveCentsSchema.nullable(),
  hasImage: z.boolean(),
  archived: z.boolean(),
  order: z.number().int().min(0).max(1000),
  createdAt: z.number().int(),
  /** Set once when 100 % was first reached. */
  reachedAt: z.number().int().nullable(),
  /** Last 24 deposits of a manual goal, newest first. */
  deposits: z
    .array(
      z.strictObject({
        at: z.number().int(),
        amountCents: centsSchema,
        note: z.string().max(80).nullable(),
      }),
    )
    .max(24),
});
export type Goal = z.infer<typeof goalSchema>;

export const goalViewSchema = goalSchema.extend({
  /** null when the source is not reachable (then the UI shows the last value greyed). */
  currentCents: centsSchema.nullable(),
  /** 0..1, capped at 1. */
  progress: z.number().min(0).max(1),
  /** "2027-03": month the goal is reached at the current pace, null if unknown/never. */
  forecastMonth: monthSchema.nullable(),
  /** With deadline: still needed per month to make it. */
  neededPerMonthCents: centsSchema.nullable(),
  /**
   * Saving per month the forecast uses (2026-12-01), null when unknown: deposits of
   * the last 90 days (`deposits`) or the planned monthly amount (`plan`). Without
   * one the UI may estimate from the average monthly surplus of the overview.
   */
  paceCents: centsSchema.nullable().default(null),
  paceSource: z.enum(['deposits', 'plan']).nullable().default(null),
  sourceError: financeErrorSchema.nullable(),
});
export type GoalView = z.infer<typeof goalViewSchema>;

export const goalListSchema = z.strictObject({
  goals: z.array(goalViewSchema).max(FINANCE_MAX_GOALS),
});

/** GET /api/finance/goals/:id/image?v=<n>: optional cache buster, ignored by the core. */
export const goalImageQuerySchema = z.strictObject({
  v: z
    .string()
    .regex(/^\d{1,15}$/)
    .optional(),
});

/** Magic bytes of the allowed images (SVG is never allowed: script). */
export function detectGoalImageType(buf: Uint8Array): (typeof FINANCE_IMAGE_TYPES)[number] | null {
  const b = (i: number): number => buf[i] ?? -1;
  if (
    b(0) === 0x89 &&
    b(1) === 0x50 &&
    b(2) === 0x4e &&
    b(3) === 0x47 &&
    b(4) === 0x0d &&
    b(5) === 0x0a
  )
    return 'image/png';
  if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return 'image/jpeg';
  if (
    b(0) === 0x52 &&
    b(1) === 0x49 &&
    b(2) === 0x46 &&
    b(3) === 0x46 &&
    b(8) === 0x57 &&
    b(9) === 0x45 &&
    b(10) === 0x42 &&
    b(11) === 0x50
  )
    return 'image/webp';
  return null;
}

export const FINANCE_SYNC_ALERT_KEY = 'finance:sync';
export const financeStaleAlertKey = (accountId: string): string => `finance:stale:${accountId}`;
export const financeGoalAlertKey = (goalId: string): string => `finance:goal:${goalId}`;

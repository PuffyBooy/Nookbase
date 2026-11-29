import { z } from 'zod';

/**
 * M35 "Briefing auf der Startseite" (docs/M35-BRIEFING-PLAN.md). Rule-based summary of
 * what happened since the admin's last visit, the current state and what is waiting.
 * Shown on the overview only (never pushed). All texts are German and built by the
 * core from counts and names out of the database; audit details are never read.
 *
 * Routes (admin session; the wall device cookie is not accepted):
 * GET  /api/briefing              -> BriefingResponse (also moves the visit marker)
 * POST /api/briefing/read { at }  -> BriefingResponse ("Gelesen": collapses until something new)
 *
 * The wall gets a compact variant inside GET /api/wall/state (`briefing`): a fixed
 * window since 22:00 local time, counts only, no names.
 */

/** A new visit starts when the briefing was not fetched for this long. */
export const BRIEFING_VISIT_GAP_MS = 2 * 60 * 60_000;
/** Without a visit marker or "Gelesen": the last 24 hours. */
export const BRIEFING_DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
/** The window never reaches back further than this. */
export const BRIEFING_MAX_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** At most this many names per line ("nginx, db +2"). */
export const BRIEFING_MAX_NAMES = 3;

export const briefingToneSchema = z.enum(['ok', 'warn', 'crit', 'info', 'off']);
export type BriefingTone = z.infer<typeof briefingToneSchema>;

/** What happened (one line per area with something to report). */
export const briefingCategorySchema = z.enum([
  'alerts',
  'restarts',
  'selfheal',
  'updates',
  'backups',
  'tasks',
  'deploys',
  'games',
  'checks',
  'speedtest',
]);
export type BriefingCategory = z.infer<typeof briefingCategorySchema>;

/** What is waiting for the admin. */
export const briefingTodoKindSchema = z.enum([
  'alerts_unacked',
  'updates_pending',
  'reboot_needed',
  'whitelist_requests',
  'checks_down',
  /** Open suggestions (M24); only once a suggestions source is wired. */
  'suggestions_open',
]);
export type BriefingTodoKind = z.infer<typeof briefingTodoKindSchema>;

/** Data sources the briefing would use but that have no data on this hub. */
export const briefingSkippedSchema = z.enum(['devices', 'suggestions']);
export type BriefingSkipped = z.infer<typeof briefingSkippedSchema>;

/** In-app link (path only, never an external URL). */
const appPathSchema = z
  .string()
  .max(200)
  .regex(/^\/[A-Za-z0-9/_?=&.-]*$/);

export const briefingItemSchema = z.strictObject({
  category: briefingCategorySchema,
  tone: briefingToneSchema,
  /** "3 Neustarts: nginx, db, gitea". */
  text: z.string().max(300),
  count: z.number().int().nonnegative(),
  href: appPathSchema.nullable(),
});
export type BriefingItem = z.infer<typeof briefingItemSchema>;

export const briefingTodoSchema = z.strictObject({
  kind: briefingTodoKindSchema,
  tone: briefingToneSchema,
  text: z.string().max(300),
  count: z.number().int().nonnegative(),
  href: appPathSchema.nullable(),
});
export type BriefingTodo = z.infer<typeof briefingTodoSchema>;

export const briefingStatusSchema = z.strictObject({
  tone: briefingToneSchema,
  /** Same wording as the status sentence: "Alles läuft." / "2 Probleme · 3 von 4 Servern laufen". */
  sentence: z.string().max(200),
  serversTotal: z.number().int().nonnegative(),
  serversUp: z.number().int().nonnegative(),
  alertsCrit: z.number().int().nonnegative(),
  alertsWarn: z.number().int().nonnegative(),
});
export type BriefingStatus = z.infer<typeof briefingStatusSchema>;

export const briefingResponseSchema = z.strictObject({
  /** Start of the window. */
  since: z.iso.datetime(),
  /** Why the window starts there. */
  sinceKind: z.enum(['last_visit', 'last_read', 'default']),
  /** "Seit gestern 23:10" / "Seit 07:45". */
  sinceLabel: z.string().max(60),
  generatedAt: z.iso.datetime(),
  readAt: z.iso.datetime().nullable(),
  /** Something happened in the window: shown expanded. False after "Gelesen" until new events. */
  unread: z.boolean(),
  /** Rule-based German summary (2-3 short sentences). */
  summary: z.string().max(1000),
  /** Extension point for an optional AI summary; always null (no AI calls in M35). */
  aiSummary: z.string().max(1000).nullable(),
  status: briefingStatusSchema,
  items: z.array(briefingItemSchema).max(20),
  todos: z.array(briefingTodoSchema).max(10),
  skipped: z.array(briefingSkippedSchema),
});
export type BriefingResponse = z.infer<typeof briefingResponseSchema>;

/** `at` = generatedAt of the briefing on screen, so later events are not swallowed. */
export const briefingReadRequestSchema = z.strictObject({ at: z.iso.datetime() });
export type BriefingReadRequest = z.infer<typeof briefingReadRequestSchema>;

/** Compact wall variant: counts only, no names, no ids. */
export const wallBriefingSchema = z.strictObject({
  /** "Seit 22:00". */
  label: z.string().max(40),
  /** "2 Meldungen, 1 Neustart, Backups ok." or "Nichts Besonderes." */
  sentence: z.string().max(400),
  tone: briefingToneSchema,
});
export type WallBriefing = z.infer<typeof wallBriefingSchema>;

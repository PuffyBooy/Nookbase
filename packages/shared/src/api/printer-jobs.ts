import { z } from 'zod';
import { printerFileNameSchema, printerIdSchema, printerPrintJobSchema } from '../agent-printer.js';

/**
 * M30: print jobs from friends (share link right `print`, api/share.ts).
 *
 * A friend uploads a sliced file (.3mf or .gcode, same checks and size limit as the admin
 * upload) on their share page. It waits in the core (data dir, never on the printer) until
 * the admin approves it, because someone has to clear the plate: nothing prints without
 * approval. Approve needs step-up; it uploads the file to the printer and starts it.
 *
 * Quota per share link: at most `friendJobsPerWeek` jobs in 7 days (setting of the printer
 * that takes friends' jobs, 0 = off) and at most PRINT_JOB_PENDING_PER_LINK waiting at once.
 * The friend sees only their own jobs: no printer name, address, files or other people.
 *
 * Friend API (tailnet /s/api/*, gateway /api/share-gateway/*), token as for the other
 * share routes:
 * GET    print                -> SharePrintStatus
 * POST   print?name=<file>    body application/octet-stream -> SharePrintStatus (201)
 * DELETE print/:jobId         -> SharePrintStatus (only own pending jobs)
 *
 * Admin API (session):
 * GET    /api/printer/jobs              -> PrintJobListResponse
 * POST   /api/printer/jobs/:id/approve  PrintJobApproveRequest -> PrintJobView; step-up
 * POST   /api/printer/jobs/:id/reject   {} -> PrintJobView
 */

export const PRINT_JOB_PENDING_PER_LINK = 2;
/** Waiting jobs over all links (disk space in the data dir). */
export const PRINT_JOB_PENDING_MAX = 10;
export const PRINT_JOB_FRIEND_MAX_PER_WEEK = 20;
/** Finished, rejected and cancelled jobs are kept this long. */
export const PRINT_JOB_KEEP_DAYS = 30;

export const printJobIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16}$/);
export const printJobParamsSchema = z.strictObject({ id: printJobIdSchema });
export const sharePrintParamsSchema = z.strictObject({ jobId: printJobIdSchema });
export const sharePrintUploadQuerySchema = z.strictObject({ name: printerFileNameSchema });

export const printJobStateSchema = z.enum([
  /** Waiting for the admin. */
  'pending',
  /** Approved, being sent to the printer. */
  'sending',
  'printing',
  'finished',
  'failed',
  'rejected',
  /** Withdrawn by the friend while pending. */
  'withdrawn',
]);
export type PrintJobState = z.infer<typeof printJobStateSchema>;

/** Friend's view of one own job. */
export const sharePrintJobSchema = z.strictObject({
  id: printJobIdSchema,
  fileName: printerFileNameSchema,
  bytes: z.number().int().positive(),
  state: printJobStateSchema,
  createdAt: z.iso.datetime(),
  /** Only while this job prints. */
  progress: z.number().int().min(0).max(100).nullable(),
  remainingMin: z.number().int().nonnegative().nullable(),
});
export type SharePrintJob = z.infer<typeof sharePrintJobSchema>;

export const sharePrintStatusSchema = z.strictObject({
  /** A printer takes friends' jobs (module on, quota > 0). */
  available: z.boolean(),
  perWeek: z.number().int().min(0).max(PRINT_JOB_FRIEND_MAX_PER_WEEK),
  usedThisWeek: z.number().int().nonnegative(),
  jobs: z.array(sharePrintJobSchema).max(50),
});
export type SharePrintStatus = z.infer<typeof sharePrintStatusSchema>;

/** Admin view. */
export const printJobViewSchema = z.strictObject({
  id: printJobIdSchema,
  printerId: printerIdSchema,
  shareId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  person: z.string().max(40),
  fileName: printerFileNameSchema,
  bytes: z.number().int().positive(),
  state: printJobStateSchema,
  createdAt: z.iso.datetime(),
  decidedAt: z.iso.datetime().nullable(),
});
export type PrintJobView = z.infer<typeof printJobViewSchema>;

export const printJobListResponseSchema = z.strictObject({
  jobs: z.array(printJobViewSchema).max(200),
});
export type PrintJobListResponse = z.infer<typeof printJobListResponseSchema>;

/** Same print options as the admin's own print, without the file (it is the job's). */
export const printJobApproveRequestSchema = printerPrintJobSchema.omit({ file: true });
export type PrintJobApproveRequest = z.input<typeof printJobApproveRequestSchema>;

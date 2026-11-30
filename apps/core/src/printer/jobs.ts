import { createHash, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  PRINT_JOB_KEEP_DAYS,
  PRINT_JOB_PENDING_MAX,
  PRINT_JOB_PENDING_PER_LINK,
  PRINTER_UPLOAD_MAX_BYTES,
  printerFileNameSchema,
  printerIdSchema,
  printJobApproveRequestSchema,
  printJobIdSchema,
  printJobStateSchema,
  type PrintJobApproveRequest,
  type PrintJobListResponse,
  type PrintJobView,
  type SharePrintStatus,
} from '@hz/shared';
import { writeAudit } from '../db/audit.js';
import { readSetting, writeSetting } from '../db/settings.js';
import type { FeatureContext } from '../features.js';
import { ShareError } from '../share/service.js';
import { fail, TypeCheck, type PrinterService } from './service.js';
import type { StoredPrinter } from './store.js';

/**
 * M30 friends' print jobs (api/printer-jobs.ts). Jobs live in `settings` under
 * `printer.friendJobs`, their files in `<dataDir>/printer-jobs/<id>.bin` (0600) until
 * the admin decides. Nothing reaches the printer before the admin approves.
 */

const KEY = 'printer.friendJobs';
const DAY = 86_400_000;
/** Friend file names stay short so the printer name with its prefix fits the schema. */
const FRIEND_NAME_MAX = 100;
/** Owner of queued file request uploads (M40); never a friend link id. */
export const FILE_REQUEST_OWNER = 'filerequest';

const storedJobSchema = z.object({
  id: printJobIdSchema,
  printerId: printerIdSchema,
  shareId: z.string(),
  person: z.string(),
  fileName: printerFileNameSchema,
  /** Name on the printer: own prefix, so a friend never overwrites another file. */
  printerFile: printerFileNameSchema,
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  state: printJobStateSchema,
  createdAt: z.number(),
  decidedAt: z.number().nullable(),
});
type StoredJob = z.infer<typeof storedJobSchema>;

export interface FriendLink {
  id: string;
  person: string;
}

const TERMINAL = new Set(['finished', 'failed', 'rejected', 'withdrawn']);

export class PrintJobService {
  readonly dir: string;
  private readonly sending = new Set<string>();
  /** Uploads in progress per share link (count toward the quota until saved). */
  private readonly uploading = new Map<string, number>();

  constructor(
    private readonly ctx: FeatureContext,
    private readonly printers: PrinterService,
  ) {
    this.dir = join(ctx.config.dataDir, 'printer-jobs');
    printers.onPrintEnded = (printerId, outcome) => this.ended(printerId, outcome);
  }

  // ---- storage -------------------------------------------------------------------

  private list(): StoredJob[] {
    const raw = readSetting(this.ctx.db, KEY);
    if (!Array.isArray(raw)) return [];
    const out: StoredJob[] = [];
    for (const r of raw) {
      const j = storedJobSchema.safeParse(r);
      if (j.success) out.push(j.data);
    }
    return out;
  }

  private save(list: StoredJob[]): void {
    const keep = this.ctx.now() - PRINT_JOB_KEEP_DAYS * DAY;
    const next = list.filter((j) => !TERMINAL.has(j.state) || (j.decidedAt ?? j.createdAt) > keep);
    writeSetting(this.ctx.db, KEY, next.slice(0, 200), this.ctx.now());
  }

  private patch(id: string, change: Partial<StoredJob>): StoredJob | null {
    const list = this.list();
    const i = list.findIndex((j) => j.id === id);
    const cur = list[i];
    if (!cur) return null;
    const next = { ...cur, ...change };
    list[i] = next;
    this.save(list);
    return next;
  }

  private file(id: string): string {
    return join(this.dir, `${printJobIdSchema.parse(id)}.bin`);
  }

  private async dropFile(id: string): Promise<void> {
    await unlink(this.file(id)).catch(() => undefined);
  }

  /** The printer that takes friends' jobs: module on, quota > 0 (the first one). */
  private target(): StoredPrinter | null {
    if (!this.ctx.modules.enabled('printer')) return null;
    return this.printers.store.list().find((p) => p.friendJobsPerWeek > 0) ?? null;
  }

  private usedThisWeek(shareId: string, list: StoredJob[]): number {
    const since = this.ctx.now() - 7 * DAY;
    return list.filter(
      (j) =>
        j.shareId === shareId &&
        j.createdAt > since &&
        // Rejected jobs count too (no flooding the admin); withdrawn ones do not.
        j.state !== 'withdrawn',
    ).length;
  }

  // ---- friend --------------------------------------------------------------------

  /** Only the friend's own jobs; no printer name, address or other people. */
  friendStatus(link: FriendLink): SharePrintStatus {
    const target = this.target();
    const list = this.list();
    const mine = list.filter((j) => j.shareId === link.id).slice(0, 50);
    return {
      available: target !== null,
      perWeek: target?.friendJobsPerWeek ?? 0,
      usedThisWeek: this.usedThisWeek(link.id, list),
      jobs: mine.map((j) => {
        // The printer may be gone since (deleted): then no live data, no error.
        const p = j.state === 'printing' ? this.printers.store.get(j.printerId) : null;
        const live = p ? this.printers.view(p).live : null;
        const running =
          live &&
          (live.state === 'printing' || live.state === 'paused' || live.state === 'prepare');
        return {
          id: j.id,
          fileName: j.fileName,
          bytes: j.bytes,
          state: j.state,
          createdAt: new Date(j.createdAt).toISOString(),
          progress: running ? live.progress : null,
          remainingMin: running ? live.remainingMin : null,
        };
      }),
    };
  }

  /**
   * Stores the file of a new job (streamed, size and type checked like the admin
   * upload) and tells the admin. Quota: friendJobsPerWeek per link in 7 days,
   * PRINT_JOB_PENDING_PER_LINK waiting per link, PRINT_JOB_PENDING_MAX overall.
   */
  async submit(
    link: FriendLink,
    name: string,
    declared: number,
    body: AsyncIterable<Buffer>,
  ): Promise<StoredJob> {
    const target = this.target();
    if (!target) throw new ShareError(503, 'unavailable');
    if (name.length > FRIEND_NAME_MAX) throw new ShareError(400, 'invalid_input');
    if (!Number.isInteger(declared) || declared < 1 || declared > PRINTER_UPLOAD_MAX_BYTES) {
      throw new ShareError(400, 'invalid_input');
    }
    // Checks and reservation run synchronously (no await in between), so
    // parallel uploads of one link cannot all pass the quota and then save.
    const list = this.list();
    const mineUploading = this.uploading.get(link.id) ?? 0;
    if (this.usedThisWeek(link.id, list) + mineUploading >= target.friendJobsPerWeek) {
      throw new ShareError(429, 'rate_limited');
    }
    const waiting = list.filter((j) => j.state === 'pending' || j.state === 'sending');
    if (
      waiting.filter((j) => j.shareId === link.id).length + mineUploading >=
        PRINT_JOB_PENDING_PER_LINK ||
      waiting.length + this.uploadingTotal() >= PRINT_JOB_PENDING_MAX
    ) {
      throw new ShareError(409, 'busy');
    }
    this.uploading.set(link.id, mineUploading + 1);
    try {
      return await this.store(target, link, name, declared, body);
    } finally {
      const n = (this.uploading.get(link.id) ?? 1) - 1;
      if (n > 0) this.uploading.set(link.id, n);
      else this.uploading.delete(link.id);
    }
  }

  /**
   * M40: a released file of a file request link with "Druckwarteschlange" on becomes a
   * waiting job in the same queue as friend jobs: the admin approves it like any other,
   * it never starts by itself. Only .3mf and .gcode (an STL has to be sliced first). The
   * file is opened once (no symlink) and read through that handle; the weekly friend
   * quota does not apply (the admin's own link), the waiting caps do.
   */
  async queueFile(file: { path: string; name: string; label: string }): Promise<StoredJob> {
    const target = this.target();
    if (!target) throw new ShareError(503, 'unavailable');
    // Same name rules as the printer (also with the job prefix), else the job could not
    // be stored or sent.
    if (
      !/\.(3mf|gcode)$/i.test(file.name) ||
      file.name.length > FRIEND_NAME_MAX ||
      !printerFileNameSchema.safeParse(file.name).success ||
      !printerFileNameSchema.safeParse(`F000000_${file.name}`).success
    ) {
      throw new ShareError(400, 'invalid_input');
    }
    const link: FriendLink = { id: FILE_REQUEST_OWNER, person: `Sammel-Link ${file.label}` };
    const list = this.list();
    const waiting = list.filter((j) => j.state === 'pending' || j.state === 'sending');
    if (waiting.length + this.uploadingTotal() >= PRINT_JOB_PENDING_MAX) {
      throw new ShareError(409, 'busy');
    }
    const fh = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size < 1 || st.size > PRINTER_UPLOAD_MAX_BYTES) {
        throw new ShareError(400, 'invalid_input');
      }
      this.uploading.set(link.id, (this.uploading.get(link.id) ?? 0) + 1);
      try {
        return await this.store(
          target,
          link,
          file.name,
          st.size,
          fh.createReadStream({ autoClose: false }),
        );
      } finally {
        const n = (this.uploading.get(link.id) ?? 1) - 1;
        if (n > 0) this.uploading.set(link.id, n);
        else this.uploading.delete(link.id);
      }
    } finally {
      await fh.close();
    }
  }

  private uploadingTotal(): number {
    let n = 0;
    for (const v of this.uploading.values()) n += v;
    return n;
  }

  private async store(
    target: StoredPrinter,
    link: FriendLink,
    name: string,
    declared: number,
    body: AsyncIterable<Buffer>,
  ): Promise<StoredJob> {
    const id = randomBytes(12).toString('base64url');
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const part = join(this.dir, `${id}.part`);
    const out = createWriteStream(part, { mode: 0o600, flags: 'wx' });
    const hash = createHash('sha256');
    let total = 0;
    const type = new TypeCheck(name);
    try {
      for await (const chunk of body) {
        total += chunk.length;
        if (total > declared) throw new ShareError(400, 'invalid_input');
        if (!type.push(chunk)) throw new ShareError(400, 'invalid_input');
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
      }
      if (total !== declared || !type.done()) throw new ShareError(400, 'invalid_input');
      await new Promise<void>((resolve, reject) => {
        out.once('error', reject);
        out.end(() => resolve());
      });
      await rename(part, this.file(id));
    } catch (err) {
      out.destroy();
      await unlink(part).catch(() => undefined);
      throw err;
    }

    const job: StoredJob = {
      id,
      printerId: target.id,
      shareId: link.id,
      person: link.person,
      fileName: name,
      printerFile: `F${id.slice(0, 6)}_${name}`,
      bytes: declared,
      sha256: hash.digest('hex'),
      state: 'pending',
      createdAt: this.ctx.now(),
      decidedAt: null,
    };
    this.save([job, ...this.list()]);
    this.ctx.alerts.log(
      `printer:job:${id}`,
      'info',
      `Druckauftrag von ${link.person}`,
      `${name} wartet auf Freigabe (Platte leer?).`,
      target.serverId,
      'system',
    );
    return job;
  }

  /** The friend takes back an own job while it waits. */
  async withdraw(link: FriendLink, jobId: string): Promise<void> {
    const j = this.list().find((x) => x.id === jobId && x.shareId === link.id);
    if (!j) throw new ShareError(404, 'not_found');
    if (j.state !== 'pending' || this.sending.has(j.id)) throw new ShareError(409, 'busy');
    this.patch(j.id, { state: 'withdrawn', decidedAt: this.ctx.now() });
    await this.dropFile(j.id);
  }

  /**
   * M39 Teil 2: the friend's print access was taken away (invitation revoked): their
   * waiting jobs are withdrawn and the files dropped. Jobs being sent stay. Returns the
   * number withdrawn.
   */
  async withdrawPending(link: FriendLink): Promise<number> {
    const now = this.ctx.now();
    const open = this.list().filter(
      (x) => x.shareId === link.id && x.state === 'pending' && !this.sending.has(x.id),
    );
    for (const j of open) {
      this.patch(j.id, { state: 'withdrawn', decidedAt: now });
      await this.dropFile(j.id);
    }
    return open.length;
  }

  // ---- admin ---------------------------------------------------------------------

  adminList(): PrintJobListResponse {
    return { jobs: this.list().map((j) => this.view(j)) };
  }

  private view(j: StoredJob): PrintJobView {
    return {
      id: j.id,
      printerId: j.printerId,
      shareId: j.shareId,
      person: j.person,
      fileName: j.fileName,
      bytes: j.bytes,
      state: j.state,
      createdAt: new Date(j.createdAt).toISOString(),
      decidedAt: j.decidedAt === null ? null : new Date(j.decidedAt).toISOString(),
    };
  }

  private pending(id: string): StoredJob {
    const j = this.list().find((x) => x.id === id);
    if (!j) throw fail(404, 'not_found');
    if (j.state !== 'pending' || this.sending.has(id)) throw fail(409, 'conflict');
    return j;
  }

  /** Step-up (route). Sends the stored file to the printer and starts it. */
  async approve(id: string, body: PrintJobApproveRequest): Promise<PrintJobView> {
    const opts = printJobApproveRequestSchema.parse(body);
    const j = this.pending(id);
    // Busy or no control: refuse before anything is sent to the printer.
    this.printers.assertCanPrint(j.printerId);
    // One start per printer at a time: a second approval waits for none, it fails.
    const release = this.printers.lockPrint(j.printerId);
    this.sending.add(id);
    try {
      this.patch(id, { state: 'sending' });
      await this.printers.upload(
        j.printerId,
        j.printerFile,
        j.bytes,
        createReadStream(this.file(id)),
      );
      await this.printers.print(j.printerId, { ...opts, file: j.printerFile }, true);
    } catch (err) {
      // Nothing printed: the job waits again (the admin may retry or reject).
      this.patch(id, { state: 'pending' });
      throw err;
    } finally {
      this.sending.delete(id);
      release();
    }
    const done = this.patch(id, { state: 'printing', decidedAt: this.ctx.now() }) ?? j;
    await this.dropFile(id);
    this.audit('printer.job_approved', j.printerId, {
      job: id,
      person: j.person,
      file: j.fileName,
    });
    return this.view(done);
  }

  async reject(id: string): Promise<PrintJobView> {
    const j = this.pending(id);
    const done = this.patch(id, { state: 'rejected', decidedAt: this.ctx.now() }) ?? j;
    await this.dropFile(id);
    this.audit('printer.job_rejected', j.printerId, {
      job: id,
      person: j.person,
      file: j.fileName,
    });
    return this.view(done);
  }

  private ended(printerId: string, outcome: 'finished' | 'failed' | 'cancelled'): void {
    const list = this.list();
    const j = list.find((x) => x.printerId === printerId && x.state === 'printing');
    if (!j) return;
    this.patch(j.id, { state: outcome === 'finished' ? 'finished' : 'failed' });
  }

  private audit(action: string, target: string, details: Record<string, unknown>): void {
    writeAudit(this.ctx.db, this.ctx.now(), { actor: 'admin', action, target, details });
  }
}

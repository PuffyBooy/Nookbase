import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  extsOf,
  FILE_REQUEST_INFO_PER_IP_MIN,
  FILE_REQUEST_MAX_LINKS,
  FILE_REQUEST_MAX_RECORDS,
  FILE_REQUEST_PARALLEL,
  FILE_REQUEST_PARALLEL_PER_IP,
  FILE_REQUEST_PARALLEL_PER_LINK,
  FILE_REQUEST_QUARANTINE_DAYS,
  FILE_REQUEST_QUARANTINE_MAX_BYTES,
  FILE_REQUEST_QUARANTINE_MAX_FILES,
  FILE_REQUEST_UPLOADS_PER_IP_HOUR,
  FILE_REQUEST_UPLOADS_PER_LINK_HOUR,
  fileRequestFolderSchema,
  fileRequestNameHeaderSchema,
  fileRequestSizeHeaderSchema,
  fileRequestTokenSchema,
  fileRequestUploadDeadlineMs,
  fileScanSchema,
  fileTypeIdSchema,
  fileTypeOfExt,
  fileUploadStateSchema,
  PRINTABLE_TYPES,
  sanitizeUploadName,
  type FileRequestCreate,
  type FileRequestExpiry,
  type FileRequestGuestErrorCode,
  type FileRequestGuestInfo,
  type FileRequestLink,
  type FileRequestState,
  type FileTypeId,
  type FileUpload,
} from '@hz/shared';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import { randomToken, sha256Hex } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import { WindowLimiter } from '../share/limits.js';
import type { ScanResult, Scanner } from './clamav.js';
import type { FileStore } from './files.js';
import { HEAD_BYTES, magicOk } from './magic.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;
const EXPIRY_MS: Record<FileRequestExpiry, number> = {
  '1h': HOUR,
  '1d': DAY,
  '7d': 7 * DAY,
  '30d': 30 * DAY,
};
/** No byte from the guest for this long (while we are ready to read): aborted. */
export const UPLOAD_IDLE_MS = 60_000;
/** Free space is checked again after every this many bytes of an upload. */
export const SPACE_CHECK_BYTES = 64 * MIB;
/** How often unreleased files past their quarantine time are removed. */
const SWEEP_MS = HOUR;
/** Unknown tokens per IP and hour before 429 (guessing is slowed down further). */
export const BAD_TOKEN_PER_IP_HOUR = 30;

const LINKS_KEY = 'filerequest.links';
const UPLOADS_KEY = 'filerequest.uploads';

/** Domain-separated hash: a file-request token never matches a share or gateway token. */
export const fileRequestTokenHash = (t: string): string => sha256Hex(`filerequest:${t}`);

const storedLinkSchema = z.object({
  id: z.string(),
  tokenHash: z.string(),
  label: z.string(),
  folder: fileRequestFolderSchema,
  types: z.array(fileTypeIdSchema),
  maxMb: z.number().int(),
  maxUploads: z.number().int(),
  printQueue: z.boolean(),
  createdAt: z.number(),
  expiresAt: z.number(),
  revokedAt: z.number().nullable(),
  uploads: z.number().int(),
  lastUploadAt: z.number().nullable(),
});
type StoredLink = z.infer<typeof storedLinkSchema>;

const storedUploadSchema = z.object({
  id: z.string(),
  linkId: z.string(),
  linkLabel: z.string(),
  folder: fileRequestFolderSchema,
  printQueue: z.boolean(),
  name: z.string(),
  size: z.number().int(),
  sha256: z.string(),
  type: fileTypeIdSchema,
  uploadedAt: z.number(),
  scan: fileScanSchema,
  scanDetail: z.string().nullable(),
  state: fileUploadStateSchema,
  releasedAt: z.number().nullable(),
  path: z.string().nullable(),
  queued: z.boolean(),
});
type StoredUpload = z.infer<typeof storedUploadSchema>;

/** Expected failure of the guest API; only these codes reach the guest. */
export class FileRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: FileRequestGuestErrorCode,
    readonly retryAfter?: number,
  ) {
    super(code);
    this.name = 'FileRequestError';
  }
}

/** M30 hook: a released printable file goes to the 3D-print queue. */
export type PrintHook = (file: {
  path: string;
  name: string;
  type: FileTypeId;
  label: string;
}) => Promise<void>;

export interface FileRequestDeps {
  db: Db;
  now: Clock;
  files: FileStore;
  scanner: Scanner | null;
  alerts: AlertService;
  log: FastifyBaseLogger;
}

export interface UploadInput {
  token: string | undefined;
  ip: string;
  via: 'tailnet' | 'gateway';
  name: string | undefined;
  size: string | undefined;
  contentLength: string | undefined;
  contentType: string | undefined;
  body: Readable;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** Rate-limit key: IPv4, or the /64 prefix of an IPv6 address. */
export function ipKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const h = head === '' ? [] : head.split(':');
  const t = tail === '' ? [] : tail.split(':');
  const groups = ip.includes('::')
    ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t]
    : h;
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

const decimal = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 });
/** "7,8 MB", "512 KB" (binary units, like the rest of the hub). */
export function sizeText(bytes: number): string {
  if (bytes >= 1024 * MIB)
    return `${decimal.format(Math.round((bytes / (1024 * MIB)) * 10) / 10)} GB`;
  if (bytes >= MIB) return `${decimal.format(Math.round((bytes / MIB) * 10) / 10)} MB`;
  return `${decimal.format(Math.max(1, Math.round(bytes / 1024)))} KB`;
}

class TooLarge extends Error {}
class Idle extends Error {}
class NoSpace extends Error {}

/**
 * Datei-Sammel-Links (M40): admin side (create, list, revoke, release, delete) and the
 * guest upload. Links and upload records live in `settings` (no migration); files in
 * the FileStore. Everything a guest does is rate limited per IP and per link.
 */
export class FileRequestService {
  private readonly perLink = new Map<string, number>();
  private readonly perIp = new Map<string, number>();
  /** Announced bytes of uploads in progress (count against the quarantine cap). */
  private reserved = 0;
  /** Uploads a release, delete or expiry is working on (one at a time per file). */
  private readonly busy = new Set<string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private running = 0;
  private readonly queue: string[] = [];
  private pumping: Promise<void> | null = null;
  private printHook: PrintHook | null = null;
  private readonly limits;

  constructor(private readonly deps: FileRequestDeps) {
    const now = deps.now;
    this.limits = {
      info: new WindowLimiter(FILE_REQUEST_INFO_PER_IP_MIN, MIN, now),
      uploadIp: new WindowLimiter(FILE_REQUEST_UPLOADS_PER_IP_HOUR, HOUR, now),
      uploadLink: new WindowLimiter(FILE_REQUEST_UPLOADS_PER_LINK_HOUR, HOUR, now),
      badToken: new WindowLimiter(BAD_TOKEN_PER_IP_HOUR, HOUR, now),
    };
  }

  get root(): string {
    return this.deps.files.root;
  }

  /** The file store (tests replace its disk probe). */
  get store(): FileStore {
    return this.deps.files;
  }

  get scannerKind(): 'clamav' | 'none' {
    return this.deps.scanner ? 'clamav' : 'none';
  }

  /** M30 registers its print queue here. */
  setPrintHook(hook: PrintHook | null): void {
    this.printHook = hook;
  }

  hasPrintHook(): boolean {
    return this.printHook !== null;
  }

  // ---- storage ----------------------------------------------------------------------

  private links(): StoredLink[] {
    const p = z.array(storedLinkSchema).safeParse(readSetting(this.deps.db, LINKS_KEY) ?? []);
    return p.success ? p.data : [];
  }

  private writeLinks(links: StoredLink[]): void {
    writeSetting(this.deps.db, LINKS_KEY, links, this.deps.now());
  }

  private records(): StoredUpload[] {
    const p = z.array(storedUploadSchema).safeParse(readSetting(this.deps.db, UPLOADS_KEY) ?? []);
    return p.success ? p.data : [];
  }

  private writeRecords(rows: StoredUpload[]): void {
    // Bounded: the oldest finished records go first, quarantined ones always stay.
    let list = rows;
    while (list.length > FILE_REQUEST_MAX_RECORDS) {
      let idx = -1;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]?.state !== 'quarantine') {
          idx = i;
          break;
        }
      }
      if (idx === -1) break;
      list = list.filter((_, i) => i !== idx);
    }
    writeSetting(this.deps.db, UPLOADS_KEY, list, this.deps.now());
  }

  private updateRecord(id: string, patch: Partial<StoredUpload>): StoredUpload | null {
    const rows = this.records();
    const i = rows.findIndex((r) => r.id === id);
    const row = rows[i];
    if (!row) return null;
    const next = { ...row, ...patch };
    rows[i] = next;
    this.writeRecords(rows);
    return next;
  }

  private stateOf(l: StoredLink, now = this.deps.now()): FileRequestState {
    if (l.revokedAt !== null) return 'revoked';
    if (now >= l.expiresAt) return 'expired';
    if (l.uploads >= l.maxUploads) return 'full';
    return 'active';
  }

  private linkView(l: StoredLink): FileRequestLink {
    return {
      id: l.id,
      label: l.label,
      folder: l.folder,
      types: l.types,
      maxMb: l.maxMb,
      maxUploads: l.maxUploads,
      uploads: l.uploads,
      printQueue: l.printQueue,
      state: this.stateOf(l),
      createdAt: iso(l.createdAt),
      expiresAt: iso(l.expiresAt),
      revokedAt: l.revokedAt === null ? null : iso(l.revokedAt),
      lastUploadAt: l.lastUploadAt === null ? null : iso(l.lastUploadAt),
    };
  }

  private uploadView(u: StoredUpload): FileUpload {
    return {
      id: u.id,
      linkId: u.linkId,
      linkLabel: u.linkLabel,
      name: u.name,
      size: u.size,
      sha256: u.sha256,
      type: u.type,
      uploadedAt: iso(u.uploadedAt),
      scan: u.scan,
      scanDetail: u.scanDetail,
      state: u.state,
      releasedAt: u.releasedAt === null ? null : iso(u.releasedAt),
      path: u.path,
      queued: u.queued,
    };
  }

  private audit(
    actor: string,
    action: string,
    target: string | null,
    details?: Record<string, unknown>,
  ): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor,
      action,
      target,
      ...(details ? { details } : {}),
    });
  }

  // ---- admin ------------------------------------------------------------------------

  list(): { links: FileRequestLink[]; uploads: FileUpload[] } {
    const links = this.links().sort((a, b) => b.createdAt - a.createdAt);
    const uploads = this.records().sort((a, b) => b.uploadedAt - a.uploadedAt);
    return {
      links: links.map((l) => this.linkView(l)),
      uploads: uploads.map((u) => this.uploadView(u)),
    };
  }

  linkById(id: string): FileRequestLink | null {
    const l = this.links().find((x) => x.id === id);
    return l ? this.linkView(l) : null;
  }

  uploadById(id: string): FileUpload | null {
    const u = this.records().find((x) => x.id === id);
    return u ? this.uploadView(u) : null;
  }

  /** New link; the token is returned once and only its hash is stored. */
  create(body: FileRequestCreate): { link: FileRequestLink; token: string } {
    const now = this.deps.now();
    const token = randomToken(32);
    const link: StoredLink = {
      id: randomToken(16),
      tokenHash: fileRequestTokenHash(token),
      label: body.label,
      folder: body.folder,
      types: body.types,
      maxMb: body.maxMb,
      maxUploads: body.maxUploads,
      printQueue: body.printQueue,
      createdAt: now,
      expiresAt: now + EXPIRY_MS[body.expires],
      revokedAt: null,
      uploads: 0,
      lastUploadAt: null,
    };
    let links = [link, ...this.links()];
    // Bounded list: drop the oldest links that no longer accept uploads.
    while (links.length > FILE_REQUEST_MAX_LINKS) {
      const old = [...links].reverse().find((l) => this.stateOf(l, now) !== 'active');
      if (!old) throw new HttpError(409, 'conflict', undefined, 'Zu viele aktive Sammel-Links');
      links = links.filter((l) => l !== old);
    }
    this.writeLinks(links);
    this.audit('admin', 'file_request.created', link.id, {
      label: link.label,
      folder: link.folder,
      types: link.types,
      maxMb: link.maxMb,
      maxUploads: link.maxUploads,
      expires: body.expires,
      printQueue: link.printQueue,
    });
    return { link: this.linkView(link), token };
  }

  /** Revoking works at once (also while an upload runs: it is not counted any more). */
  revoke(id: string): FileRequestLink | null {
    const links = this.links();
    const l = links.find((x) => x.id === id);
    if (!l) return null;
    if (l.revokedAt === null) {
      l.revokedAt = this.deps.now();
      this.writeLinks(links);
      this.audit('admin', 'file_request.revoked', l.id, { label: l.label });
    }
    return this.linkView(l);
  }

  /** Runs `fn` for one upload at a time; a second caller gets 409. */
  private async exclusive<T>(id: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(id))
      throw new HttpError(409, 'conflict', undefined, 'Wird gerade bearbeitet');
    this.busy.add(id);
    try {
      return await fn();
    } finally {
      this.busy.delete(id);
    }
  }

  /**
   * Manual release (step-up in the route): unscanned or failed scans, and clean files
   * that could not be placed yet (no space on the target).
   */
  async release(id: string): Promise<FileUpload | null> {
    if (!this.records().some((x) => x.id === id)) return null;
    return this.exclusive(id, async () => {
      // Read again inside the lock: the state may have changed meanwhile.
      const u = this.records().find((x) => x.id === id);
      if (!u) throw new HttpError(404, 'not_found');
      if (u.state !== 'quarantine')
        throw new HttpError(409, 'conflict', undefined, 'Nicht mehr in Quarantäne');
      if (u.scan === 'infected') {
        throw new HttpError(409, 'conflict', undefined, 'Virenfund: Freigabe gesperrt');
      }
      if (u.scan === 'pending')
        throw new HttpError(409, 'conflict', undefined, 'Virenscan läuft noch');
      if (!(await this.deps.files.hasSpace(u.size, 'target'))) {
        throw new HttpError(409, 'conflict', undefined, 'Zu wenig Speicherplatz am Ziel');
      }
      return this.uploadView(await this.moveOut(u, 'admin'));
    });
  }

  /** Deletes a file in quarantine (released files are managed on the target). */
  async remove(id: string): Promise<FileUpload | null> {
    if (!this.records().some((x) => x.id === id)) return null;
    return this.exclusive(id, async () => {
      const u = this.records().find((x) => x.id === id);
      if (!u) throw new HttpError(404, 'not_found');
      if (u.state !== 'quarantine')
        throw new HttpError(409, 'conflict', undefined, 'Nicht in Quarantäne');
      await this.deps.files.removeQuarantined(u.linkId, u.id);
      const next = this.updateRecord(u.id, { state: 'deleted' }) ?? u;
      this.audit('admin', 'file_request.file_deleted', u.id, { name: u.name, linkId: u.linkId });
      return this.uploadView(next);
    });
  }

  /**
   * Removes unreleased files older than the quarantine time (14 days), with an audit
   * entry each. Returns the count.
   */
  async sweep(): Promise<number> {
    const cutoff = this.deps.now() - FILE_REQUEST_QUARANTINE_DAYS * DAY;
    const old = this.records().filter((r) => r.state === 'quarantine' && r.uploadedAt <= cutoff);
    let n = 0;
    for (const r of old) {
      if (this.busy.has(r.id) || r.scan === 'pending') continue;
      this.busy.add(r.id);
      try {
        const u = this.records().find((x) => x.id === r.id);
        if (u?.state !== 'quarantine') continue;
        await this.deps.files.removeQuarantined(u.linkId, u.id);
        this.updateRecord(u.id, { state: 'deleted' });
        this.audit('system', 'file_request.quarantine_expired', u.id, {
          name: u.name,
          linkId: u.linkId,
          days: FILE_REQUEST_QUARANTINE_DAYS,
        });
        n += 1;
      } catch (err) {
        this.deps.log.warn({ err: { name: (err as Error).name } }, 'quarantine sweep failed');
      } finally {
        this.busy.delete(r.id);
      }
    }
    return n;
  }

  /** Scans again (after a failed scan, or once a scanner is configured). */
  rescan(id: string): FileUpload | null {
    const u = this.records().find((x) => x.id === id);
    if (!u) return null;
    if (u.state !== 'quarantine')
      throw new HttpError(409, 'conflict', undefined, 'Nicht in Quarantäne');
    if (!this.deps.scanner)
      throw new HttpError(409, 'conflict', undefined, 'Kein Virenscanner eingerichtet');
    if (u.scan === 'pending' || u.scan === 'infected' || this.busy.has(u.id)) {
      throw new HttpError(409, 'conflict', undefined, 'Nicht möglich');
    }
    const next = this.updateRecord(u.id, { scan: 'pending', scanDetail: null }) ?? u;
    this.enqueue(u.id);
    return this.uploadView(next);
  }

  // ---- guest ------------------------------------------------------------------------

  /** Token -> link, or 404/410. Unknown tokens per IP are limited (guessing). */
  private guestLink(token: string | undefined, ip: string): StoredLink {
    const ok = token !== undefined && fileRequestTokenSchema.safeParse(token).success;
    const hash = ok ? fileRequestTokenHash(token) : null;
    const l = hash === null ? undefined : this.links().find((x) => x.tokenHash === hash);
    if (!l) {
      const wait = this.limits.badToken.hit(ipKey(ip));
      if (wait !== null) throw new FileRequestError(429, 'rate_limited', wait);
      throw new FileRequestError(404, 'not_found');
    }
    const state = this.stateOf(l);
    if (state !== 'active') throw new FileRequestError(410, state);
    return l;
  }

  private remaining(l: StoredLink): number {
    return Math.max(0, l.maxUploads - l.uploads - (this.perLink.get(l.id) ?? 0));
  }

  info(token: string | undefined, ip: string): FileRequestGuestInfo {
    const wait = this.limits.info.hit(ipKey(ip));
    if (wait !== null) throw new FileRequestError(429, 'rate_limited', wait);
    const l = this.guestLink(token, ip);
    return {
      label: l.label,
      exts: extsOf(l.types),
      maxBytes: l.maxMb * MIB,
      expiresAt: iso(l.expiresAt),
      remaining: this.remaining(l),
    };
  }

  /**
   * One upload, streamed to a part file in quarantine (never buffered): size counted
   * while streaming (more than announced or allowed: abort), SHA-256 and the head for
   * the content check computed on the way. Then the part file is checked, renamed, the
   * record written, the admin pushed, and the scan queued.
   */
  async upload(input: UploadInput): Promise<{ remaining: number }> {
    const ipWait = this.limits.uploadIp.hit(ipKey(input.ip));
    if (ipWait !== null) throw new FileRequestError(429, 'rate_limited', ipWait);
    const link = this.guestLink(input.token, input.ip);
    const actor = `filerequest:${link.id}`;

    const type = (input.contentType ?? '').split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/octet-stream') throw new FileRequestError(400, 'invalid_input');
    if (input.size === undefined) throw new FileRequestError(411, 'invalid_input');
    const size = fileRequestSizeHeaderSchema.safeParse(input.size);
    if (!size.success) {
      throw /^[1-9]\d{0,15}$/.test(input.size)
        ? new FileRequestError(413, 'too_large')
        : new FileRequestError(400, 'invalid_input');
    }
    if (size.data > link.maxMb * MIB) throw new FileRequestError(413, 'too_large');
    if (input.contentLength !== undefined && input.contentLength !== input.size) {
      throw new FileRequestError(400, 'invalid_input');
    }
    const header = fileRequestNameHeaderSchema.safeParse(input.name);
    if (!header.success) throw new FileRequestError(400, 'invalid_input');
    let decoded: string;
    try {
      decoded = decodeURIComponent(header.data);
    } catch {
      throw new FileRequestError(400, 'invalid_input');
    }
    const name = sanitizeUploadName(decoded);
    const ext = name === null ? null : name.slice(name.lastIndexOf('.') + 1);
    const fileType = ext === null ? null : fileTypeOfExt(ext, link.types);
    if (name === null || fileType === null) {
      this.audit(actor, 'file_request.rejected', link.id, { reason: 'type', ip: input.ip });
      throw new FileRequestError(415, 'type_not_allowed');
    }

    const linkWait = this.limits.uploadLink.hit(link.id);
    if (linkWait !== null) throw new FileRequestError(429, 'rate_limited', linkWait);
    const ip = ipKey(input.ip);
    const inLink = this.perLink.get(link.id) ?? 0;
    const inIp = this.perIp.get(ip) ?? 0;
    if (
      this.running >= FILE_REQUEST_PARALLEL ||
      inLink >= FILE_REQUEST_PARALLEL_PER_LINK ||
      inIp >= FILE_REQUEST_PARALLEL_PER_IP
    ) {
      throw new FileRequestError(503, 'busy', 30);
    }
    if (this.remaining(link) <= 0) throw new FileRequestError(410, 'full');
    // Quarantine bounds over all links (files waiting plus uploads in progress).
    const waiting = this.records().filter((r) => r.state === 'quarantine');
    const waitingBytes = waiting.reduce((sum, r) => sum + r.size, 0);
    if (
      waiting.length + this.running >= FILE_REQUEST_QUARANTINE_MAX_FILES ||
      waitingBytes + this.reserved + size.data > FILE_REQUEST_QUARANTINE_MAX_BYTES
    ) {
      this.audit(actor, 'file_request.rejected', link.id, { reason: 'quarantine_full' });
      throw new FileRequestError(503, 'unavailable', 3600);
    }

    // Reserve synchronously (before the first await), then check the disks.
    this.running += 1;
    this.reserved += size.data;
    this.perLink.set(link.id, inLink + 1);
    this.perIp.set(ip, inIp + 1);
    try {
      if (!(await this.deps.files.hasSpace(size.data, 'both'))) {
        this.audit(actor, 'file_request.rejected', link.id, { reason: 'disk_space' });
        throw new FileRequestError(503, 'unavailable', 3600);
      }
      return await this.receive(link, input, name, fileType, size.data);
    } finally {
      this.running -= 1;
      this.reserved -= size.data;
      const left = (this.perLink.get(link.id) ?? 1) - 1;
      if (left <= 0) this.perLink.delete(link.id);
      else this.perLink.set(link.id, left);
      const ipLeft = (this.perIp.get(ip) ?? 1) - 1;
      if (ipLeft <= 0) this.perIp.delete(ip);
      else this.perIp.set(ip, ipLeft);
    }
  }

  private async receive(
    link: StoredLink,
    input: UploadInput,
    name: string,
    fileType: FileTypeId,
    size: number,
  ): Promise<{ remaining: number }> {
    const actor = `filerequest:${link.id}`;
    const uploadId = randomToken(16);
    const { fh, path } = await this.deps.files.createPart(link.id, uploadId);
    const hash = createHash('sha256');
    const head: Buffer[] = [];
    let headLen = 0;
    let seen = 0;
    let nextSpaceCheck = SPACE_CHECK_BYTES;
    const files = this.deps.files;
    const guard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        seen += chunk.length;
        if (seen > size) {
          cb(new TooLarge());
          return;
        }
        hash.update(chunk);
        if (headLen < HEAD_BYTES) {
          const part = chunk.subarray(0, HEAD_BYTES - headLen);
          head.push(Buffer.from(part));
          headLen += part.length;
        }
        if (seen < nextSpaceCheck) {
          cb(null, chunk);
          return;
        }
        // The disk may fill up from elsewhere while a large file comes in.
        nextSpaceCheck = seen + SPACE_CHECK_BYTES;
        files.hasSpace(size - seen, 'quarantine').then(
          (room) => (room ? cb(null, chunk) : cb(new NoSpace())),
          () => cb(new NoSpace()),
        );
      },
    });
    // Idle counts only the guest: while we are not reading (backpressure from the disk)
    // the clock is re-armed. The whole upload has a size-based deadline (>= 1 Mbit/s).
    const body = input.body;
    let idle: NodeJS.Timeout | undefined;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (body.isPaused()) armIdle();
        else guard.destroy(new Idle());
      }, UPLOAD_IDLE_MS);
    };
    const deadline = setTimeout(() => guard.destroy(new Idle()), fileRequestUploadDeadlineMs(size));
    let ok = false;
    try {
      const done = pipeline(body, guard, fh.createWriteStream());
      body.on('data', armIdle);
      armIdle();
      await done;
      ok = seen === size;
    } catch (err) {
      if (err instanceof TooLarge) {
        this.audit(actor, 'file_request.rejected', link.id, { reason: 'size', ip: input.ip });
        throw new FileRequestError(413, 'too_large');
      }
      if (err instanceof NoSpace) {
        this.audit(actor, 'file_request.rejected', link.id, { reason: 'disk_space' });
        throw new FileRequestError(503, 'unavailable', 3600);
      }
      ok = false;
    } finally {
      clearTimeout(idle);
      clearTimeout(deadline);
      body.off('data', armIdle);
      await fh.close().catch(() => undefined);
      if (!ok) await this.deps.files.discard(path);
    }
    if (!ok) throw new FileRequestError(400, 'invalid_input');

    if (!magicOk(fileType, Buffer.concat(head), size)) {
      await this.deps.files.discard(path);
      this.audit(actor, 'file_request.rejected', link.id, { reason: 'content', ip: input.ip });
      throw new FileRequestError(415, 'type_not_allowed');
    }

    try {
      await this.deps.files.finishPart(link.id, uploadId);
    } catch {
      await this.deps.files.discard(path);
      throw new FileRequestError(503, 'unavailable');
    }
    // From here on no await until both lists are written: the link is read fresh (it may
    // have been revoked, expired or filled while the bytes came in) and written at once,
    // so a revoke in between is never overwritten.
    const links = this.links();
    const current = links.find((x) => x.id === link.id);
    const state = current ? this.stateOf(current) : 'revoked';
    if (!current || state !== 'active') {
      void this.deps.files.removeQuarantined(link.id, uploadId).catch(() => undefined);
      throw new FileRequestError(410, state as FileRequestGuestErrorCode);
    }
    const now = this.deps.now();
    current.uploads += 1;
    current.lastUploadAt = now;
    this.writeLinks(links);
    const record: StoredUpload = {
      id: uploadId,
      linkId: link.id,
      linkLabel: current.label,
      folder: current.folder,
      printQueue: current.printQueue,
      name,
      size,
      sha256: hash.digest('hex'),
      type: fileType,
      uploadedAt: now,
      scan: this.deps.scanner ? 'pending' : 'unscanned',
      scanDetail: null,
      state: 'quarantine',
      releasedAt: null,
      path: null,
      queued: false,
    };
    this.writeRecords([record, ...this.records()]);
    this.audit(actor, 'file_request.uploaded', uploadId, {
      linkId: link.id,
      name,
      size,
      sha256: record.sha256,
      ip: input.ip,
      via: input.via,
    });
    this.deps.alerts.log(
      `filerequest:${uploadId}:uploaded`,
      'info',
      `Neue Datei über „${current.label}“: ${name} (${sizeText(size)})`,
      this.deps.scanner
        ? 'In Quarantäne, der Virenscan läuft.'
        : 'Kein Virenscanner: bleibt in Quarantäne, bis du sie freigibst.',
      null,
      'system',
    );
    if (this.deps.scanner) this.enqueue(uploadId);
    // This upload still holds its in-flight slot until upload() returns.
    const others = (this.perLink.get(link.id) ?? 1) - 1;
    return { remaining: Math.max(0, current.maxUploads - current.uploads - others) };
  }

  // ---- scan and release -------------------------------------------------------------

  private enqueue(id: string): void {
    this.queue.push(id);
    this.pumping ??= this.pump().finally(() => {
      this.pumping = null;
    });
  }

  private async pump(): Promise<void> {
    for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
      try {
        await this.scanOne(id);
      } catch (err) {
        this.deps.log.error({ err: { name: (err as Error).name } }, 'file request scan failed');
      }
    }
  }

  /** Resolves once the scan queue is empty (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.pumping) await this.pumping;
  }

  private async scanOne(id: string): Promise<void> {
    const u = this.records().find((x) => x.id === id);
    if (!u || u.state !== 'quarantine' || !this.deps.scanner) return;
    let r: ScanResult;
    try {
      r = await this.deps.scanner.scan(this.deps.files.quarantined(u.linkId, u.id));
    } catch {
      r = { kind: 'failed' };
    }
    // Deleted or expired while the scanner ran: nothing to record.
    const fresh = this.records().find((x) => x.id === id);
    if (fresh?.state !== 'quarantine' || fresh.scan !== 'pending') return;
    const actor = `filerequest:${u.linkId}`;
    if (r.kind === 'clean') {
      const next = this.updateRecord(u.id, { scan: 'clean', scanDetail: null }) ?? u;
      this.audit(actor, 'file_request.scanned', u.id, { result: 'clean' });
      if (this.busy.has(u.id)) return;
      this.busy.add(u.id);
      try {
        if (await this.deps.files.hasSpace(u.size, 'target')) {
          await this.moveOut(next, 'system');
        } else {
          this.deps.alerts.log(
            `filerequest:${u.id}:no_space`,
            'info',
            `Kein Platz am Ziel: ${u.name}`,
            'Die Datei ist sauber und bleibt in Quarantäne, bis Platz frei ist und du sie freigibst.',
            null,
            'system',
          );
        }
      } finally {
        this.busy.delete(u.id);
      }
      return;
    }
    if (r.kind === 'infected') {
      this.updateRecord(u.id, { scan: 'infected', scanDetail: r.signature });
      this.audit(actor, 'file_request.scanned', u.id, {
        result: 'infected',
        signature: r.signature,
      });
      this.deps.alerts.raise(
        `filerequest:${u.id}:infected`,
        'warn',
        `Virenfund in ${u.name}`,
        `${r.signature} über „${u.linkLabel}“. Die Datei bleibt in Quarantäne.`,
        null,
        'system',
      );
      return;
    }
    this.updateRecord(u.id, { scan: 'failed', scanDetail: null });
    this.audit(actor, 'file_request.scanned', u.id, { result: 'failed' });
    this.deps.alerts.log(
      `filerequest:${u.id}:scan_failed`,
      'info',
      `Virenscan fehlgeschlagen: ${u.name}`,
      'Die Datei bleibt in Quarantäne. Erneut prüfen oder selbst freigeben.',
      null,
      'system',
    );
  }

  /** Quarantine -> target folder; then the print hook for printable types. */
  private async moveOut(u: StoredUpload, by: 'admin' | 'system'): Promise<StoredUpload> {
    const path = await this.deps.files.release(u.linkId, u.id, u.folder, u.name);
    let next =
      this.updateRecord(u.id, { state: 'released', releasedAt: this.deps.now(), path }) ?? u;
    this.audit(by, 'file_request.released', u.id, { name: u.name, path, scan: u.scan });
    if (u.printQueue && PRINTABLE_TYPES.includes(u.type) && this.printHook) {
      try {
        await this.printHook({
          path: `${this.deps.files.root}/${path}`,
          name: u.name,
          type: u.type,
          label: u.linkLabel,
        });
        next = this.updateRecord(u.id, { queued: true }) ?? next;
      } catch (err) {
        this.deps.log.warn({ err: { name: (err as Error).name } }, 'print queue hook failed');
      }
    }
    return next;
  }

  /** Start-up: remove crash leftovers and expired files, scan what still waits. */
  async start(): Promise<void> {
    await this.deps.files.init();
    const removed = await this.deps.files.cleanupParts();
    if (removed > 0) this.deps.log.info({ removed }, 'file request part files removed');
    await this.sweep();
    if (this.sweepTimer === null) {
      this.sweepTimer = setInterval(() => {
        void this.sweep();
      }, SWEEP_MS);
      this.sweepTimer.unref();
    }
    if (!this.deps.scanner) return;
    for (const u of this.records()) {
      if (u.state === 'quarantine' && u.scan === 'pending') this.enqueue(u.id);
    }
  }

  stop(): void {
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}

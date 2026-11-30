import { z } from 'zod';

/**
 * M40 Datei-Sammel-Link (docs/M40-DATEI-SAMMEL-LINK-PLAN.md): a public upload-only link.
 * The guest uploads through the share gateway (M26, `/s/u/<token>`) and sees nothing
 * else; files land in quarantine until scanned (or released by the admin).
 */

export const FILE_REQUEST_MAX_MB = 1024;
export const FILE_REQUEST_MAX_BYTES = FILE_REQUEST_MAX_MB * 1024 * 1024;
export const FILE_REQUEST_MAX_UPLOADS = 100;
/** Links kept in the list (the oldest inactive ones are dropped beyond that). */
export const FILE_REQUEST_MAX_LINKS = 50;
/** Upload records kept (the oldest finished ones are dropped beyond that). */
export const FILE_REQUEST_MAX_RECORDS = 500;

/** Guest limits per IP (IPv6 per /64): info calls per minute, uploads per hour. */
export const FILE_REQUEST_INFO_PER_IP_MIN = 30;
export const FILE_REQUEST_UPLOADS_PER_IP_HOUR = 20;
/** Uploads per link and hour (over all IPs). */
export const FILE_REQUEST_UPLOADS_PER_LINK_HOUR = 30;
/** Uploads at the same time over all links, and per link. */
export const FILE_REQUEST_PARALLEL = 4;
export const FILE_REQUEST_PARALLEL_PER_LINK = 2;
/** Uploads at the same time from one IP (IPv6 per /64), at the gateway and in the core. */
export const FILE_REQUEST_PARALLEL_PER_IP = 2;
/** Slowest accepted upload (1 Mbit/s): the total time of an upload depends on its size. */
export const FILE_REQUEST_MIN_BYTES_PER_SEC = 128 * 1024;
/** Fixed allowance on top of the size-based time (connection set-up, the core's answer). */
export const FILE_REQUEST_BASE_UPLOAD_MS = 2 * 60_000;

/** Longest an upload of `size` bytes may take in total (at least 1 Mbit/s). */
export function fileRequestUploadDeadlineMs(size: number): number {
  return FILE_REQUEST_BASE_UPLOAD_MS + Math.ceil((size / FILE_REQUEST_MIN_BYTES_PER_SEC) * 1000);
}

/** Quarantine bounds over all links: bytes, files, and days before an unreleased file goes. */
export const FILE_REQUEST_QUARANTINE_MAX_BYTES = 10 * 1024 * 1024 * 1024;
export const FILE_REQUEST_QUARANTINE_MAX_FILES = 200;
export const FILE_REQUEST_QUARANTINE_DAYS = 14;
/** Free space kept on the target and on HZ_DATA_DIR: at least this share and this much. */
export const FILE_REQUEST_MIN_FREE_RATIO = 0.05;
export const FILE_REQUEST_MIN_FREE_BYTES = 2 * 1024 * 1024 * 1024;

/** Headers of an upload: file name (encodeURIComponent of the name) and size in bytes. */
export const FILE_REQUEST_NAME_HEADER = 'x-upload-name';
export const FILE_REQUEST_SIZE_HEADER = 'x-upload-size';

export const fileRequestTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** `Authorization: Upload <token>` (own scheme, never a share link token). */
export const FILE_REQUEST_AUTH = /^Upload ([A-Za-z0-9_-]{43})$/;

/** The encoded name header: only what encodeURIComponent produces, bounded. */
export const fileRequestNameHeaderSchema = z.string().regex(/^[A-Za-z0-9%._~!*'()-]{1,600}$/);
export const fileRequestSizeHeaderSchema = z
  .string()
  .regex(/^[1-9]\d{0,12}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(FILE_REQUEST_MAX_BYTES));

/** Fixed catalog of file types (never a free extension). */
export const FILE_TYPES = {
  '3mf': { label: '3MF (3D-Druck)', exts: ['3mf'] },
  stl: { label: 'STL (3D-Modell)', exts: ['stl'] },
  obj: { label: 'OBJ (3D-Modell)', exts: ['obj'] },
  step: { label: 'STEP (CAD)', exts: ['step', 'stp'] },
  gcode: { label: 'G-Code', exts: ['gcode'] },
  pdf: { label: 'PDF', exts: ['pdf'] },
  png: { label: 'PNG-Bild', exts: ['png'] },
  jpg: { label: 'JPEG-Bild', exts: ['jpg', 'jpeg'] },
  zip: { label: 'ZIP-Archiv', exts: ['zip'] },
  txt: { label: 'Text', exts: ['txt'] },
} as const satisfies Record<string, { label: string; exts: readonly string[] }>;

export const FILE_TYPE_IDS = [
  '3mf',
  'stl',
  'obj',
  'step',
  'gcode',
  'pdf',
  'png',
  'jpg',
  'zip',
  'txt',
] as const;
export const fileTypeIdSchema = z.enum(FILE_TYPE_IDS);
export type FileTypeId = z.infer<typeof fileTypeIdSchema>;

/** Types the 3D-print queue hook (M30) takes. */
export const PRINTABLE_TYPES: readonly FileTypeId[] = ['3mf', 'stl', 'gcode'];

/** Type of an extension among the allowed types, or null. */
export function fileTypeOfExt(ext: string, allowed: readonly FileTypeId[]): FileTypeId | null {
  const e = ext.toLowerCase();
  for (const id of allowed) {
    if ((FILE_TYPES[id].exts as readonly string[]).includes(e)) return id;
  }
  return null;
}

/** Extensions of the allowed types (".3mf", ".stl"). */
export function extsOf(types: readonly FileTypeId[]): string[] {
  return types.flatMap((t) => FILE_TYPES[t].exts.map((e) => `.${e}`));
}

// ---- file name ------------------------------------------------------------------------

/** Control, format and bidi characters (RLO tricks like "rechnung<U+202E>gpj.exe"). */
const INVISIBLE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
export const FILE_NAME_STEM_MAX = 80;

/** Drops trailing whitespace and dots (a loop: no backtracking regex on guest input). */
function trimEnd(s: string): string {
  let end = s.length;
  while (end > 0 && /[\s.]/.test(s.charAt(end - 1))) end -= 1;
  return s.slice(0, end);
}

/**
 * Safe file name from what the client sent: never a path (only the last part), NFC,
 * no control/bidi characters, only letters, digits, space and `._()+-`, no leading
 * dots, an extension of 1-8 [a-z0-9], stem at most 80 characters, Windows device names
 * defused. Null when no usable name with an extension is left.
 */
export function sanitizeUploadName(raw: string): string | null {
  let s = raw.normalize('NFC').replace(INVISIBLE, '');
  const cut = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  s = s.slice(cut + 1);
  s = s.replace(/[^\p{L}\p{N} ._()+-]/gu, '_');
  s = s
    .replace(/\s+/g, ' ')
    .replace(/_{2,}/g, '_')
    .replace(/\.{2,}/g, '.');
  s = trimEnd(s.replace(/^[\s.]+/, ''));
  const dot = s.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = s.slice(dot + 1).toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) return null;
  let stem = trimEnd(s.slice(0, dot));
  stem = trimEnd(Array.from(stem).slice(0, FILE_NAME_STEM_MAX).join(''));
  if (stem === '' || /^[_\s.-]+$/.test(stem)) stem = 'datei';
  if (RESERVED.test(stem)) stem = `_${stem}`;
  return `${stem}.${ext}`;
}

// ---- admin ----------------------------------------------------------------------------

export const fileRequestExpirySchema = z.enum(['1h', '1d', '7d', '30d']);
export type FileRequestExpiry = z.infer<typeof fileRequestExpirySchema>;

/** Subfolder below the target root: one plain name, no dots, no slashes. */
export const fileRequestFolderSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/)
  .refine((v) => !v.endsWith(' '), { message: 'no trailing space' });

const labelSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  // eslint-disable-next-line no-control-regex
  .refine((v) => !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(v), {
    message: 'no control characters',
  });

export const fileRequestCreateSchema = z.strictObject({
  /** Shown to the guest ("Dateien für den Drucker"). */
  label: labelSchema,
  expires: fileRequestExpirySchema,
  maxMb: z.number().int().min(1).max(FILE_REQUEST_MAX_MB),
  maxUploads: z.number().int().min(1).max(FILE_REQUEST_MAX_UPLOADS),
  types: z
    .array(fileTypeIdSchema)
    .min(1)
    .max(FILE_TYPE_IDS.length)
    .refine((t) => new Set(t).size === t.length, { message: 'duplicate type' }),
  folder: fileRequestFolderSchema,
  /** After release, printable files go to the 3D-print queue (M30 hook). */
  printQueue: z.boolean().default(false),
});
export type FileRequestCreate = z.infer<typeof fileRequestCreateSchema>;

export const fileRequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,32}$/);
export const fileRequestIdParamsSchema = z.strictObject({ id: fileRequestIdSchema });

export const fileRequestStateSchema = z.enum(['active', 'expired', 'revoked', 'full']);
export type FileRequestState = z.infer<typeof fileRequestStateSchema>;

export const fileRequestLinkSchema = z.strictObject({
  id: fileRequestIdSchema,
  label: z.string(),
  folder: fileRequestFolderSchema,
  types: z.array(fileTypeIdSchema),
  maxMb: z.number().int(),
  maxUploads: z.number().int(),
  /** Accepted uploads so far. */
  uploads: z.number().int().min(0),
  printQueue: z.boolean(),
  state: fileRequestStateSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  lastUploadAt: z.iso.datetime().nullable(),
});
export type FileRequestLink = z.infer<typeof fileRequestLinkSchema>;

/**
 * pending: waits for the scanner; clean/infected: scanner result; failed: scanner error
 * (too big for clamd, timeout); unscanned: no scanner configured.
 */
export const fileScanSchema = z.enum(['pending', 'clean', 'infected', 'failed', 'unscanned']);
export type FileScan = z.infer<typeof fileScanSchema>;
export const fileUploadStateSchema = z.enum(['quarantine', 'released', 'deleted']);
export type FileUploadState = z.infer<typeof fileUploadStateSchema>;

export const fileUploadSchema = z.strictObject({
  id: fileRequestIdSchema,
  linkId: fileRequestIdSchema,
  linkLabel: z.string(),
  /** Sanitized name (never the client's path). */
  name: z.string(),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  type: fileTypeIdSchema,
  uploadedAt: z.iso.datetime(),
  scan: fileScanSchema,
  /** Signature name of a finding ("Eicar-Test-Signature"), else null. */
  scanDetail: z.string().max(100).nullable(),
  state: fileUploadStateSchema,
  releasedAt: z.iso.datetime().nullable(),
  /** Path below the target root after release ("Drucker/teil.stl"), else null. */
  path: z.string().nullable(),
  /** True once handed to the 3D-print queue hook. */
  queued: z.boolean(),
});
export type FileUpload = z.infer<typeof fileUploadSchema>;

// GET /api/file-requests
export const fileRequestsResponseSchema = z.strictObject({
  links: z.array(fileRequestLinkSchema),
  uploads: z.array(fileUploadSchema),
  /** ClamAV configured (HZ_CLAMAV_ADDR); without it every file waits for the admin. */
  scanner: z.enum(['clamav', 'none']),
  /** Target root (HZ_FILE_REQUEST_DIR), shown to the admin. */
  root: z.string(),
  /** Public links work (share gateway on with a public address). */
  gateway: z.boolean(),
  /** A 3D-print queue (M30) took the hook. */
  printQueue: z.boolean(),
});
export type FileRequestsResponse = z.infer<typeof fileRequestsResponseSchema>;

// POST /api/file-requests (step-up) -> 201
export const fileRequestCreateResponseSchema = z.strictObject({
  link: fileRequestLinkSchema,
  urls: z.strictObject({ tailnet: z.string(), public: z.string().nullable() }),
});
export type FileRequestCreated = z.infer<typeof fileRequestCreateResponseSchema>;

// POST /api/file-requests/:id/revoke
export const fileRequestLinkResponseSchema = z.strictObject({ link: fileRequestLinkSchema });
// POST /api/file-requests/uploads/:id/release (step-up), /rescan; DELETE …/uploads/:id
export const fileUploadResponseSchema = z.strictObject({ upload: fileUploadSchema });

// ---- guest ----------------------------------------------------------------------------

// GET /s/api/file-request (Authorization: Upload <token>)
export const fileRequestGuestInfoSchema = z.strictObject({
  label: z.string().max(60),
  /** Allowed extensions (".3mf"). */
  exts: z.array(z.string().regex(/^\.[a-z0-9]{1,8}$/)).max(20),
  maxBytes: z.number().int().min(1).max(FILE_REQUEST_MAX_BYTES),
  expiresAt: z.iso.datetime(),
  /** Uploads left on this link. */
  remaining: z.number().int().min(0).max(FILE_REQUEST_MAX_UPLOADS),
});
export type FileRequestGuestInfo = z.infer<typeof fileRequestGuestInfoSchema>;

// POST /s/api/file-request/upload (raw body, application/octet-stream) -> 201
export const fileRequestUploadResponseSchema = z.strictObject({
  ok: z.literal(true),
  remaining: z.number().int().min(0).max(FILE_REQUEST_MAX_UPLOADS),
});
export type FileRequestUploadResponse = z.infer<typeof fileRequestUploadResponseSchema>;

export const fileRequestGuestErrorCodeSchema = z.enum([
  'not_found',
  'revoked',
  'expired',
  'full',
  'rate_limited',
  'invalid_input',
  'too_large',
  'type_not_allowed',
  'busy',
  'unavailable',
]);
export type FileRequestGuestErrorCode = z.infer<typeof fileRequestGuestErrorCodeSchema>;
export const fileRequestGuestErrorSchema = z.strictObject({
  ok: z.literal(false),
  error: fileRequestGuestErrorCodeSchema,
  retryAfter: z.number().int().min(0).optional(),
});
export type FileRequestGuestError = z.infer<typeof fileRequestGuestErrorSchema>;
/** Statuses a guest error may have (the gateway passes nothing else). */
export const FILE_REQUEST_ERROR_STATUS: readonly number[] = [
  400, 404, 410, 411, 413, 415, 429, 503,
];

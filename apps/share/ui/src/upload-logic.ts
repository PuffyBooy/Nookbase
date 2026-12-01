import type { FileRequestGuestErrorCode, FileRequestGuestInfo } from '@hz/shared';
import { shareLang, shareLocale, tr } from './i18n.js';
import { uploadDict } from './texts.js';

const t = tr(uploadDict);

/**
 * M40 upload page (pure logic, no DOM): token from the path, answer guards, the checks
 * the page does before sending (the server checks everything again), texts (texts.ts).
 */

const UPLOAD_PATH = /^\/s\/u\/([A-Za-z0-9_-]{43})$/;
/** Same bound as fileRequestNameHeaderSchema (encoded name). */
export const NAME_HEADER_MAX = 600;

export function uploadTokenFromPath(pathname: string): string | null {
  return UPLOAD_PATH.exec(pathname)?.[1] ?? null;
}

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export function isGuestInfo(x: unknown): x is FileRequestGuestInfo {
  return (
    isObj(x) &&
    typeof x.label === 'string' &&
    Array.isArray(x.exts) &&
    x.exts.every((e) => typeof e === 'string' && /^\.[a-z0-9]{1,8}$/.test(e)) &&
    typeof x.maxBytes === 'number' &&
    typeof x.expiresAt === 'string' &&
    typeof x.remaining === 'number'
  );
}

export function isUploadOk(x: unknown): x is { ok: true; remaining: number } {
  return isObj(x) && x.ok === true && typeof x.remaining === 'number';
}

const CODES: readonly FileRequestGuestErrorCode[] = [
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
];

/** Error code of a failed answer (anything unknown is `unavailable`). */
export function errorCodeOf(x: unknown): {
  code: FileRequestGuestErrorCode;
  retryAfter: number | null;
} {
  if (isObj(x) && x.ok === false && typeof x.error === 'string') {
    const code = CODES.find((c) => c === x.error) ?? 'unavailable';
    const retryAfter = typeof x.retryAfter === 'number' ? x.retryAfter : null;
    return { code, retryAfter };
  }
  return { code: 'unavailable', retryAfter: null };
}

/** The link itself is not usable: the page shows only this. */
export function isFinalCode(code: FileRequestGuestErrorCode): boolean {
  return code === 'not_found' || code === 'revoked' || code === 'expired' || code === 'full';
}

export function errorText(
  code: FileRequestGuestErrorCode,
  retryAfter: number | null = null,
): string {
  switch (code) {
    case 'not_found':
      return t('notFound');
    case 'revoked':
      return t('revoked');
    case 'expired':
      return t('expired');
    case 'full':
      return t('full');
    case 'rate_limited': {
      const min = retryAfter === null ? null : Math.max(1, Math.ceil(retryAfter / 60));
      return min === null ? t('rateLater') : t('rateIn', { n: min });
    }
    case 'too_large':
      return t('tooLarge');
    case 'type_not_allowed':
      return t('typeNotAllowed');
    case 'busy':
      return t('busy');
    case 'invalid_input':
      return t('invalidInput');
    case 'unavailable':
      return t('unavailable');
  }
}

const decimal = (): Intl.NumberFormat =>
  new Intl.NumberFormat(shareLocale(), { maximumFractionDigits: 1 });
const MIB = 1024 * 1024;

/** "7,8 MB", "512 KB", "1 GB" (binary units like the rest of the hub). */
export function formatBytes(n: number): string {
  if (n >= 1024 * MIB) return `${decimal().format(Math.round((n / (1024 * MIB)) * 10) / 10)} GB`;
  if (n >= MIB) return `${decimal().format(Math.round((n / MIB) * 10) / 10)} MB`;
  return `${decimal().format(Math.max(1, Math.round(n / 1024)))} KB`;
}

/** Checks before sending; null when fine, else the reason. */
export function fileProblem(
  file: { name: string; size: number },
  info: Pick<FileRequestGuestInfo, 'exts' | 'maxBytes'>,
): string | null {
  const dot = file.name.lastIndexOf('.');
  const ext = dot < 0 ? '' : file.name.slice(dot).toLowerCase();
  if (!info.exts.includes(ext)) return t('onlyExts', { exts: info.exts.join(', ') });
  if (file.size <= 0) return t('empty');
  if (file.size > info.maxBytes) return t('biggerThan', { size: formatBytes(info.maxBytes) });
  if (encodeURIComponent(file.name).length > NAME_HEADER_MAX) return t('nameLong');
  return null;
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** "30.11. 23:04" (English: "30/11 23:04"). */
export function formatDateTime(d: Date): string {
  const sep = shareLang() === 'de' ? '.' : '/';
  const day = `${two(d.getDate())}${sep}${two(d.getMonth() + 1)}${sep === '.' ? '.' : ''}`;
  return `${day} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** "noch 3 Dateien" */
export function remainingText(n: number): string {
  return n === 1 ? t('leftOne') : t('left', { n });
}

/** 0-100 */
export function percent(loaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)));
}

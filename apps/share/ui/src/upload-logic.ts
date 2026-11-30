import type { FileRequestGuestErrorCode, FileRequestGuestInfo } from '@hz/shared';

/**
 * M40 upload page (pure logic, no DOM): token from the path, answer guards, the checks
 * the page does before sending (the server checks everything again), German texts.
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
      return 'Dieser Link ist ungültig.';
    case 'revoked':
      return 'Dieser Link wurde widerrufen.';
    case 'expired':
      return 'Dieser Link ist abgelaufen.';
    case 'full':
      return 'Über diesen Link können keine Dateien mehr geschickt werden.';
    case 'rate_limited': {
      const min = retryAfter === null ? null : Math.max(1, Math.ceil(retryAfter / 60));
      return min === null
        ? 'Zu viele Versuche. Bitte später noch einmal.'
        : `Zu viele Versuche. Bitte in ${min} Min noch einmal.`;
    }
    case 'too_large':
      return 'Die Datei ist zu groß.';
    case 'type_not_allowed':
      return 'Dieser Dateityp ist nicht erlaubt, oder der Inhalt passt nicht zur Endung.';
    case 'busy':
      return 'Gerade laufen zu viele Uploads. Bitte gleich noch einmal.';
    case 'invalid_input':
      return 'Die Übertragung ist abgebrochen. Bitte noch einmal versuchen.';
    case 'unavailable':
      return 'Gerade nicht erreichbar. Bitte später noch einmal.';
  }
}

const decimal = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 });
const MIB = 1024 * 1024;

/** "7,8 MB", "512 KB", "1 GB" (binary units like the rest of the hub). */
export function formatBytes(n: number): string {
  if (n >= 1024 * MIB) return `${decimal.format(Math.round((n / (1024 * MIB)) * 10) / 10)} GB`;
  if (n >= MIB) return `${decimal.format(Math.round((n / MIB) * 10) / 10)} MB`;
  return `${decimal.format(Math.max(1, Math.round(n / 1024)))} KB`;
}

/** Checks before sending; null when fine, else the German reason. */
export function fileProblem(
  file: { name: string; size: number },
  info: Pick<FileRequestGuestInfo, 'exts' | 'maxBytes'>,
): string | null {
  const dot = file.name.lastIndexOf('.');
  const ext = dot < 0 ? '' : file.name.slice(dot).toLowerCase();
  if (!info.exts.includes(ext)) return `Erlaubt sind nur ${info.exts.join(', ')}.`;
  if (file.size <= 0) return 'Die Datei ist leer.';
  if (file.size > info.maxBytes) return `Die Datei ist größer als ${formatBytes(info.maxBytes)}.`;
  if (encodeURIComponent(file.name).length > NAME_HEADER_MAX) return 'Der Dateiname ist zu lang.';
  return null;
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

/** "30.11. 23:04" */
export function formatDateTime(d: Date): string {
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}. ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** "noch 3 Dateien" */
export function remainingText(n: number): string {
  return n === 1 ? 'noch 1 Datei' : `noch ${n} Dateien`;
}

/** 0-100 */
export function percent(loaded: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)));
}

/**
 * Import configurations an app reads from <app>/data/import (template field
 * `importConfigs`). The hub writes them by button, so the daily automatic import
 * needs no command line.
 *
 * `firefly-importer` (Firefly III Data Importer): a JSON object as the importer
 * downloads it. Bank flows only (a `file` flow would need the CSV next to it).
 * The date range is always relative ("go back some time"): with "all" the
 * importer sends Enable Banking no date_from and gets 422
 * DATE_TO_WITHOUT_DATE_FROM; a fixed range would import the same days forever.
 */

/** Default relative range: what Enable Banking gives in restricted mode. */
export const IMPORT_DEFAULT_DAYS = 90;
/** Largest relative range per unit (two years). */
const MAX_BY_UNIT: Record<string, number> = { d: 730, w: 104, m: 24, y: 2 };
const DAYS_PER_UNIT: Record<string, number> = { d: 1, w: 7, m: 31, y: 366 };
/** Written file (pretty JSON) stays far below the 256 KB of compose.write. */
const MAX_OUTPUT_CHARS = 192 * 1024;

export type ImportConfigResult =
  { ok: true; json: string; rangeFixed: boolean } | { ok: false; reason: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `today` ("YYYY-MM-DD") minus `days`. */
function daysBefore(today: string, days: number): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

export function normalizeFireflyImportConfig(content: string, today: string): ImportConfigResult {
  let raw: unknown;
  try {
    raw = JSON.parse(content) as unknown;
  } catch {
    return { ok: false, reason: 'Keine gültige JSON-Datei' };
  }
  if (!isObject(raw)) return { ok: false, reason: 'Keine Import-Konfiguration' };
  const flow = raw['flow'];
  if (
    typeof raw['version'] !== 'number' ||
    typeof flow !== 'string' ||
    !/^[a-z-]{1,30}$/.test(flow)
  ) {
    return { ok: false, reason: 'Keine Konfiguration des Firefly Data Importers' };
  }
  if (flow === 'file') {
    return { ok: false, reason: 'Nur Bank-Importe, keine CSV-Konfiguration' };
  }
  const cfg: Record<string, unknown> = { ...raw };
  const n = cfg['date_range_number'];
  const unit = cfg['date_range_unit'];
  const max = typeof unit === 'string' ? MAX_BY_UNIT[unit] : undefined;
  const relative =
    cfg['date_range'] === 'partial' &&
    typeof n === 'number' &&
    Number.isInteger(n) &&
    n >= 1 &&
    max !== undefined &&
    n <= max;
  if (!relative) {
    cfg['date_range'] = 'partial';
    cfg['date_range_number'] = IMPORT_DEFAULT_DAYS;
    cfg['date_range_unit'] = 'd';
  }
  // The importer recomputes the start from the relative range on each run; the
  // start written here is only a fallback, so Enable Banking always gets a date_from.
  const days =
    Number(cfg['date_range_number']) * (DAYS_PER_UNIT[String(cfg['date_range_unit'])] ?? 1);
  cfg['date_not_before'] = daysBefore(today, days);
  cfg['date_not_after'] = '';
  let json: string;
  try {
    json = `${JSON.stringify(cfg, null, 2)}\n`;
  } catch {
    return { ok: false, reason: 'Import-Konfiguration zu verschachtelt' };
  }
  if (json.length > MAX_OUTPUT_CHARS) return { ok: false, reason: 'Import-Konfiguration zu groß' };
  return { ok: true, json, rangeFixed: !relative };
}

/** Original file name -> safe name below data/import ("Bank Austria.json" -> "bank-austria.json"). */
export function importFileName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/\.json$/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return `${base || 'import'}.json`;
}

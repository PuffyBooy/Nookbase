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
const UNITS = new Set(['d', 'w', 'm', 'y']);
const MAX_NUMBER = 3650;

export type ImportConfigResult =
  { ok: true; json: string; rangeFixed: boolean } | { ok: false; reason: string };

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function normalizeFireflyImportConfig(content: string): ImportConfigResult {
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
  const relative =
    cfg['date_range'] === 'partial' &&
    typeof n === 'number' &&
    Number.isInteger(n) &&
    n >= 1 &&
    n <= MAX_NUMBER &&
    typeof unit === 'string' &&
    UNITS.has(unit);
  if (!relative) {
    cfg['date_range'] = 'partial';
    cfg['date_range_number'] = IMPORT_DEFAULT_DAYS;
    cfg['date_range_unit'] = 'd';
  }
  // The importer computes both dates from the relative range on every run.
  cfg['date_not_before'] = '';
  cfg['date_not_after'] = '';
  return { ok: true, json: `${JSON.stringify(cfg, null, 2)}\n`, rangeFixed: !relative };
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

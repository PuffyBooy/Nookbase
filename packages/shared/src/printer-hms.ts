/**
 * M30: German texts for Bambu Lab HMS codes (`HMS_AAAA_BBBB_CCCC_DDDD`, built by the agent
 * from the report's `attr` and `code`). Used by the core (alerts) and the web (tile).
 *
 * - AAAA: module (first byte; 07xx/12xx: AMS unit xx).
 * - CCCC: severity (1 fatal, 2 serious, 3 common, 4 info).
 *
 * The exact codes below come from Bambu Lab's public HMS list (wiki.bambulab.com, "HMS");
 * they are not checked on a real printer yet. Unknown codes fall back to the module name,
 * and the raw code is always appended so it can be looked up.
 */

const HMS_RE = /^HMS_([0-9A-F]{4})_([0-9A-F]{4})_([0-9A-F]{4})_([0-9A-F]{4})$/;

export type HmsLevel = 'crit' | 'warn' | 'info';

/** Severity from the third group: 1 and 2 are critical, 3 a warning, 4 info. */
export function hmsLevel(code: string): HmsLevel | null {
  const m = HMS_RE.exec(code);
  if (!m) return null;
  const sev = Number.parseInt(m[3] ?? '', 16);
  if (sev === 1 || sev === 2) return 'crit';
  if (sev === 3) return 'warn';
  if (sev === 4) return 'info';
  return null;
}

const MODULE: Record<string, string> = {
  '03': 'Druckkopf/Bewegung',
  '05': 'Mainboard',
  '07': 'AMS',
  '08': 'Druckkopf',
  '0C': 'Kamera/Sensor',
  '12': 'AMS Lite',
};

/** Exact codes without the "HMS_" prefix. */
const EXACT: Record<string, string> = {
  '0300_0100_0001_0001': 'Heizbett-Temperatur nicht plausibel, Heizung prüfen',
  '0300_0200_0001_0001': 'Düsen-Temperatur nicht plausibel, Heizung prüfen',
  '0300_0300_0001_0001': 'Hotend-Lüfter dreht zu langsam oder steht',
  '0300_0400_0002_0001': 'Bauteillüfter dreht zu langsam oder steht',
  '0300_4000_0002_0001': 'Extruder fördert nicht, Düse eventuell verstopft',
  '0C00_0300_0003_0008': 'Möglicher Spaghetti-Fehler erkannt',
  '0500_0100_0003_0004': 'Zu wenig Speicher auf der Karte',
};

const UNIT = ['A', 'B', 'C', 'D'];

/** "AMS A, Fach 2: Filament leer (HMS_0700_2100_0002_0001)". Never throws. */
export function hmsText(code: string): string {
  const m = HMS_RE.exec(code);
  if (!m) return 'Unbekannte Druckermeldung';
  const [, a = '', b = '', c = '', d = ''] = m;
  const key = `${a}_${b}_${c}_${d}`;
  const exact = EXACT[key];
  if (exact) return `${exact} (${code})`;
  const mod = a.slice(0, 2);
  // AMS filament run out: 07uu_2s00_0002_0001 (unit uu, slot s).
  if ((mod === '07' || mod === '12') && /^2[0-3]00$/.test(b) && c === '0002' && d === '0001') {
    const unit = UNIT[Number.parseInt(a.slice(2), 16)] ?? '?';
    const slot = Number.parseInt(b.slice(1, 2), 16) + 1;
    const name = mod === '12' ? 'AMS Lite' : `AMS ${unit}`;
    return `${name}, Fach ${slot}: Filament leer (${code})`;
  }
  const level = hmsLevel(code);
  const what = level === 'crit' ? 'Störung' : level === 'warn' ? 'Warnung' : 'Hinweis';
  return `${MODULE[mod] ?? 'Drucker'}: ${what} (${code})`;
}

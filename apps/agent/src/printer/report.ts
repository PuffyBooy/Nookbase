import type {
  PrinterConnection,
  PrinterJobState,
  PrinterSpeed,
  PrinterCameraState,
  PrinterStatusData,
} from '@hz/shared';

/**
 * Bambu `device/<serial>/report` messages. X1 sends full reports, P1/A1 send only
 * changed fields, so the agent merges the known fields of `print` into one raw map
 * and normalizes that map into PrinterStatusData. Unknown keys are dropped; every
 * value is type-checked and bounded here, so nothing the printer sends reaches the
 * core unchecked.
 */

const KNOWN = new Set([
  'gcode_state',
  'mc_percent',
  'mc_remaining_time',
  'layer_num',
  'total_layer_num',
  'nozzle_temper',
  'nozzle_target_temper',
  'bed_temper',
  'bed_target_temper',
  'chamber_temper',
  'subtask_name',
  'gcode_file',
  'print_error',
  'hms',
  'spd_lvl',
  'lights_report',
  'ams',
]);

export type RawPrint = Record<string, unknown>;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Merges one report into the raw map. Returns false for a message without `print`. */
export function mergeReport(raw: RawPrint, msg: unknown): boolean {
  if (!isObj(msg) || !isObj(msg.print)) return false;
  for (const [k, v] of Object.entries(msg.print)) {
    if (!KNOWN.has(k)) continue;
    if (k === 'ams' && isObj(v) && isObj(raw.ams)) raw.ams = { ...raw.ams, ...v };
    else raw[k] = v;
  }
  return true;
}

function num(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function int(v: unknown, min: number, max: number): number | null {
  const n = num(v);
  if (n === null) return null;
  const r = Math.round(n);
  return r < min || r > max ? null : r;
}

function temp(v: unknown): number | null {
  const n = num(v);
  if (n === null || n < -50 || n > 500) return null;
  return Math.round(n * 10) / 10;
}

function pair(cur: unknown, target: unknown): { current: number; target: number } | null {
  const c = temp(cur);
  if (c === null) return null;
  return { current: c, target: temp(target) ?? 0 };
}

/** Printable text only, at most `max` characters. */
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, '').trim();
  return s === '' ? null : s.slice(0, max);
}

const STATES: Record<string, PrinterJobState> = {
  IDLE: 'idle',
  PREPARE: 'prepare',
  SLICING: 'prepare',
  RUNNING: 'printing',
  PAUSE: 'paused',
  FINISH: 'finished',
  FAILED: 'failed',
};

const SPEEDS: Record<number, PrinterSpeed> = {
  1: 'silent',
  2: 'standard',
  3: 'sport',
  4: 'ludicrous',
};

const hex4 = (n: number): string => n.toString(16).toUpperCase().padStart(4, '0');

function hmsCodes(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const e of v.slice(0, 10)) {
    if (!isObj(e)) continue;
    const attr = int(e.attr, 0, 0xffffffff);
    const code = int(e.code, 0, 0xffffffff);
    if (attr === null || code === null) continue;
    out.push(
      `HMS_${hex4(attr >>> 16)}_${hex4(attr & 0xffff)}_${hex4(code >>> 16)}_${hex4(code & 0xffff)}`,
    );
  }
  return out;
}

function color(v: unknown): string | null {
  if (typeof v !== 'string' || !/^[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$/.test(v)) return null;
  return `#${v.slice(0, 6).toUpperCase()}`;
}

function amsUnits(v: unknown): PrinterStatusData['ams'] {
  if (!isObj(v) || !Array.isArray(v.ams)) return [];
  const trayNow = int(v.tray_now, 0, 255);
  const units: PrinterStatusData['ams'] = [];
  for (const u of v.ams.slice(0, 4)) {
    if (!isObj(u)) continue;
    const unit = int(u.id, 0, 3);
    if (unit === null) continue;
    const trays: PrinterStatusData['ams'][number]['trays'] = [];
    if (Array.isArray(u.tray)) {
      for (const t of u.tray.slice(0, 4)) {
        if (!isObj(t)) continue;
        const slot = int(t.id, 0, 3);
        if (slot === null) continue;
        trays.push({
          slot,
          type: cleanText(t.tray_type, 20),
          color: color(t.tray_color),
          remain: int(t.remain, 0, 100),
          active: trayNow !== null && trayNow === unit * 4 + slot,
        });
      }
    }
    units.push({
      unit,
      humidity: int(u.humidity, 0, 5),
      temp: temp(u.temp),
      trays,
    });
  }
  return units;
}

function light(v: unknown): boolean | null {
  if (!Array.isArray(v)) return null;
  for (const e of v) {
    if (isObj(e) && e.node === 'chamber_light') {
      if (e.mode === 'on') return true;
      if (e.mode === 'off') return false;
    }
  }
  return null;
}

export function normalize(
  raw: RawPrint,
  connection: PrinterConnection,
  lastReportAt: number | null,
  chamber: boolean,
  cameraState: PrinterCameraState = 'none',
): PrinterStatusData {
  const state =
    typeof raw.gcode_state === 'string' ? (STATES[raw.gcode_state] ?? 'unknown') : 'unknown';
  const spd = int(raw.spd_lvl, 1, 4);
  const err = int(raw.print_error, 0, 0xffffffff);
  return {
    connection,
    lastReportAt: lastReportAt === null ? null : new Date(lastReportAt).toISOString(),
    state,
    fileName: cleanText(raw.subtask_name, 200) ?? cleanText(raw.gcode_file, 200),
    progress: int(raw.mc_percent, 0, 100),
    remainingMin: int(raw.mc_remaining_time, 0, 100_000),
    layer: int(raw.layer_num, 0, 100_000),
    totalLayers: int(raw.total_layer_num, 0, 100_000),
    nozzle: pair(raw.nozzle_temper, raw.nozzle_target_temper),
    bed: pair(raw.bed_temper, raw.bed_target_temper),
    chamber: chamber ? temp(raw.chamber_temper) : null,
    speed: spd === null ? null : (SPEEDS[spd] ?? null),
    light: light(raw.lights_report),
    ams: amsUnits(raw.ams),
    errorCode: err,
    hms: hmsCodes(raw.hms),
    cameraState,
  };
}

import { localTime } from '../calendar.js';

/** "YYYY-MM" helpers (months in HZ_TIMEZONE, see calendar.ts). */

const pad = (n: number): string => String(n).padStart(2, '0');

function split(month: string): { y: number; m: number } {
  return { y: Number(month.slice(0, 4)), m: Number(month.slice(5, 7)) };
}

/** Current month in the configured zone. */
export function currentMonth(now: number): string {
  const w = localTime(now);
  return `${w.year}-${pad(w.month)}`;
}

/** Today ("YYYY-MM-DD") in the configured zone. */
export function todayDate(now: number): string {
  const w = localTime(now);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** Month of a "YYYY-MM-DD" date. */
export function monthOfDate(date: string): string {
  return date.slice(0, 7);
}

export function addMonths(month: string, n: number): string {
  const { y, m } = split(month);
  const idx = y * 12 + (m - 1) + n;
  return `${Math.floor(idx / 12)}-${pad((idx % 12) + 1)}`;
}

/** b - a in months ("2026-11" -> "2027-06" = 7). */
export function monthDiff(a: string, b: string): number {
  const pa = split(a);
  const pb = split(b);
  return pb.y * 12 + pb.m - (pa.y * 12 + pa.m);
}

/** First and last day ("YYYY-MM-DD") of a month, the range Firefly expects. */
export function monthRange(month: string): { start: string; end: string } {
  const { y, m } = split(month);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${month}-01`, end: `${month}-${pad(last)}` };
}

/** The `count` months ending with `month`, oldest first. */
export function monthsEnding(month: string, count: number): string[] {
  return Array.from({ length: count }, (_v, i) => addMonths(month, i - count + 1));
}

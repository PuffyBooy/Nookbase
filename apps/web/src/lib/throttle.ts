import {
  CPUS_MAX,
  CPUS_MIN,
  DEFAULT_PRIORITY,
  MAX_SCHEDULE_WINDOWS,
  containerActionResponseSchema,
  containerPriorityResponseSchema,
  gamePriorityResponseSchema,
  serverThrottleResponseSchema,
  topConsumersResponseSchema,
  type ContainerPriorityResponse,
  type ContainerSummary,
  type GamePriorityResponse,
  type InsufficientRamDetails,
  type Priority,
  type ScheduleWindow,
  type ServerThrottleResponse,
  type ServerThrottleUpdateRequest,
  type ThrottlePhase,
  type ThrottleSettings,
  type ThrottleSettingsPatch,
  type Throttled,
  type TopConsumer,
  type TopConsumersResponse,
  type Weekday,
} from '@hz/shared';
import { api } from './api.js';
import { formatBytes, formatGrouped, formatNumber, formatTime } from './format.js';
import { tr } from '../i18n/dict.js';
import { trRecord } from '../i18n/record.js';
import { throttleDict } from '../pages/throttle/i18n.js';

const t = tr(throttleDict);
type TKey = keyof typeof throttleDict.en;

/**
 * M10 (SPEC 6a): priorities, manual and automatic throttling, per-server
 * settings, schedules and the "Wer frisst gerade?" tile. Pure helpers are unit
 * tested; the fetchers go through api() (same origin, schema checked).
 */

const enc = encodeURIComponent;

export const topConsumersKey = ['overview', 'top-consumers'] as const;
export const serverThrottleKey = (serverId: string) => ['servers', serverId, 'throttle'] as const;

// ---------------------------------------------------------------------------
// Fetchers

/** Top consumers; with serverId only that server's (the core ranks per server). */
export function fetchTopConsumers(
  serverId?: string,
  signal?: AbortSignal,
): Promise<TopConsumersResponse> {
  const q = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
  return api(`/api/overview/top-consumers${q}`, { schema: topConsumersResponseSchema, signal });
}

export function fetchServerThrottle(
  serverId: string,
  signal?: AbortSignal,
): Promise<ServerThrottleResponse> {
  return api(`/api/servers/${enc(serverId)}/throttle`, {
    schema: serverThrottleResponseSchema,
    signal,
  });
}

export function updateServerThrottle(
  serverId: string,
  body: ServerThrottleUpdateRequest,
): Promise<ServerThrottleResponse> {
  return api(`/api/servers/${enc(serverId)}/throttle`, {
    method: 'PUT',
    body,
    schema: serverThrottleResponseSchema,
  });
}

export interface ContainerPriorityBody {
  priority: Priority;
  allowStop: boolean;
}

export interface GamePriorityBody extends ContainerPriorityBody {
  allowStopWithPlayers: boolean;
}

export function saveContainerPriority(
  id: string,
  body: ContainerPriorityBody,
): Promise<ContainerPriorityResponse> {
  return api(`/api/containers/${enc(id)}/priority`, {
    method: 'PUT',
    body,
    schema: containerPriorityResponseSchema,
  });
}

export function saveGamePriority(
  id: string,
  body: GamePriorityBody,
): Promise<GamePriorityResponse> {
  return api(`/api/games/${enc(id)}/priority`, {
    method: 'PUT',
    body,
    schema: gamePriorityResponseSchema,
  });
}

export function throttleContainer(
  id: string,
  cpus: number,
): Promise<{ ok: true; container: ContainerSummary | null }> {
  return api(`/api/containers/${enc(id)}/throttle`, {
    method: 'POST',
    body: { cpus },
    schema: containerActionResponseSchema,
  });
}

export function unthrottleContainer(
  id: string,
): Promise<{ ok: true; container: ContainerSummary | null }> {
  return api(`/api/containers/${enc(id)}/unthrottle`, {
    method: 'POST',
    body: {},
    schema: containerActionResponseSchema,
  });
}

// ---------------------------------------------------------------------------
// Priority

const PRIORITY_KEY: Record<Priority, TKey> = {
  wichtig: 'pWichtig',
  normal: 'pNormal',
  niedrig: 'pNiedrig',
};

/** The priority in the current language ("wichtig" / "important"); the value stays German. */
export function priorityLabel(p: Priority): string {
  return t(PRIORITY_KEY[p]);
}

export const PRIORITY_OPTIONS: readonly { value: Priority; label: string }[] = (
  [
    ['wichtig', 'optWichtig'],
    ['normal', 'optNormal'],
    ['niedrig', 'optNiedrig'],
  ] as const
).map(([value, key]) => ({
  value,
  get label() {
    return t(key);
  },
}));

export function isPriority(v: string): v is Priority {
  return v === 'wichtig' || v === 'normal' || v === 'niedrig';
}

/** "darf gestoppt werden" only with niedrig, "auch mit Spielern" only with allowStop. */
export function priorityBody(
  priority: Priority,
  allowStop: boolean,
  allowStopWithPlayers = false,
): GamePriorityBody {
  const stop = priority === 'niedrig' && allowStop;
  return { priority, allowStop: stop, allowStopWithPlayers: stop && allowStopWithPlayers };
}

/** One line for lists and detail: "niedrig · darf gestoppt werden". */
export function priorityText(p: {
  priority: Priority;
  allowStop: boolean;
  allowStopWithPlayers?: boolean;
  protected?: boolean;
}): string {
  if (p.protected) return t('protectedLine');
  if (p.priority !== 'niedrig' || !p.allowStop) return priorityLabel(p.priority);
  return p.allowStopWithPlayers ? t('lowMayStopPlayers') : t('lowMayStop');
}

export { DEFAULT_PRIORITY };

// ---------------------------------------------------------------------------
// Cores and throttle state

/** "1 Kern", "0,5 Kerne", "2 Kerne". */
export function formatCores(cpus: number): string {
  return `${formatNumber(cpus, 2)} ${cpus === 1 ? t('coreOne') : t('coreMany')}`;
}

/** Badge text in lists: "gedrosselt (1 Kern)". */
export function throttleBadge(th: Pick<Throttled, 'cpus'>): string {
  return t('badge', { cores: formatCores(th.cpus) });
}

/** "automatisch gestoppt". */
export function autoStoppedText(): string {
  return t('autoStopped');
}

export const BY_TEXT: Readonly<Record<Throttled['by'], string>> = trRecord(throttleDict, {
  auto: 'byAuto',
  admin: 'byAdmin',
  schedule: 'bySchedule',
});

/** Detail line (tooltip): "gedrosselt auf 1 Kern seit 23:04 · heimserver CPU 96 % seit 2 Min". */
export function throttleDetail(th: Throttled): string {
  return t('detail', {
    cores: formatCores(th.cpus),
    time: formatTime(new Date(th.since)),
    reason: th.reason || BY_TEXT[th.by],
  });
}

/** Parses "1", "0,5" or "1.5" (de-AT comma) into --cpus, or an error text. */
export function parseCpus(raw: string): { ok: true; value: number } | { ok: false; error: string } {
  const s = raw.trim().replace(',', '.');
  const err = t('cpusError', { min: formatNumber(CPUS_MIN, 1), max: formatNumber(CPUS_MAX, 0) });
  if (!/^\d+(?:\.\d+)?$/.test(s)) return { ok: false, error: err };
  const n = Number(s);
  if (!Number.isFinite(n) || n < CPUS_MIN || n > CPUS_MAX) return { ok: false, error: err };
  return { ok: true, value: Math.round(n * 100) / 100 };
}

/** Number for an input field: 1.5 -> "1,5". */
export function cpusInput(cpus: number): string {
  return formatNumber(cpus, 2);
}

// ---------------------------------------------------------------------------
// RAM reserve: insufficient_ram

const GIB = 1024 ** 3;

/** Always in GB with at most one decimal: "7,8 GB", "0 GB". */
export function formatGb(bytes: number): string {
  return `${formatNumber(Math.max(0, bytes) / GIB, 1)} GB`;
}

/** "Zu wenig RAM, 1,5 GB frei" with free = max(0, freeBytes - reserveBytes). */
export function insufficientRamText(d: InsufficientRamDetails | undefined): string {
  if (!d) return t('ramShortNone');
  return t('ramShort', { free: formatGb(Math.max(0, d.freeBytes - d.reserveBytes)) });
}

// ---------------------------------------------------------------------------
// Top consumers

/** Which buttons a row of "Wer frisst gerade?" offers. Protected entries: none. */
export function consumerActions(c: Pick<TopConsumer, 'protected' | 'throttled'>): {
  throttle: boolean;
  unthrottle: boolean;
  stop: boolean;
} {
  if (c.protected) return { throttle: false, unthrottle: false, stop: false };
  return { throttle: !c.throttled, unthrottle: !!c.throttled, stop: true };
}

/** Keeps only the entries of one server (ServerSwitch), or all. */
export function consumersOf(res: TopConsumersResponse, serverId?: string): TopConsumersResponse {
  if (!serverId) return res;
  return {
    ...res,
    byCpu: res.byCpu.filter((c) => c.serverId === serverId),
    byRam: res.byRam.filter((c) => c.serverId === serverId),
  };
}

// ---------------------------------------------------------------------------
// Server settings ("Automatik")

const PHASE_STATUS: Record<ThrottlePhase, 'ok' | 'warn' | 'info' | 'off'> = {
  idle: 'ok',
  over: 'warn',
  throttled: 'warn',
  recovering: 'info',
  disabled: 'off',
};

export function phaseStatus(phase: ThrottlePhase): 'ok' | 'warn' | 'info' | 'off' {
  return PHASE_STATUS[phase];
}

/** Status first: "Über der Schwelle seit 23:04 · drosselt nach 2 Min". */
export function phaseText(
  status: ServerThrottleResponse['status'],
  settings: ThrottleSettings,
): string {
  const since = status.since ? t('sinceTime', { time: formatTime(new Date(status.since)) }) : '';
  switch (status.phase) {
    case 'disabled':
      return t('phaseDisabled');
    case 'idle':
      return t('phaseIdle');
    case 'over':
      return t('phaseOver', { since, n: formatNumber(settings.forMinutes, 0) });
    case 'throttled':
      return t('phaseThrottled', { since, n: formatNumber(settings.stopAfterMinutes, 0) });
    case 'recovering':
      return t('phaseRecovering', { since, n: formatNumber(settings.recoverMinutes, 0) });
  }
}

/** "RAM frei 7,8 GB · Reserve 2 GB" or "RAM noch unbekannt". */
export function ramStatusText(status: ServerThrottleResponse['status']): string {
  if (status.freeRamBytes == null) return t('ramUnknown');
  const free = t('ramFree', { free: formatGb(status.freeRamBytes) });
  return status.ramReserveBytes == null
    ? free
    : t('ramReserve', { free, reserve: formatGb(status.ramReserveBytes) });
}

export interface SettingsField {
  key: Exclude<keyof ThrottleSettings, 'enabled'>;
  label: string;
  hint?: string;
}

const FIELD_KEYS: readonly [SettingsField['key'], TKey, TKey][] = [
  ['cpuPct', 'fCpu', 'f50to99'],
  ['ramPct', 'fRam', 'f50to99'],
  ['forMinutes', 'fFor', 'fForHint'],
  ['stopAfterMinutes', 'fStopAfter', 'fStopAfterHint'],
  ['recoverMinutes', 'fRecover', 'fRecoverHint'],
  ['recoverMarginPct', 'fMargin', 'f1to40'],
  ['throttleCpus', 'fThrottleCpus', 'fThrottleCpusHint'],
  ['ramReserveMb', 'fReserve', 'fReserveHint'],
];

/** Labels and hints are read in the current language on every access. */
export const SETTINGS_FIELDS: readonly SettingsField[] = FIELD_KEYS.map(([key, label, hint]) => ({
  key,
  get label() {
    return t(label);
  },
  get hint() {
    return t(hint);
  },
}));

export type SettingsDraft = { enabled: boolean } & Record<SettingsField['key'], string>;

export function settingsDraft(s: ThrottleSettings): SettingsDraft {
  return {
    enabled: s.enabled,
    cpuPct: formatNumber(s.cpuPct, 0),
    ramPct: formatNumber(s.ramPct, 0),
    forMinutes: formatNumber(s.forMinutes, 0),
    stopAfterMinutes: formatNumber(s.stopAfterMinutes, 0),
    recoverMinutes: formatNumber(s.recoverMinutes, 0),
    recoverMarginPct: formatNumber(s.recoverMarginPct, 0),
    throttleCpus: cpusInput(s.throttleCpus),
    ramReserveMb: formatNumber(s.ramReserveMb / 1024, 2),
  };
}

const INT_RANGE: Record<
  Exclude<SettingsField['key'], 'throttleCpus' | 'ramReserveMb'>,
  [number, number]
> = {
  cpuPct: [50, 99],
  ramPct: [50, 99],
  forMinutes: [1, 120],
  stopAfterMinutes: [1, 120],
  recoverMinutes: [1, 120],
  recoverMarginPct: [1, 40],
};

const RESERVE_MAX_GB = 1024;

function parseDecimal(raw: string): number | null {
  const t = raw.trim().replace(',', '.');
  if (!/^\d+(?:\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export type SettingsErrors = Partial<Record<SettingsField['key'], string>>;

export function parseSettings(
  d: SettingsDraft,
): { ok: true; value: ThrottleSettings } | { ok: false; errors: SettingsErrors } {
  const errors: SettingsErrors = {};
  const out: Partial<ThrottleSettings> = { enabled: d.enabled };
  for (const [key, [min, max]] of Object.entries(INT_RANGE) as [
    keyof typeof INT_RANGE,
    [number, number],
  ][]) {
    const n = parseDecimal(d[key]);
    if (n == null || !Number.isInteger(n) || n < min || n > max) {
      errors[key] = t('intRange', { min, max });
    } else out[key] = n;
  }
  const cpus = parseCpus(d.throttleCpus);
  if (cpus.ok) out.throttleCpus = cpus.value;
  else errors.throttleCpus = cpus.error;
  const gb = parseDecimal(d.ramReserveMb);
  if (gb == null || gb > RESERVE_MAX_GB) {
    errors.ramReserveMb = t('reserveRange', { max: formatGrouped(RESERVE_MAX_GB, 0, 0) });
  } else out.ramReserveMb = Math.round(gb * 1024);
  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: out as ThrottleSettings };
}

/** Only the keys that changed (PUT changes only the sent keys). */
export function changedSettings(
  before: ThrottleSettings,
  after: ThrottleSettings,
): ThrottleSettingsPatch {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(after) as (keyof ThrottleSettings)[]) {
    if (after[k] !== before[k]) out[k] = after[k];
  }
  return out as ThrottleSettingsPatch;
}

// ---------------------------------------------------------------------------
// Schedules

const DAY_KEYS: readonly [Weekday, TKey, TKey][] = [
  ['mo', 'dMo', 'dMoLong'],
  ['di', 'dDi', 'dDiLong'],
  ['mi', 'dMi', 'dMiLong'],
  ['do', 'dDo', 'dDoLong'],
  ['fr', 'dFr', 'dFrLong'],
  ['sa', 'dSa', 'dSaLong'],
  ['so', 'dSo', 'dSoLong'],
];

export const WEEKDAYS: readonly { id: Weekday; label: string; long: string }[] = DAY_KEYS.map(
  ([id, label, long]) => ({
    id,
    get label() {
      return t(label);
    },
    get long() {
      return t(long);
    },
  }),
);

export { MAX_SCHEDULE_WINDOWS };

export interface WindowDraft {
  /** Local key for React lists. */
  key: string;
  tier: 'niedrig' | 'normal';
  days: Weekday[];
  from: string;
  to: string;
  mode: 'no_throttle' | 'cpus';
  cpus: string;
}

export type WindowErrors = Partial<Record<'days' | 'from' | 'to' | 'cpus', string>>;

let wk = 0;
function nextKey(): string {
  wk++;
  return `w${wk}`;
}

export function windowDraft(w: ScheduleWindow): WindowDraft {
  return {
    key: nextKey(),
    tier: w.tier,
    days: [...w.days],
    from: w.from,
    to: w.to,
    mode: w.mode,
    cpus: w.cpus != null ? cpusInput(w.cpus) : '2',
  };
}

/** Example from the roadmap: niedrig, Mo–Fr 18:00–23:00, without throttling. */
export function newWindowDraft(): WindowDraft {
  return {
    key: nextKey(),
    tier: 'niedrig',
    days: ['mo', 'di', 'mi', 'do', 'fr'],
    from: '18:00',
    to: '23:00',
    mode: 'no_throttle',
    cpus: '2',
  };
}

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** "8:00" is accepted as "08:00". */
function normTime(raw: string): string {
  const t = raw.trim();
  return /^\d:[0-5]\d$/.test(t) ? `0${t}` : t;
}

const DAY_ORDER = new Map(WEEKDAYS.map((d, i) => [d.id, i]));

export function toggleDay(days: readonly Weekday[], day: Weekday): Weekday[] {
  const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
  return next.sort((a, b) => (DAY_ORDER.get(a) ?? 0) - (DAY_ORDER.get(b) ?? 0));
}

export function parseWindows(
  list: readonly WindowDraft[],
): { ok: true; value: ScheduleWindow[] } | { ok: false; errors: WindowErrors[] } {
  const errors: WindowErrors[] = [];
  const out: ScheduleWindow[] = [];
  let bad = list.length > MAX_SCHEDULE_WINDOWS;
  for (const w of list) {
    const e: WindowErrors = {};
    const from = normTime(w.from);
    const to = normTime(w.to);
    if (!w.days.length) e.days = t('errDays');
    if (!TIME_RE.test(from)) e.from = t('errFrom');
    if (!TIME_RE.test(to)) e.to = t('errTo');
    else if (from === to) e.to = t('errSame');
    let cpus: number | undefined;
    if (w.mode === 'cpus') {
      const c = parseCpus(w.cpus);
      if (c.ok) cpus = c.value;
      else e.cpus = c.error;
    }
    errors.push(e);
    if (Object.keys(e).length) {
      bad = true;
      continue;
    }
    out.push({
      tier: w.tier,
      days: [...w.days],
      from,
      to,
      mode: w.mode,
      ...(cpus !== undefined ? { cpus } : {}),
    });
  }
  return bad ? { ok: false, errors } : { ok: true, value: out };
}

/** "Mo–Fr", "Sa, So", "Mo, Mi–Fr", "täglich". */
export function daysText(days: readonly Weekday[]): string {
  if (days.length === 7) return t('daily');
  const idx = [...days].map((d) => DAY_ORDER.get(d) ?? 0).sort((a, b) => a - b);
  const parts: string[] = [];
  let start = idx[0];
  let prev = idx[0];
  const label = (i: number): string => WEEKDAYS[i]?.label ?? '';
  const flush = (): void => {
    if (start === undefined || prev === undefined) return;
    if (prev - start >= 2) parts.push(`${label(start)}–${label(prev)}`);
    else if (prev > start) parts.push(label(start), label(prev));
    else parts.push(label(start));
  };
  for (const i of idx.slice(1)) {
    if (prev !== undefined && i === prev + 1) {
      prev = i;
      continue;
    }
    flush();
    start = i;
    prev = i;
  }
  flush();
  return parts.join(', ');
}

/** "niedrig Mo–Fr 18:00–23:00 ohne Drosselung" */
export function windowText(w: ScheduleWindow): string {
  const mode =
    w.mode === 'cpus' && w.cpus != null
      ? t(w.cpus === 1 ? 'withCoresOne' : 'withCoresMany', { n: formatNumber(w.cpus, 2) })
      : t('withoutThrottle');
  return `${priorityLabel(w.tier)} ${daysText(w.days)} ${w.from}–${w.to} ${mode}`;
}

// ---------------------------------------------------------------------------
// "Wieder starten" on autostop alerts (key `autostop:<serverId>:<containerName>`)

const AUTOSTOP_RE = /^autostop:([^:]+):(.+)$/;

export function parseAutostopKey(key: string): { serverId: string; name: string } | null {
  const m = AUTOSTOP_RE.exec(key);
  return m?.[1] && m[2] ? { serverId: m[1], name: m[2] } : null;
}

/**
 * What "Wieder starten" starts: the game (clean start, RAM reserve checked) or the
 * container. Null when the container is gone or runs again.
 */
export function autostopTarget(
  key: string,
  containers: readonly Pick<
    ContainerSummary,
    'id' | 'serverId' | 'name' | 'gameId' | 'autoStopped' | 'state'
  >[],
): { kind: 'game' | 'container'; id: string; name: string } | null {
  const ref = parseAutostopKey(key);
  if (!ref) return null;
  const c = containers.find((x) => x.serverId === ref.serverId && x.name === ref.name);
  if (!c || c.state === 'running' || c.state === 'restarting') return null;
  return c.gameId
    ? { kind: 'game', id: c.gameId, name: c.name }
    : { kind: 'container', id: c.id, name: c.name };
}

/**
 * RAM line in "Neuer Gameserver": "8,2 GB RAM frei · davon 4 GB Reserve · empfohlen 6 GB".
 * The reserve (M10) is only named when there is one.
 */
export function suggestRamText(
  freeBytes: number,
  reserveBytes: number | null | undefined,
  recommendedBytes: number,
): string {
  const reserve = reserveBytes ? t('reserveOf', { reserve: formatBytes(reserveBytes) }) : '';
  return t('suggestRam', {
    free: formatBytes(freeBytes),
    reserve,
    rec: formatBytes(recommendedBytes),
  });
}

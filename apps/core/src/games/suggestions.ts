import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import {
  estimateAzureCost,
  recommendAzureSize,
  type GameStatusData,
  type GameSuggestionSkipped,
} from '@hz/shared';
import type { Finding } from '../advisor/rules.js';
import { localTime } from '../calendar.js';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import {
  gamePlayerHours,
  gameSchedules,
  metrics1h,
  servers,
  type GameServerRow,
} from '../db/schema.js';
import { gigabytes } from '../format.js';
import { HttpError } from '../http/errors.js';
import type { GameModsService } from './mods.js';
import type { GameService } from './service.js';
import { friendServerIds } from '../share/friend-servers.js';

/**
 * M24 stage-1 game suggestions: fixed rules over data the core already has (no
 * AI, no key). Each rule either yields suggestions or says why it was skipped
 * (no data yet). Suggestions only point to existing routes (`action`), the web
 * asks for the same confirmation as by hand.
 *
 * Data sources: player hours (M12 statistics, 7 days), the last status poll
 * (players, TPS), the container's RAM use now, the M10 RAM reserve, Modrinth
 * (versions of the installed mods), the hourly server metrics (CPU at play
 * time) and the Azure size table (M22) when the cloud module is on. There is no
 * TPS or GC history in the core, so RAM rules use the current TPS only.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const WINDOW_DAYS = 7;
const GIB = 1024 ** 3;
/** Hours with players the RAM rule needs in 7 days. */
export const MIN_ONLINE_HOURS = 12;
/** Days of statistics the sleep rule needs. */
export const MIN_SLEEP_DAYS = 6;
/** Hours without any player in a row (local time, wrapping) that count as "nachts leer". */
export const QUIET_STRETCH_HOURS = 6;
export const TPS_LOW = 18;
/** Fabric performance mods (Modrinth project ids). */
export const PERFORMANCE_MODS = [
  // Slugs (the core resolves them to the project id when installing).
  { projectId: 'lithium', title: 'Lithium', what: 'schnellere Spiellogik und KI' },
  { projectId: 'ferrite-core', title: 'FerriteCore', what: 'weniger RAM pro Chunk' },
] as const;
const CPU_BUSY = 80;

const decimal = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 });
const money = new Intl.NumberFormat('de-AT', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const eur = (n: number): string => `${money.format(n)} €`;
const hh = (h: number): string => `${String(h).padStart(2, '0')}:00`;

type Skipped = GameSuggestionSkipped;

/** Findings of one game for the advisor, plus the rules that could not run. */
export interface GameFindings {
  findings: Finding[];
  skipped: Skipped[];
}

function parse<T>(json: string | null): T | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

const gb = (mem: string): number | null => {
  const m = /^(\d{1,3})G$/.exec(mem);
  return m ? Number(m[1]) : null;
};

/** Expected RAM need in GB from the template minimum and the player peak. */
export function neededRamGb(minGb: number, peakPlayers: number): number {
  return Math.ceil(minGb + 0.5 * Math.max(0, peakPlayers - 2));
}

/** `a` newer than `b` (dotted numbers). */
export function newerVersion(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

interface HourStats {
  /** Number of hour buckets in the window (game online and polled). */
  onlineHours: number;
  /** Hours (UTC bucket start) with at least one player. */
  playedHours: number[];
  peak: number;
  /** Per local hour of day: average players over the window, and whether anyone ever played. */
  byHour: { avg: number; ever: boolean }[];
  firstTs: number | null;
}

export class GameSuggestionService {
  constructor(
    private readonly deps: {
      db: Db;
      now: Clock;
      games: GameService;
      mods: GameModsService;
      /** M22 cloud module on: Azure sizes and costs may be shown. */
      cloudEnabled: () => boolean;
    },
  ) {}

  private hourStats(gameId: string): HourStats {
    const from = this.deps.now() - WINDOW_DAYS * DAY_MS;
    const rows = this.deps.db
      .select()
      .from(gamePlayerHours)
      .where(and(eq(gamePlayerHours.gameId, gameId), gte(gamePlayerHours.hourTs, from)))
      .all();
    const byHour = Array.from({ length: 24 }, () => ({ sum: 0, ever: false }));
    let peak = 0;
    let firstTs: number | null = null;
    const playedHours: number[] = [];
    for (const r of rows) {
      const h = localTime(r.hourTs).hour;
      const slot = byHour[h];
      if (slot && r.samples > 0) slot.sum += r.playersSum / r.samples;
      if (slot && r.peak > 0) slot.ever = true;
      if (r.peak > 0) playedHours.push(r.hourTs);
      peak = Math.max(peak, r.peak);
      firstTs = firstTs === null ? r.hourTs : Math.min(firstTs, r.hourTs);
    }
    return {
      onlineHours: rows.length,
      playedHours,
      peak,
      byHour: byHour.map((b) => ({ avg: b.sum / WINDOW_DAYS, ever: b.ever })),
      firstTs,
    };
  }

  /** Common fields of a finding of this game (cause = rule + key). */
  private base(row: GameServerRow, ruleId: string, key: string) {
    return {
      ruleId,
      key,
      serverId: row.serverId,
      serverName: this.deps.games.summary(row.id)?.serverName ?? null,
      target: { kind: 'game' as const, id: row.id, name: row.name },
      action: null,
    };
  }

  async list(gameId: string): Promise<GameFindings> {
    const row = this.deps.games.row(gameId);
    if (!row) throw new HttpError(404, 'not_found');
    const out: Finding[] = [];
    const skipped: Skipped[] = [];
    const stats = this.hourStats(gameId);
    const ram = this.ramRule(row, stats, out, skipped);
    this.sleepRule(row, stats, out, skipped);
    this.scheduleRule(row, stats, out, skipped);
    await this.versionRule(row, out, skipped);
    this.modsRule(row, stats, out, skipped);
    this.hostRule(row, stats, ram.blocked, out, skipped);
    return { findings: out.slice(0, 30), skipped: skipped.slice(0, 10) };
  }

  // ---- RAM -------------------------------------------------------------------------------

  private ramRule(
    row: GameServerRow,
    stats: HourStats,
    out: Finding[],
    skipped: Skipped[],
  ): { blocked: boolean } {
    const t = this.deps.games.templates.get(row.templateId)?.template;
    const field = t?.fields.find((f) => f.key === 'MEMORY');
    if (!t || field?.type !== 'select') {
      skipped.push({ rule: 'ram', reason: 'Vorlage ohne RAM-Auswahl' });
      return { blocked: false };
    }
    if (stats.onlineHours < MIN_ONLINE_HOURS) {
      skipped.push({
        rule: 'ram',
        reason: `Zu wenig Statistik (${stats.onlineHours} von ${MIN_ONLINE_HOURS} Stunden online in 7 Tagen)`,
      });
      return { blocked: false };
    }
    const options = field.options
      .map((o) => ({ o, g: gb(o) }))
      .filter((x): x is { o: string; g: number } => x.g !== null)
      .sort((a, b) => a.g - b.g);
    const limit = this.deps.games.ramLimitOf(row);
    const curGb = limit === null ? null : limit / GIB;
    const minGb = gb(t.ram.min) ?? options[0]?.g ?? 1;
    if (curGb === null || options.length === 0) {
      skipped.push({ rule: 'ram', reason: 'RAM-Grenze unbekannt' });
      return { blocked: false };
    }
    const need = neededRamGb(minGb, stats.peak);
    const st = parse<GameStatusData>(row.statusJson);
    const tps = st?.online ? st.tps : null;
    const onlineNow = st?.online ? (st.players?.online ?? 0) : 0;
    const usage = this.deps.games.containerUsage(row);
    const usedGb = usage.running && usage.memBytes !== null ? usage.memBytes / GIB : null;
    const evidence = [
      `Spitze in 7 Tagen: ${stats.peak} Spieler`,
      `Belegt: ${decimal.format(curGb)} GB (Grenze)`,
      ...(usedGb !== null ? [`Genutzt jetzt: ${gigabytes(usage.memBytes ?? 0)}`] : []),
      ...(tps !== null ? [`TPS jetzt: ${decimal.format(tps)} bei ${onlineNow} Spielern`] : []),
      `Schätzung für ${stats.peak} Spieler: ${need} GB`,
    ];

    const lowTps = tps !== null && tps < TPS_LOW && onlineNow >= 1;
    const full = usedGb !== null && usedGb > curGb * 0.9;
    if (lowTps || full || need > curGb) {
      const next = options.find((x) => x.g > curGb && x.g >= Math.min(need, curGb + 1));
      if (!next) return { blocked: false };
      const fits = this.deps.games.ramFits(row, (next.g - curGb) * GIB);
      if (fits.kind === 'insufficient') {
        const left = Math.max(0, fits.details.freeBytes - fits.details.reserveBytes);
        out.push({
          ...this.base(row, 'game.ram.up', row.id),
          area: 'game',
          severity: 'warn',
          title: `Mehr RAM nötig, aber auf dem Server ist kein Platz`,
          why: `${lowTps ? `TPS fällt bei ${onlineNow} Spielern` : 'Der RAM ist fast voll'}. ${next.o} wären besser, aber nach der Reserve für wichtige Container sind nur ${gigabytes(left)} frei. Ein Umzug auf einen anderen Server hilft.`,
          evidence: [...evidence, `Frei nach Reserve: ${gigabytes(left)}`],
        });
        return { blocked: true };
      }
      out.push({
        ...this.base(row, 'game.ram.up', row.id),
        area: 'game',
        severity: 'warn',
        title: lowTps
          ? `TPS fällt bei ${onlineNow} Spielern, auf ${next.g} GB erhöhen`
          : `Auf ${next.g} GB RAM erhöhen`,
        why: `${full ? 'Der Container nutzt über 90 % seiner Grenze. ' : ''}${lowTps ? `Bei weniger als ${TPS_LOW} TPS ruckelt das Spiel. ` : ''}Für bis zu ${stats.peak} Spieler rechnet die Zentrale mit ${need} GB. Die RAM-Reserve für wichtige Container bleibt frei. Der Server startet dafür neu.`,
        evidence,
        action: { type: 'game.setRam' as const, params: { gameId: row.id, memory: next.o } },
      });
      return { blocked: false };
    }
    const target = options.find((x) => x.g >= need);
    const tpsOk = tps === null || tps >= 19.5;
    const lowUse = usedGb === null || usedGb < curGb * 0.6;
    if (target && curGb - target.g >= 2 && tpsOk && lowUse) {
      out.push({
        ...this.base(row, 'game.ram.down', row.id),
        area: 'game',
        severity: 'info',
        title: `${target.g} GB reichen, ${decimal.format(curGb)} GB belegt`,
        why: `In 7 Tagen waren höchstens ${stats.peak} Spieler gleichzeitig online. Dafür rechnet die Zentrale mit ${need} GB. Weniger RAM gibt ${decimal.format(curGb - target.g)} GB für andere Dienste frei. Der Server startet dafür neu.`,
        evidence,
        action: { type: 'game.setRam' as const, params: { gameId: row.id, memory: target.o } },
      });
    }
    return { blocked: false };
  }

  // ---- sleep and schedule ------------------------------------------------------------

  private enoughHistory(row: GameServerRow, stats: HourStats): boolean {
    const since = Math.max(row.createdAt, stats.firstTs ?? this.deps.now());
    return this.deps.now() - since >= MIN_SLEEP_DAYS * DAY_MS;
  }

  /** Longest stretch of local hours (wrapping at midnight) in which nobody ever played. */
  private quietStretch(stats: HourStats): { start: number; length: number } {
    let best = { start: 0, length: 0 };
    if (stats.byHour.every((h) => !h.ever)) return { start: 0, length: 24 };
    for (let s = 0; s < 24; s++) {
      if (stats.byHour[s]?.ever || !stats.byHour[(s + 23) % 24]?.ever) continue;
      let len = 0;
      while (len < 24 && !stats.byHour[(s + len) % 24]?.ever) len++;
      if (len > best.length) best = { start: s, length: len };
    }
    return best;
  }

  private sleepRule(
    row: GameServerRow,
    stats: HourStats,
    out: Finding[],
    skipped: Skipped[],
  ): void {
    if (!this.enoughHistory(row, stats)) {
      skipped.push({ rule: 'sleep', reason: `Zu wenig Statistik (unter ${MIN_SLEEP_DAYS} Tagen)` });
      return;
    }
    const quiet = this.quietStretch(stats);
    if (quiet.length < QUIET_STRETCH_HOURS) return;
    const range = `${hh(quiet.start)}–${hh((quiet.start + quiet.length) % 24)}`;
    const evidence = [
      `Kein Spieler in 7 Tagen zwischen ${range}`,
      `Stunden mit Spielern in 7 Tagen: ${stats.playedHours.length}`,
      `Schlafmodus jetzt: ${row.autoStopMinutes === 0 ? 'aus' : `nach ${row.autoStopMinutes} Min`}`,
    ];
    if (row.autoStopMinutes === 0) {
      out.push({
        ...this.base(row, 'game.sleep.on', row.id),
        area: 'game',
        severity: 'info',
        title: 'Schlafmodus einschalten',
        why: `Zwischen ${range} war in 7 Tagen nie jemand online. Mit Schlafmodus stoppt der Server nach 15 Minuten ohne Spieler und gibt RAM und CPU frei. Der erste Spieler weckt ihn wieder.`,
        evidence,
        action: { type: 'game.setSleep' as const, params: { gameId: row.id, autoStopMinutes: 15 } },
      });
    } else if (row.autoStopMinutes > 5) {
      out.push({
        ...this.base(row, 'game.sleep.shorter', row.id),
        area: 'game',
        severity: 'info',
        title: `Schlaf nach 5 statt ${row.autoStopMinutes} Min`,
        why: `Zwischen ${range} war in 7 Tagen nie jemand online. Der Server kann früher schlafen gehen, der erste Spieler weckt ihn wieder.`,
        evidence,
        action: { type: 'game.setSleep' as const, params: { gameId: row.id, autoStopMinutes: 5 } },
      });
    }
  }

  private scheduleRule(
    row: GameServerRow,
    stats: HourStats,
    out: Finding[],
    skipped: Skipped[],
  ): void {
    if (!this.enoughHistory(row, stats)) {
      skipped.push({
        rule: 'schedule',
        reason: `Zu wenig Statistik (unter ${MIN_SLEEP_DAYS} Tagen)`,
      });
      return;
    }
    const has = this.deps.db
      .select({ id: gameSchedules.id })
      .from(gameSchedules)
      .where(eq(gameSchedules.gameId, row.id))
      .limit(1)
      .get();
    if (has) return;
    // Emptiest hour; ties go to the hour closest to 04:00.
    let best = 4;
    for (let h = 0; h < 24; h++) {
      const a = stats.byHour[h]?.avg ?? 0;
      const b = stats.byHour[best]?.avg ?? 0;
      const dist = (x: number): number => Math.min(Math.abs(x - 4), 24 - Math.abs(x - 4));
      if (a < b || (a === b && dist(h) < dist(best))) best = h;
    }
    out.push({
      ...this.base(row, 'game.schedule', row.id),
      area: 'game',
      severity: 'info',
      title: `Neustart und Backup um ${hh(best)} planen`,
      why: `Um ${hh(best)} sind im Schnitt die wenigsten Spieler online. Ein täglicher Neustart mit Backup in dieser Stunde stört am wenigsten. Anlegen unter „Zeitplan“.`,
      evidence: [
        `Im Schnitt um ${hh(best)}: ${decimal.format(stats.byHour[best]?.avg ?? 0)} Spieler`,
        'Noch kein Zeitplan angelegt',
      ],
    });
  }

  // ---- version and mods ------------------------------------------------------------------

  private async versionRule(row: GameServerRow, out: Finding[], skipped: Skipped[]): Promise<void> {
    const t = this.deps.games.templates.get(row.templateId)?.template;
    if (!t?.mods) return;
    const target = this.deps.mods.targetOf(row);
    const raw = this.deps.games.fieldValuesOf(row)[t.mods.versionField];
    if (typeof raw !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(raw)) {
      // LATEST/SNAPSHOT: the image takes the newest version by itself.
      if (target === null) skipped.push({ rule: 'version', reason: 'Kein Mod-Loader (Vanilla)' });
      return;
    }
    let latest: string | null;
    try {
      latest = await this.deps.mods.latestRelease();
    } catch {
      skipped.push({ rule: 'version', reason: 'Modrinth nicht erreichbar' });
      return;
    }
    if (latest === null || !newerVersion(latest, raw)) return;
    const installed = target ? this.deps.mods.installedProjects(row.id) : [];
    const missing: string[] = [];
    try {
      for (const m of installed.slice(0, 30)) {
        if (!(await this.deps.mods.hasVersionFor(m.projectId, target?.loader ?? '', latest))) {
          missing.push(m.title);
        }
      }
    } catch {
      skipped.push({ rule: 'version', reason: 'Modrinth nicht erreichbar' });
      return;
    }
    const evidence = [
      `Jetzt: ${raw}, neu: ${latest}`,
      `Mods mit Version für ${latest}: ${installed.length - missing.length} von ${installed.length}`,
    ];
    if (missing.length > 0) {
      out.push({
        ...this.base(row, 'game.mods.outdated', row.id),
        area: 'game',
        severity: 'info',
        title: `${missing.length} Mods noch ohne Version für ${latest}`,
        why: `Minecraft ${latest} ist da, aber ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''} gibt es dafür noch nicht. Mit dem Update wartest du besser, sonst starten diese Mods nicht.`,
        evidence,
      });
      return;
    }
    out.push({
      ...this.base(row, 'game.version', row.id),
      area: 'game',
      severity: 'info',
      title: `Minecraft ${latest} ist verfügbar`,
      why: `${installed.length > 0 ? `Alle ${installed.length} installierten Mods haben eine Version für ${latest}. ` : ''}Ein Update lässt sich nicht zurückdrehen: Vorher ein Backup machen, dann unter „Einstellungen“ die Version ändern.`,
      evidence,
    });
  }

  private modsRule(row: GameServerRow, stats: HourStats, out: Finding[], skipped: Skipped[]): void {
    const t = this.deps.games.templates.get(row.templateId)?.template;
    if (!t?.mods) return;
    const target = this.deps.mods.targetOf(row);
    if (target === null) {
      const type = this.deps.games.fieldValuesOf(row)[t.mods.typeField];
      if (type === 'VANILLA' && stats.peak >= 4) {
        out.push({
          ...this.base(row, 'game.loader.paper', row.id),
          area: 'game',
          severity: 'info',
          title: 'Paper statt Vanilla für mehr Leistung',
          why: `Bei ${stats.peak} Spielern gleichzeitig läuft Paper deutlich ruhiger als Vanilla und bringt die Optimierungen schon mit. Vorher ein Backup machen, dann den Server-Typ unter „Einstellungen“ ändern.`,
          evidence: [`Spitze in 7 Tagen: ${stats.peak} Spieler`, 'Server-Typ: VANILLA'],
        });
      }
      return;
    }
    // Paper has the optimizations built in; plugins are not suggested.
    if (target.kind !== 'mods') return;
    if (target.version === null) {
      skipped.push({ rule: 'mods', reason: 'Spielversion unbekannt' });
      return;
    }
    // Installed mods are stored by id and title; the slug is matched by title.
    const have = new Set(
      this.deps.mods.installedProjects(row.id).map((m) => m.title.toLowerCase()),
    );
    for (const m of PERFORMANCE_MODS) {
      if (have.has(m.title.toLowerCase())) continue;
      out.push({
        ...this.base(row, 'game.mods.perf', `${row.id}:${m.projectId}`),
        area: 'game',
        severity: 'info',
        title: `${m.title} installieren`,
        why: `${m.title} ist ein Leistungs-Mod für Fabric (${m.what}) und ändert das Spiel nicht. Wirkt nach dem nächsten Neustart.`,
        evidence: [`Loader: Fabric ${target.version}`, `${m.title} ist nicht installiert`],
        action: {
          type: 'game.installMod' as const,
          params: { gameId: row.id, projectId: m.projectId, title: m.title },
        },
      });
    }
  }

  // ---- host ------------------------------------------------------------------------------

  /** Average CPU % of a server in the given hours (hourly metrics), null without data. */
  private cpuAt(serverId: string, hours: number[]): number | null {
    if (hours.length === 0) return null;
    const rows = this.deps.db
      .select({ cpu: metrics1h.cpu })
      .from(metrics1h)
      .where(and(eq(metrics1h.serverId, serverId), inArray(metrics1h.ts, hours.slice(-200))))
      .all();
    if (rows.length === 0) return null;
    return rows.reduce((a, r) => a + r.cpu, 0) / rows.length;
  }

  private hostRule(
    row: GameServerRow,
    stats: HourStats,
    ramBlocked: boolean,
    out: Finding[],
    skipped: Skipped[],
  ): void {
    if (stats.playedHours.length === 0) {
      skipped.push({ rule: 'host', reason: 'Noch keine Spielzeit in 7 Tagen' });
      return;
    }
    const cpu = this.cpuAt(row.serverId, stats.playedHours);
    const busy = cpu !== null && cpu >= CPU_BUSY;
    if (!busy && !ramBlocked) return;
    const limit = this.deps.games.ramLimitOf(row) ?? 0;
    const here = this.deps.db
      .select({ name: servers.name })
      .from(servers)
      .where(eq(servers.id, row.serverId))
      .get();
    const evidence: string[] = [];
    if (cpu !== null) {
      evidence.push(`${here?.name ?? 'Server'}: CPU ${Math.round(cpu)} % zur Spielzeit`);
    }
    let best: { id: string; name: string; free: number; cpu: number | null } | null = null;
    const friendOwned = friendServerIds(this.deps.db);
    const others = this.deps.db
      .select({ id: servers.id, name: servers.name })
      .from(servers)
      .orderBy(desc(servers.name))
      .all()
      // M45: a friend's server is never suggested as a move target.
      .filter((s) => s.id !== row.serverId && !friendOwned.has(s.id));
    for (const s of others) {
      try {
        this.deps.games.checkArch(row.templateId, s.id);
      } catch {
        continue;
      }
      if (!this.deps.games.serverOnline(s.id)) continue;
      if (this.deps.games.ramFits(row, limit, s.id).kind !== 'fits') continue;
      let free: number | null;
      try {
        const sug = this.deps.games.suggest(row.templateId, s.id);
        free =
          sug.freeRamBytes === null ? null : sug.freeRamBytes - (sug.ramReserveBytes ?? 0) - limit;
      } catch {
        continue;
      }
      if (free === null || free < 0) continue;
      const c = this.cpuAt(s.id, stats.playedHours);
      if (c !== null && c >= CPU_BUSY - 20) continue;
      if (!best || free > best.free) best = { id: s.id, name: s.name, free, cpu: c };
    }
    if (best) {
      evidence.push(
        `${best.name}: ${gigabytes(best.free)} frei nach Umzug${best.cpu !== null ? `, CPU ${Math.round(best.cpu)} % zur Spielzeit` : ''}`,
      );
    }
    const playedPerMonth = Math.round((stats.playedHours.length * 30) / WINDOW_DAYS);
    if (this.deps.cloudEnabled()) {
      const size = recommendAzureSize(Math.ceil(limit / GIB));
      if (size) {
        const cost = estimateAzureCost({
          computeEurPerHour: size.eurPerHour,
          diskType: 'StandardSSD_LRS',
          diskGb: 64,
          publicIp: true,
          source: 'estimate',
        });
        const month = cost.sleepingEurPerMonth + cost.runningEurPerHour * playedPerMonth;
        evidence.push(
          `Azure ${size.size}: ca. ${eur(month)} im Monat bei ${playedPerMonth} Std Spielzeit (Schlaf: ${eur(cost.sleepingEurPerMonth)})`,
        );
      }
    }
    const reason = ramBlocked
      ? 'Auf dem jetzigen Server ist nach der Reserve kein RAM für mehr Leistung frei.'
      : `Zur Spielzeit ist die CPU im Schnitt zu ${Math.round(cpu ?? 0)} % ausgelastet.`;
    out.push({
      ...this.base(row, 'game.host', row.id),
      area: 'game',
      severity: 'warn',
      title: best ? `Auf ${best.name} umziehen` : 'Anderen Server für das Spiel suchen',
      why: `${reason} ${best ? `${best.name} hat genug RAM frei und ist zur Spielzeit ruhiger. Der Umzug nimmt Welt und Einstellungen mit.` : 'Kein eigener Server hat gerade genug RAM frei.'}`,
      evidence,
      ...(best
        ? { action: { type: 'game.move' as const, params: { gameId: row.id, serverId: best.id } } }
        : {}),
    });
  }
}

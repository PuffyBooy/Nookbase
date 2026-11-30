import {
  MODULES,
  PROBLEM_KIND_RANK,
  PROBLEMS_MAX,
  type Alert,
  type CheckSummary,
  type ContainerSummary,
  type ModuleId,
  type Problem,
  type ProblemsResponse,
  type ServerSummary,
} from '@hz/shared';
import { exitCodeHint } from '../ai/explain.js';

/**
 * M39 "Was ist kaputt?" (docs/M39-KOMFORT-PLAN.md). Pure: collects the current problems
 * from data the core already has, explains each with fixed rules and links to the page
 * where the next step happens. Never calls the AI: "Warum?" (and the AI on top, module
 * ai, with its "Was geht raus?" preview) stays on the alert routes of M24.
 */

export interface BackupFailure {
  gameId: string;
  gameName: string;
  serverId: string | null;
  at: number;
}

export interface ProblemsInput {
  now: number;
  servers: ServerSummary[];
  containers: ContainerSummary[];
  checks: CheckSummary[];
  /** Active alerts (open or acked). */
  alerts: Alert[];
  /** Game backups that failed and did not succeed since (empty while module games is off). */
  backupFailures: BackupFailure[];
  ai: boolean;
  /** Module switch: alerts of switched-off modules are left out. */
  moduleOn: (id: ModuleId) => boolean;
  serverId?: string | undefined;
}

/** Alert sources and key prefixes that belong to an optional module. */
const SOURCE_MODULE: Partial<Record<Alert['source'], ModuleId>> = {
  github: 'github',
  ha: 'homeassistant',
  game: 'games',
};
const PREFIX_MODULE: Record<string, ModuleId> = {
  deploy: 'github',
  github: 'github',
  repository: 'github',
  ha: 'homeassistant',
  game: 'games',
  door: 'door',
  task: 'tasks',
};
const MODULE_IDS = new Set<string>(MODULES);

/** The optional module an alert belongs to (by source, then key prefix), else null. */
export function moduleOfAlert(a: Pick<Alert, 'source' | 'key'>): ModuleId | null {
  const bySource = SOURCE_MODULE[a.source];
  if (bySource) return bySource;
  const [prefix, second] = a.key.split(':');
  if (!prefix) return null;
  if (prefix === 'integration' && second && MODULE_IDS.has(second)) return second as ModuleId;
  if (PREFIX_MODULE[prefix]) return PREFIX_MODULE[prefix];
  return MODULE_IDS.has(prefix) ? (prefix as ModuleId) : null;
}

const DAY_MS = 24 * 60 * 60_000;
/** SSL warns below 14 days (like the check status), crit below 3. */
const SSL_WARN_DAYS = 14;
const SSL_CRIT_DAYS = 3;
const DOMAIN_WARN_DAYS = 30;

const intFmt = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 0 });

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
const parse = (s: string | null): number | null => {
  if (s === null) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function days(ms: number): string {
  const d = Math.max(0, Math.floor(ms / DAY_MS));
  return d === 1 ? '1 Tag' : `${intFmt.format(d)} Tagen`;
}

type Draft = Omit<Problem, 'alertId'> & { alertId?: string | null };

function serverProblems(s: ServerSummary): Draft[] {
  if (s.status === 'off') return [];
  const out: Draft[] = [];
  const base = { serverId: s.id, serverName: s.name, href: `/servers/${s.id}` };
  const offline = s.reasons.find((r) => r.code === 'offline' || r.code === 'never_seen');
  if (offline) {
    out.push({
      ...base,
      id: `server:${s.id}:offline`,
      kind: 'server_offline',
      level: 'crit',
      title: `${s.name} offline`,
      why: `${offline.text}. Der Agent meldet sich nicht mehr bei der Zentrale. Meist ist der Server aus, ohne Netz oder nicht mehr im Tailnet.`,
      nextStep:
        'Strom, Netzwerk und Tailscale prüfen. Läuft der Server, den Agent-Container neu starten.',
      hrefLabel: 'Server ansehen',
      since: s.lastSeen,
    });
  }
  const disk = s.reasons.find((r) => r.code === 'disk_crit' || r.code === 'disk_warn');
  if (disk) {
    out.push({
      ...base,
      id: `server:${s.id}:disk`,
      kind: 'disk',
      level: disk.level,
      title: `Platte auf ${s.name} fast voll`,
      why: `${disk.text}. Ist die Platte voll, können Container nicht mehr schreiben, Datenbanken und Updates schlagen fehl.`,
      nextStep: 'Aufräumen: ungenutzte Images, freie Volumes und alte Logs entfernen.',
      href: `/cleanup?server=${s.id}`,
      hrefLabel: 'Aufräumen',
      since: null,
    });
  }
  const ram = s.reasons.find((r) => r.code === 'ram_crit' || r.code === 'ram_warn');
  if (ram) {
    out.push({
      ...base,
      id: `server:${s.id}:ram`,
      kind: 'ram',
      level: ram.level,
      title: `RAM auf ${s.name} knapp`,
      why: `${ram.text}. Bei vollem Speicher beendet der Kernel Prozesse (OOM-Kill).`,
      nextStep:
        '„Wer frisst gerade?“ auf der Serverseite ansehen und den größten Verbraucher drosseln oder stoppen.',
      hrefLabel: 'Server ansehen',
      since: null,
    });
  }
  return out;
}

function containerProblem(c: ContainerSummary): Draft | null {
  const base = {
    id: `container:${c.serverId}:${c.name}`,
    serverId: c.serverId,
    serverName: c.serverName,
    href: `/containers/${c.id}/logs`,
    hrefLabel: 'Logs ansehen',
    since: c.startedAt,
  };
  if (c.health === 'unhealthy') {
    return {
      ...base,
      kind: 'container_unhealthy',
      level: 'crit',
      title: `${c.name} ungesund`,
      why: 'Der Healthcheck des Containers schlägt fehl: das Programm läuft, antwortet aber nicht wie erwartet.',
      nextStep: 'Logs ansehen; hilft nichts, den Container neu starten.',
    };
  }
  if (c.state === 'restarting') {
    const n = c.restartCount ?? 0;
    return {
      ...base,
      kind: 'container_restarting',
      level: 'warn',
      title: `${c.name} startet immer wieder neu`,
      why: `Der Container stürzt nach dem Start ab und Docker startet ihn erneut${n > 0 ? ` (${intFmt.format(n)} Neustarts)` : ''}. Meist fehlt eine Einstellung oder eine Abhängigkeit.`,
      nextStep: 'Die letzten Zeilen der Logs zeigen meist den Grund.',
    };
  }
  if ((c.state === 'exited' || c.state === 'dead') && c.status === 'crit') {
    const hint = c.exitCode !== null ? exitCodeHint(c.exitCode) : null;
    return {
      ...base,
      kind: 'container_exited',
      level: 'crit',
      title: `${c.name} beendet`,
      why: hint ? `${hint.cause}. ${hint.text}` : 'Der Container ist mit einem Fehler beendet.',
      nextStep: 'Logs ansehen, Ursache beheben und den Container wieder starten.',
    };
  }
  return null;
}

function checkProblems(c: CheckSummary, now: number): Draft[] {
  const out: Draft[] = [];
  const serverId = c.def.serverId ?? null;
  const base = {
    serverId,
    serverName: null,
    href: `/websites/${c.id}`,
    hrefLabel: 'Website ansehen',
  };
  // Down only after 2 failures in a row: a crit status alone can be a certificate (< 3 days).
  if (c.consecutiveFailures >= 2) {
    out.push({
      ...base,
      id: `check:${c.id}:down`,
      kind: 'check_down',
      level: 'crit',
      title: `${c.def.name} nicht erreichbar`,
      why: `${c.reason ?? 'Keine gültige Antwort'} (${intFmt.format(c.consecutiveFailures)} Fehlschläge in Folge).`,
      nextStep:
        'Läuft der Dienst dahinter? Container und Server prüfen, dann die Prüfung neu starten.',
      since: null,
    });
  }
  const ssl = parse(c.sslExpiresAt);
  if (ssl !== null && ssl - now < SSL_WARN_DAYS * DAY_MS) {
    const left = ssl - now;
    out.push({
      ...base,
      id: `check:${c.id}:ssl`,
      kind: 'cert',
      level: left < SSL_CRIT_DAYS * DAY_MS ? 'crit' : 'warn',
      title: `Zertifikat von ${c.def.name} läuft ab`,
      why:
        left <= 0
          ? 'Das SSL-Zertifikat ist abgelaufen. Browser zeigen eine Warnung.'
          : `Das SSL-Zertifikat läuft in ${days(left)} ab. Die automatische Verlängerung hat offenbar nicht gegriffen.`,
      nextStep:
        'Verlängerung im Reverse-Proxy (z. B. Caddy, Traefik) prüfen und dessen Logs ansehen.',
      since: null,
    });
  }
  const domain = parse(c.domainExpiresAt);
  if (domain !== null && domain - now < DOMAIN_WARN_DAYS * DAY_MS) {
    const left = domain - now;
    out.push({
      ...base,
      id: `check:${c.id}:domain`,
      kind: 'cert',
      level: left <= 0 ? 'crit' : 'warn',
      title: `Domain von ${c.def.name} läuft ab`,
      why:
        left <= 0
          ? 'Die Domain ist abgelaufen.'
          : `Die Domain läuft in ${days(left)} ab. Ohne Verlängerung ist die Seite danach weg.`,
      nextStep: 'Beim Domain-Anbieter die Verlängerung prüfen.',
      since: null,
    });
  }
  return out;
}

/** Where an alert without an own rule is fixed (by its key prefix). */
function alertHref(a: Alert): { href: string; label: string } {
  const [prefix, id] = a.key.split(':');
  const safe = id && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : null;
  if (prefix === 'task') return { href: '/automation', label: 'Automatik öffnen' };
  if (prefix === 'game' && safe) return { href: `/games/${safe}`, label: 'Gameserver ansehen' };
  if (prefix === 'check' && safe) return { href: `/websites/${safe}`, label: 'Website ansehen' };
  if (a.serverId) return { href: `/servers/${a.serverId}`, label: 'Server ansehen' };
  return { href: '/alerts', label: 'Meldungen öffnen' };
}

function backupProblem(b: BackupFailure, serverName: string | null): Draft {
  return {
    id: `game:${b.gameId}:backup`,
    kind: 'backup_failed',
    level: 'warn',
    title: `Backup von ${b.gameName} fehlgeschlagen`,
    serverId: b.serverId,
    serverName,
    why: 'Das letzte Backup ist fehlgeschlagen und seither gab es kein erfolgreiches. Meist ist die Platte voll oder der Gameserver war nicht erreichbar.',
    nextStep: 'Platz auf dem Server prüfen und das Backup auf der Gameserver-Seite neu starten.',
    href: `/games/${b.gameId}`,
    hrefLabel: 'Gameserver ansehen',
    since: iso(b.at),
  };
}

export function rankProblems(list: Problem[]): Problem[] {
  return [...list].sort((a, b) => {
    if (a.level !== b.level) return a.level === 'crit' ? -1 : 1;
    const k = PROBLEM_KIND_RANK[a.kind] - PROBLEM_KIND_RANK[b.kind];
    if (k !== 0) return k;
    const ta = parse(a.since) ?? Number.POSITIVE_INFINITY;
    const tb = parse(b.since) ?? Number.POSITIVE_INFINITY;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function buildProblems(input: ProblemsInput): ProblemsResponse {
  const names = new Map(input.servers.map((s) => [s.id, s.name]));
  const drafts: Draft[] = [
    ...input.servers.flatMap(serverProblems),
    ...input.containers.flatMap((c) => containerProblem(c) ?? []),
    ...input.checks.flatMap((c) => checkProblems(c, input.now)),
    ...input.backupFailures.map((b) =>
      backupProblem(b, b.serverId ? (names.get(b.serverId) ?? null) : null),
    ),
  ];
  const byId = new Map<string, Draft>();
  for (const d of drafts) if (!byId.has(d.id)) byId.set(d.id, d);

  for (const a of input.alerts) {
    if (a.level !== 'warn' && a.level !== 'crit') continue;
    if (a.state === 'resolved') continue;
    const mod = moduleOfAlert(a);
    if (mod && !input.moduleOn(mod)) continue;
    const seen = byId.get(a.key);
    if (seen) {
      seen.alertId = a.id;
      seen.since ??= a.openedAt;
      continue;
    }
    const link = alertHref(a);
    byId.set(a.key, {
      id: a.key,
      kind: 'alert',
      level: a.level,
      title: clip(a.title, 200),
      serverId: a.serverId,
      serverName: a.serverId ? (names.get(a.serverId) ?? null) : null,
      why: clip(a.body, 600),
      nextStep: '„Warum?“ zeigt mögliche Ursachen und den nächsten Schritt.',
      href: link.href,
      hrefLabel: link.label,
      alertId: a.id,
      since: a.openedAt,
    });
  }

  let list: Problem[] = [...byId.values()].map((d) => ({
    ...d,
    serverName: d.serverName ?? (d.serverId ? (names.get(d.serverId) ?? null) : null),
    alertId: d.alertId ?? null,
  }));
  if (input.serverId) list = list.filter((p) => p.serverId === input.serverId);
  const ranked = rankProblems(list);
  return {
    problems: ranked.slice(0, PROBLEMS_MAX),
    counts: {
      crit: ranked.filter((p) => p.level === 'crit').length,
      warn: ranked.filter((p) => p.level === 'warn').length,
    },
    ai: input.ai,
    checkedAt: new Date(input.now).toISOString(),
  };
}

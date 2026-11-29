import type {
  ListeningPort,
  PortMapping,
  SuggestionAction,
  SuggestionArea,
  SuggestionSeverity,
  SuggestionTarget,
} from '@hz/shared';
import { percent } from '../format.js';

/**
 * Stage-1 rules (docs/M24-KI-PLAN.md, WP Regeln): fixed, testable, no AI, no key.
 * Every rule is a pure function from AdvisorInput to findings. A finding's
 * (ruleId, key) is its cause: the same cause gives one suggestion with a stable
 * id, and it disappears by itself as soon as no rule reports it any more.
 *
 * Other slices register more rules (game RAM/sleep from statistics, stack
 * revisions, setup blueprints) with `ADVISOR_RULES.push(...)` or by passing their
 * own list to AdvisorService.
 */

const DAY = 86_400_000;

export interface AdvisorContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  health: string;
  /** null = no limit, undefined = unknown (older agent). */
  cpuLimit: number | null | undefined;
  /** hz.role core/agent/updater: never a target. */
  protected: boolean;
  gameId: string | null;
  ports: PortMapping[];
}

export interface AdvisorServer {
  id: string;
  name: string;
  online: boolean;
  cpuCores: number | null;
  ramPct: number | null;
  /** Hourly RAM means (percent) of the last 7 days. */
  ramHours: number[];
  /** Hourly swap means (percent) of the last 24 h. */
  swapHours: number[];
  /** Hourly highest disk usage of the last 7 days, ascending by ts. */
  diskHours: { ts: number; pct: number }[];
  updates: { total: number; security: number } | null;
  rebootRequired: boolean | null;
  /** null = fail2ban not installed (or unknown with an older agent). */
  fail2banBanned: number | null;
  listeningPorts: ListeningPort[];
  containers: AdvisorContainer[];
}

export interface AdvisorGame {
  id: string;
  name: string;
  serverId: string;
  serverName: string;
  lastBackupAt: number | null;
  /** Hours with players in the last 14 days (M12 statistics). */
  playedHours14d: number;
}

export interface AdvisorVuln {
  serverId: string;
  serverName: string;
  containerName: string;
  critical: number;
  high: number;
}

export interface AdvisorInput {
  now: number;
  servers: AdvisorServer[];
  games: AdvisorGame[];
  /** null while the vulnerability scan module is off. */
  vulns: AdvisorVuln[] | null;
}

export interface Finding {
  ruleId: string;
  /** Unique per rule: usually the target id. */
  key: string;
  area: SuggestionArea;
  severity: SuggestionSeverity;
  title: string;
  why: string;
  evidence: string[];
  serverId: string | null;
  serverName: string | null;
  target: SuggestionTarget | null;
  action: SuggestionAction | null;
  /** Shown only after the cause has been seen this long (e.g. updates open > 14 days). */
  minAgeMs?: number;
}

export interface AdvisorRule {
  id: string;
  evaluate(input: AdvisorInput): Finding[];
}

const nf1 = new Intl.NumberFormat('de-AT', { maximumFractionDigits: 1 });

function avg(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

function serverTarget(s: AdvisorServer): SuggestionTarget {
  return { kind: 'server', id: s.id, name: s.name };
}

function containerTarget(c: AdvisorContainer): SuggestionTarget {
  return { kind: 'container', id: c.id, name: c.name };
}

/** Plain containers the admin manages (no core/agent, no game container: games have own rules). */
function plain(c: AdvisorContainer): boolean {
  return !c.protected && c.gameId === null;
}

const PUBLIC_BINDS = new Set(['', '0.0.0.0', '::', '[::]']);

export function isPublicBind(ip: string | undefined): boolean {
  return ip === undefined || PUBLIC_BINDS.has(ip);
}

/** `nginx`, `nginx:latest`, `ghcr.io/x/y:latest`. A digest (`@sha256:`) is pinned. */
export function usesLatestTag(image: string): boolean {
  if (image.includes('@')) return false;
  const lastSlash = image.lastIndexOf('/');
  const tail = image.slice(lastSlash + 1);
  const colon = tail.lastIndexOf(':');
  if (colon === -1) return true;
  return tail.slice(colon + 1) === 'latest';
}

/** Least squares slope (percent per ms) and intercept; null with fewer than 2 points. */
export function linearTrend(
  points: readonly { ts: number; pct: number }[],
): { slope: number; intercept: number } | null {
  if (points.length < 2) return null;
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.ts, 0) / n;
  const my = points.reduce((a, p) => a + p.pct, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.ts - mx) * (p.pct - my);
    den += (p.ts - mx) ** 2;
  }
  if (den === 0) return null;
  const slope = num / den;
  return { slope, intercept: my - slope * mx };
}

// ---- Ressourcen ------------------------------------------------------------------

export const RAM_HIGH_PCT = 85;
/** Hourly means needed before "dauerhaft" is claimed. */
export const RAM_MIN_HOURS = 24;

const ramHigh: AdvisorRule = {
  id: 'server.ram-high',
  evaluate(input) {
    return input.servers.flatMap((s): Finding[] => {
      if (s.ramHours.length < RAM_MIN_HOURS) return [];
      const mean = avg(s.ramHours) ?? 0;
      const low = Math.min(...s.ramHours);
      if (mean <= RAM_HIGH_PCT) return [];
      const days = Math.max(1, Math.round(s.ramHours.length / 24));
      return [
        {
          ruleId: this.id,
          key: s.id,
          area: 'server',
          severity: 'warn',
          title: `RAM auf ${s.name} dauerhaft über ${RAM_HIGH_PCT} %`,
          why:
            `Im Schnitt der letzten ${days === 1 ? 'Tag' : `${days} Tage`} war der Arbeitsspeicher zu ` +
            `${percent(mean)} belegt. Bei Spitzen beendet der Kernel Prozesse (OOM). ` +
            'Container mit niedriger Priorität drosseln, einen Dienst auf einen anderen Server umziehen oder RAM nachrüsten.',
          evidence: [`Ø RAM ${percent(mean)}`, `niedrigster Stundenwert ${percent(low)}`],
          serverId: s.id,
          serverName: s.name,
          target: serverTarget(s),
          action: null,
        },
      ];
    });
  },
};

export const DISK_FULL_DAYS = 14;
const CLEANUP_ITEMS = ['docker-images', 'docker-build-cache', 'apt-cache', 'journal'] as const;

const diskFullSoon: AdvisorRule = {
  id: 'server.disk-full-soon',
  evaluate(input) {
    return input.servers.flatMap((s): Finding[] => {
      if (s.diskHours.length < 24) return [];
      const trend = linearTrend(s.diskHours);
      if (!trend || trend.slope <= 0) return [];
      const last = s.diskHours[s.diskHours.length - 1];
      if (!last) return [];
      const current = trend.intercept + trend.slope * input.now;
      const msToFull = (100 - Math.max(current, last.pct)) / trend.slope;
      const days = msToFull / DAY;
      if (days >= DISK_FULL_DAYS) return [];
      const perDay = trend.slope * DAY;
      return [
        {
          ruleId: this.id,
          key: s.id,
          area: 'server',
          severity: days < 3 ? 'crit' : 'warn',
          title: `Platte auf ${s.name} in ${days < 1 ? 'unter einem Tag' : `ca. ${Math.ceil(days)} Tagen`} voll`,
          why:
            `Die Belegung wächst um ${nf1.format(perDay)} Prozentpunkte pro Tag und liegt bei ${percent(last.pct)}. ` +
            'Bei voller Platte schreiben Datenbanken und Container nicht mehr. Aufräumen entfernt ungenutzte Images, ' +
            'Build-Cache, Paket-Cache und alte Journale.',
          evidence: [`Belegung ${percent(last.pct)}`, `+${nf1.format(perDay)} %/Tag (7 Tage)`],
          serverId: s.id,
          serverName: s.name,
          target: serverTarget(s),
          action: { type: 'cleanup.run', params: { serverId: s.id, items: [...CLEANUP_ITEMS] } },
        },
      ];
    });
  },
};

export const SWAP_ACTIVE_PCT = 10;

const swapActive: AdvisorRule = {
  id: 'server.swap',
  evaluate(input) {
    return input.servers.flatMap((s): Finding[] => {
      if (s.swapHours.length < 6) return [];
      const mean = avg(s.swapHours) ?? 0;
      if (mean < SWAP_ACTIVE_PCT) return [];
      return [
        {
          ruleId: this.id,
          key: s.id,
          area: 'server',
          severity: 'info',
          title: `${s.name} lagert dauerhaft in den Swap aus`,
          why:
            `Der Swap ist im Schnitt zu ${percent(mean)} belegt. Das bremst Container spürbar, ` +
            'weil Speicher von der Platte nachgeladen wird. Speicherhungrige Container begrenzen oder umziehen.',
          evidence: [`Ø Swap ${percent(mean)} (24 Std)`],
          serverId: s.id,
          serverName: s.name,
          target: serverTarget(s),
          action: null,
        },
      ];
    });
  },
};

export const IDLE_RAM_PCT = 30;

const imbalance: AdvisorRule = {
  id: 'server.imbalance',
  evaluate(input) {
    const means = input.servers
      .filter((s) => s.online && s.ramHours.length >= RAM_MIN_HOURS)
      .map((s) => ({ s, mean: avg(s.ramHours) ?? 0 }));
    const idle = means.filter((m) => m.mean < IDLE_RAM_PCT).sort((a, b) => a.mean - b.mean)[0];
    if (!idle) return [];
    return means
      .filter((m) => m.mean > RAM_HIGH_PCT && m.s.id !== idle.s.id)
      .map((full): Finding => ({
        ruleId: this.id,
        key: `${full.s.id}:${idle.s.id}`,
        area: 'server',
        severity: 'info',
        title: `${full.s.name} ist voll, ${idle.s.name} fast leer`,
        why:
          `${full.s.name} liegt im Schnitt bei ${percent(full.mean)} RAM, ${idle.s.name} nur bei ` +
          `${percent(idle.mean)}. Ein Gameserver oder Dienst lässt sich mit „Umziehen“ verschieben.`,
        evidence: [
          `${full.s.name}: Ø RAM ${percent(full.mean)}`,
          `${idle.s.name}: Ø RAM ${percent(idle.mean)}`,
        ],
        serverId: full.s.id,
        serverName: full.s.name,
        target: serverTarget(full.s),
        action: null,
      }));
  },
};

// ---- Docker / Konfiguration ---------------------------------------------------------

/** Proposed --cpus: half of the cores (at least 0.5, at most 8), 1 when unknown. */
export function proposedCpus(cores: number | null): number {
  if (cores === null) return 1;
  return Math.min(8, Math.max(0.5, Math.round(cores) / 2));
}

const noLimit: AdvisorRule = {
  id: 'docker.no-limit',
  evaluate(input) {
    return input.servers.flatMap((s) =>
      s.containers
        .filter((c) => plain(c) && c.state === 'running' && c.cpuLimit === null)
        .map((c): Finding => {
          const cpus = proposedCpus(s.cpuCores);
          return {
            ruleId: this.id,
            key: c.id,
            area: 'docker',
            severity: 'info',
            title: `${c.name} auf ${s.name} ohne CPU-Limit`,
            why:
              'Ohne Limit kann ein hängender oder überlasteter Container alle Kerne belegen und die anderen ' +
              `Dienste auf ${s.name} ausbremsen. Ein Limit von ${nf1.format(cpus)} CPU lässt genug Luft.`,
            evidence: [
              'kein --cpus gesetzt',
              s.cpuCores === null ? 'Kerne unbekannt' : `${s.cpuCores} Kerne`,
            ],
            serverId: s.id,
            serverName: s.name,
            target: containerTarget(c),
            action: { type: 'container.setCpuLimit', params: { containerId: c.id, cpus } },
          };
        }),
    );
  },
};

const latestTag: AdvisorRule = {
  id: 'docker.latest',
  evaluate(input) {
    return input.servers.flatMap((s) =>
      s.containers
        .filter((c) => plain(c) && usesLatestTag(c.image))
        .map((c): Finding => ({
          ruleId: this.id,
          key: c.id,
          area: 'docker',
          severity: 'info',
          title: `${c.name} auf ${s.name} nutzt :latest`,
          why:
            'Mit :latest ändert sich die Version bei jedem Pull ohne Ankündigung, ein Rollback auf ' +
            'die vorige Version ist dann nicht eindeutig. Eine feste Version oder einen Digest eintragen.',
          evidence: [`Image ${c.image}`],
          serverId: s.id,
          serverName: s.name,
          target: containerTarget(c),
          action: null,
        })),
    );
  },
};

const noHealthcheck: AdvisorRule = {
  id: 'docker.no-healthcheck',
  evaluate(input) {
    return input.servers.flatMap((s) =>
      s.containers
        .filter((c) => plain(c) && c.state === 'running' && c.health === 'none')
        .map((c): Finding => ({
          ruleId: this.id,
          key: c.id,
          area: 'docker',
          severity: 'info',
          title: `${c.name} auf ${s.name} ohne Healthcheck`,
          why:
            'Ohne Healthcheck sieht die Zentrale nur, ob der Prozess läuft, nicht ob der Dienst antwortet. ' +
            'Die Selbstheilung kann einen hängenden Container dann nicht erkennen. Einen healthcheck in der Compose-Datei ergänzen.',
          evidence: ['Docker meldet keinen Health-Status'],
          serverId: s.id,
          serverName: s.name,
          target: containerTarget(c),
          action: null,
        })),
    );
  },
};

// ---- Sicherheit -------------------------------------------------------------------

const publicPort: AdvisorRule = {
  id: 'security.port-public',
  evaluate(input) {
    return input.servers.flatMap((s) =>
      s.containers
        .filter((c) => plain(c))
        .flatMap((c): Finding[] => {
          const open = c.ports.filter((p) => p.publicPort !== undefined && isPublicBind(p.ip));
          if (open.length === 0) return [];
          const list = [...new Set(open.map((p) => `${p.publicPort ?? ''}/${p.proto}`))];
          return [
            {
              ruleId: this.id,
              key: c.id,
              area: 'security',
              severity: 'warn',
              title:
                list.length === 1
                  ? `Port ${list[0]} von ${c.name} auf allen Adressen offen`
                  : `${list.length} Ports von ${c.name} auf allen Adressen offen`,
              why:
                `Der Port ist auf 0.0.0.0 veröffentlicht und damit auch außerhalb des Tailnets erreichbar, ` +
                `sobald ${s.name} eine öffentliche Adresse oder eine Portweiterleitung hat. In der Compose-Datei ` +
                'an die Tailscale-IP oder 127.0.0.1 binden (z. B. "100.x.y.z:3000:3000").',
              evidence: list.map((p) => `0.0.0.0:${p}`).slice(0, 10),
              serverId: s.id,
              serverName: s.name,
              target: containerTarget(c),
              action: null,
            },
          ];
        }),
    );
  },
};

const criticalVulns: AdvisorRule = {
  id: 'security.vulns-critical',
  evaluate(input) {
    if (!input.vulns) return [];
    return input.vulns
      .filter((v) => v.critical > 0)
      .map((v): Finding => {
        const server = input.servers.find((s) => s.id === v.serverId);
        const c = server?.containers.find((x) => x.name === v.containerName);
        return {
          ruleId: this.id,
          key: `${v.serverId}:${v.containerName}`,
          area: 'security',
          severity: 'crit',
          title: `${v.critical} kritische Lücken in ${v.containerName} auf ${v.serverName}`,
          why:
            'Der nächtliche Scan hat kritische Schwachstellen im Image gefunden. Ein aktuelles Image ' +
            'behebt sie oft; sonst die Version des Dienstes prüfen.',
          evidence: [`kritisch ${v.critical}`, `hoch ${v.high}`],
          serverId: v.serverId,
          serverName: v.serverName,
          target: c ? containerTarget(c) : null,
          action:
            c && plain(c) ? { type: 'container.update', params: { containerId: c.id } } : null,
        };
      });
  },
};

export const UPDATES_OPEN_DAYS = 14;

const updatesPending: AdvisorRule = {
  id: 'security.updates-pending',
  evaluate(input) {
    return input.servers.flatMap((s): Finding[] => {
      if (!s.updates || s.updates.total === 0) return [];
      const n = s.updates.total;
      return [
        {
          ruleId: this.id,
          key: s.id,
          area: 'security',
          severity: s.updates.security > 0 ? 'warn' : 'info',
          title: `${n === 1 ? '1 Update' : `${n} Updates`} auf ${s.name} seit über ${UPDATES_OPEN_DAYS} Tagen offen`,
          why:
            'Systemupdates schließen Lücken im Betriebssystem. Offene Updates einspielen, am besten in ' +
            'einem ruhigen Moment; danach meldet der Server, ob ein Neustart nötig ist.',
          evidence: [
            `${n} Pakete`,
            s.updates.security > 0
              ? `${s.updates.security} Sicherheitsupdates`
              : 'keine Sicherheitsupdates',
          ],
          serverId: s.id,
          serverName: s.name,
          target: serverTarget(s),
          action: { type: 'update.applyNow', params: { serverId: s.id } },
          minAgeMs: UPDATES_OPEN_DAYS * DAY,
        },
      ];
    });
  },
};

const rebootRequired: AdvisorRule = {
  id: 'security.reboot-required',
  evaluate(input) {
    return input.servers
      .filter((s) => s.rebootRequired === true)
      .map((s): Finding => ({
        ruleId: this.id,
        key: s.id,
        area: 'security',
        severity: 'info',
        title: `${s.name} braucht einen Neustart`,
        why:
          'Ein Update (z. B. Kernel oder libc) wirkt erst nach dem Neustart. Bis dahin läuft die alte, ' +
          'eventuell verwundbare Version. Container mit Restart-Policy starten danach von selbst.',
        evidence: ['/var/run/reboot-required gesetzt'],
        serverId: s.id,
        serverName: s.name,
        target: serverTarget(s),
        action: { type: 'server.reboot', params: { serverId: s.id } },
      }));
  },
};

function sshOpen(ports: readonly ListeningPort[]): boolean {
  return ports.some(
    (p) =>
      p.proto === 'tcp' &&
      p.port === 22 &&
      !p.address.startsWith('127.') &&
      p.address !== '::1' &&
      !p.address.startsWith('100.'),
  );
}

const fail2banMissing: AdvisorRule = {
  id: 'security.fail2ban-missing',
  evaluate(input) {
    return input.servers
      .filter((s) => s.online && s.fail2banBanned === null && sshOpen(s.listeningPorts))
      .map((s): Finding => ({
        ruleId: this.id,
        key: s.id,
        area: 'security',
        severity: 'warn',
        title: `SSH auf ${s.name} offen, aber kein Fail2ban`,
        why:
          'Port 22 lauscht auf allen Adressen und kein Fail2ban sperrt Angreifer nach Fehlversuchen. ' +
          'Fail2ban installieren (apt install fail2ban) oder SSH nur im Tailnet erlauben.',
        evidence: ['tcp/22 auf allen Adressen', 'fail2ban nicht installiert'],
        serverId: s.id,
        serverName: s.name,
        target: serverTarget(s),
        action: null,
      }));
  },
};

// ---- Gameserver -------------------------------------------------------------------

export const BACKUP_MAX_AGE_DAYS = 7;

const gameNoBackup: AdvisorRule = {
  id: 'game.no-backup',
  evaluate(input) {
    return input.games
      .filter(
        (g) =>
          g.playedHours14d > 0 &&
          (g.lastBackupAt === null || input.now - g.lastBackupAt > BACKUP_MAX_AGE_DAYS * DAY),
      )
      .map((g): Finding => ({
        ruleId: this.id,
        key: g.id,
        area: 'game',
        severity: 'warn',
        title:
          g.lastBackupAt === null
            ? `${g.name} hat Spieler, aber kein Backup`
            : `Letztes Backup von ${g.name} älter als ${BACKUP_MAX_AGE_DAYS} Tage`,
        why:
          'Auf dem Server wurde in den letzten 14 Tagen gespielt. Ohne aktuelles Backup ist der ' +
          'Fortschritt bei einem Fehler (Mod, Update, Platte) weg. Backup jetzt machen und einen Zeitplan anlegen.',
        evidence: [
          `${g.playedHours14d} Std mit Spielern (14 Tage)`,
          g.lastBackupAt === null
            ? 'noch kein Backup'
            : `letztes Backup vor ${Math.floor((input.now - g.lastBackupAt) / DAY)} Tagen`,
        ],
        serverId: g.serverId,
        serverName: g.serverName,
        target: { kind: 'game', id: g.id, name: g.name },
        action: { type: 'game.backup', params: { gameId: g.id } },
      }));
  },
};

/**
 * The rule registry. Rules whose data source does not exist yet are left out
 * (docs/QUESTIONS.md): memory limit, restart policy, log size limit and
 * privileged / docker socket need fields the inventory does not carry today;
 * Docker-Müll needs a stored `docker system df`.
 */
export const ADVISOR_RULES: AdvisorRule[] = [
  ramHigh,
  diskFullSoon,
  swapActive,
  imbalance,
  noLimit,
  latestTag,
  noHealthcheck,
  publicPort,
  criticalVulns,
  updatesPending,
  rebootRequired,
  fail2banMissing,
  gameNoBackup,
];

/** Runs all rules; a rule that throws is skipped (and reported), the others still run. */
export function runRules(
  input: AdvisorInput,
  rules: readonly AdvisorRule[] = ADVISOR_RULES,
  onError?: (ruleId: string, err: unknown) => void,
): Finding[] {
  const seen = new Set<string>();
  const out: Finding[] = [];
  for (const rule of rules) {
    let found: Finding[];
    try {
      found = rule.evaluate(input);
    } catch (err) {
      onError?.(rule.id, err);
      continue;
    }
    for (const f of found) {
      const k = `${f.ruleId}\u0000${f.key}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(f);
    }
  }
  return out;
}

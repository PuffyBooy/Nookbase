import type { FastifyBaseLogger } from 'fastify';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  githubPermissionReportSchema,
  JOB_LOG_LINES,
  shaSchema,
  type CiStatus,
  type Deploy,
  type GithubPermissionKey,
  type GithubPermissionReport,
  type JobSummary,
  type PermissionRow,
  type PullSummary,
  type ReleaseSummary,
  type WorkflowInput,
  type WorkflowRunSummary,
  type WorkflowSummary,
} from '@hz/shared';
import type { AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { GithubRepoRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import type { Scheduler } from '../scheduler.js';
import { zonedFormat } from '../timezone.js';
import { ciOf, GithubError, repoPath, type WorkflowRun } from './client.js';
import { shortSha } from './deploys.js';
import type { AgentHub } from '../agents/hub.js';
import type { SecretBox } from '../crypto.js';
import { dropRepoOptions, GithubAutomation } from './automation.js';
import { ReleaseGate } from './gate.js';
import { GithubNotify } from './notify.js';
import { PreviewService } from './previews.js';
import { ImageUpdater } from './updates.js';
import type { GithubService } from './service.js';

/**
 * M25 GitHub-Ausbau: token permission report and expiry, pull requests with
 * merge, Actions (runs, jobs, logs, re-run, workflow_dispatch) and releases
 * with rollback. Every request goes through GithubClient.send, i.e. through
 * the GITHUB_CALLS allowlist; writing calls only for repos with write access.
 * GitHub texts (titles, commit messages, logs) are foreign text: passed on as
 * plain strings, never turned into an action.
 */

const REPORT_KEY = 'github.permissions';
const LEARNED_KEY = 'github.permLearned';
const EXPIRY_ALERT = 'github:token-expiry';
const EXPIRY_WARN_MS = 14 * 24 * 60 * 60_000;
const MAX_PULLS_PER_REPO = 20;
const DAY_MS = 24 * 60 * 60_000;

const dayKey = zonedFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });

// ---- redaction ------------------------------------------------------------------

const REDACTED = '[geschwärzt]';
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED],
  [/\btskey-[A-Za-z0-9-]{10,}\b/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [
    /\b(authorization|bearer)(\s*[:=]?\s*)(?:bearer\s+|basic\s+|token\s+)?[^\s"']+/gi,
    `$1$2${REDACTED}`,
  ],
  [
    /\b([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key))(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"']+)/gi,
    `$1$2${REDACTED}`,
  ],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, `$1${REDACTED}@`],
];

/** Removes secrets, ANSI escapes and control characters from foreign log text. */
export function redactLog(text: string, extra: readonly string[] = []): string {
  let out = text;
  for (const secret of extra) if (secret.length >= 8) out = out.split(secret).join(REDACTED);
  // eslint-disable-next-line no-control-regex
  out = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  for (const [re, by] of SECRET_PATTERNS) out = out.replace(re, by);
  return out;
}

/** Last `n` lines of a log, redacted, each at most 4000 chars. */
export function logTail(
  text: string,
  extra: readonly string[] = [],
  n = JOB_LOG_LINES,
): { lines: string[]; truncated: boolean } {
  const all = redactLog(text.replace(/\r\n?/g, '\n'), extra).split('\n');
  if (all.length > 0 && all[all.length - 1] === '') all.pop();
  const lines = all.slice(-n).map((l) => (l.length > 4000 ? `${l.slice(0, 3999)}…` : l));
  return { lines, truncated: all.length > n };
}

// ---- permission report ------------------------------------------------------------

interface PermDef {
  key: GithubPermissionKey;
  label: string;
  need: 'none' | 'read' | 'write';
  optional: boolean;
  purpose: string;
  /** Read probe (path below /repos/{o}/{r}); null: none possible. */
  probe: string | null;
  /** Writing call ids that need this permission (learned from 403/success). */
  calls: readonly string[];
  /** Names in X-Accepted-GitHub-Permissions. */
  header: string;
}

export const PERMISSIONS: readonly PermDef[] = [
  {
    key: 'metadata',
    label: 'Metadata',
    need: 'read',
    optional: false,
    purpose: 'Pflicht',
    probe: '',
    calls: [],
    header: 'metadata',
  },
  {
    key: 'contents',
    label: 'Contents',
    need: 'write',
    optional: false,
    purpose: 'Commits lesen, Releases und Tags, hz/-Branches',
    probe: '/commits?per_page=1',
    calls: ['release.create', 'ref.create'],
    header: 'contents',
  },
  {
    key: 'pull_requests',
    label: 'Pull requests',
    need: 'write',
    optional: false,
    purpose: 'PR-Übersicht, Branch aktualisieren, Mergen, Schließen',
    probe: '/pulls?per_page=1',
    calls: ['pull.merge', 'pull.update', 'pull.close'],
    header: 'pull_requests',
  },
  {
    key: 'actions',
    label: 'Actions',
    need: 'write',
    optional: false,
    purpose: 'Runs und Logs, neu starten, Workflow starten',
    probe: '/actions/runs?per_page=1',
    calls: ['run.rerun', 'workflow.dispatch'],
    header: 'actions',
  },
  {
    key: 'statuses',
    label: 'Commit statuses',
    need: 'write',
    optional: false,
    purpose: 'Deploy-Status am Commit',
    probe: null,
    calls: ['status.create'],
    header: 'statuses',
  },
  {
    key: 'deployments',
    label: 'Deployments',
    need: 'write',
    optional: true,
    purpose: 'Deploy-Verlauf in GitHub',
    probe: '/deployments?per_page=1',
    calls: [],
    header: 'deployments',
  },
  {
    key: 'issues',
    label: 'Issues',
    need: 'write',
    optional: true,
    purpose: 'nur für „Meldung als Issue“',
    probe: '/issues?per_page=1',
    calls: [],
    header: 'issues',
  },
  {
    key: 'dependabot_alerts',
    label: 'Dependabot alerts',
    need: 'read',
    optional: true,
    purpose: 'Sicherheitsfunde',
    probe: '/dependabot/alerts?per_page=1',
    calls: [],
    header: 'vulnerability_alerts',
  },
  {
    key: 'code_scanning_alerts',
    label: 'Code scanning alerts',
    need: 'read',
    optional: true,
    purpose: 'Sicherheitsfunde',
    probe: '/code-scanning/alerts?per_page=1',
    calls: [],
    header: 'security_events',
  },
  {
    key: 'administration',
    label: 'Administration',
    need: 'none',
    optional: false,
    purpose: 'nie geben',
    probe: '/actions/permissions',
    calls: [],
    header: 'administration',
  },
];

/** Classic scopes that are broader than the core ever needs. */
const BROAD_SCOPES: [RegExp, string][] = [
  [/^repo$/, 'repo: voller Zugriff auf alle Repos des Kontos'],
  [/^admin:/, 'admin:*: Verwaltungsrechte'],
  [/^delete_repo$/, 'delete_repo: darf Repos löschen'],
  [/^workflow$/, 'workflow: darf Workflow-Dateien ändern'],
  [/^(write|delete):packages$/, 'packages: darf Pakete schreiben oder löschen'],
  [/^user$/, 'user: darf das Profil ändern'],
  [/^(write|admin):org$/, 'org: darf die Organisation ändern'],
];

const learnedSchema = z.record(z.string(), z.enum(['write', 'no_write'])).catch({});

function classicLevel(scopes: readonly string[], key: GithubPermissionKey): PermissionRow['have'] {
  const repo = scopes.includes('repo');
  const pub = scopes.includes('public_repo');
  switch (key) {
    case 'metadata':
      return repo || pub ? 'read' : 'none';
    case 'contents':
    case 'pull_requests':
    case 'statuses':
    case 'deployments':
    case 'issues':
    case 'actions':
      return repo || pub ? 'write' : 'none';
    case 'dependabot_alerts':
    case 'code_scanning_alerts':
      return repo || scopes.includes('security_events') ? 'read' : 'none';
    case 'administration':
      return repo || scopes.some((s) => s.startsWith('admin:')) ? 'write' : 'none';
  }
}

function verdict(def: PermDef, have: PermissionRow['have']): PermissionRow['verdict'] {
  if (def.need === 'none')
    return have === 'none' ? 'ok' : have === 'unknown' ? 'unknown' : 'too_much';
  if (have === 'unknown') return 'unknown';
  if (have === 'none') return def.optional ? 'optional' : 'missing';
  if (def.need === 'write' && have === 'read') return def.optional ? 'optional' : 'missing';
  return 'ok';
}

// ---- GitHub response shapes (zod strips the rest) ----------------------------------

const pullItemSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  user: z.object({ login: z.string() }).nullish(),
  head: z.object({ ref: z.string(), sha: shaSchema }),
  base: z.object({ ref: z.string() }),
  draft: z.boolean().nullish(),
  created_at: z.string(),
  html_url: z.string(),
  requested_reviewers: z.array(z.unknown()).nullish(),
});
const pullDetailSchema = pullItemSchema.extend({
  mergeable: z.boolean().nullish(),
  mergeable_state: z.string().nullish(),
  state: z.string(),
});
const reviewsSchema = z.array(
  z.object({
    user: z.object({ login: z.string() }).nullish(),
    state: z.string(),
  }),
);
const runItemSchema = z.object({
  id: z.number().int().positive(),
  run_number: z.number().int().nonnegative().nullish(),
  name: z.string().nullish(),
  workflow_id: z.number().int().positive(),
  head_branch: z.string().nullish(),
  head_sha: shaSchema,
  event: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  created_at: z.string(),
  html_url: z.string().nullish(),
});
const runListSchema = z.object({ workflow_runs: z.array(runItemSchema) });
const jobListSchema = z.object({
  jobs: z.array(
    z.object({
      id: z.number().int().positive(),
      name: z.string(),
      status: z.string().nullish(),
      conclusion: z.string().nullish(),
      started_at: z.string().nullish(),
      completed_at: z.string().nullish(),
      steps: z
        .array(
          z.object({
            name: z.string(),
            status: z.string().nullish(),
            conclusion: z.string().nullish(),
          }),
        )
        .nullish(),
    }),
  ),
});
const workflowListSchema = z.object({
  workflows: z.array(
    z.object({
      id: z.number().int().positive(),
      name: z.string(),
      path: z.string(),
      state: z.string().nullish(),
    }),
  ),
});
const contentSchema = z.object({
  content: z.string().max(2_000_000),
  encoding: z.literal('base64'),
});
const releaseItemSchema = z.object({
  id: z.number().int().positive(),
  tag_name: z.string(),
  name: z.string().nullish(),
  created_at: z.string(),
  html_url: z.string(),
  draft: z.boolean().nullish(),
  prerelease: z.boolean().nullish(),
});
const tagListSchema = z.array(z.object({ name: z.string(), commit: z.object({ sha: shaSchema }) }));
const mergeResultSchema = z.object({ merged: z.boolean().nullish(), sha: z.string().nullish() });

const WFILE_RE = /^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}\.ya?ml$/;
const INPUT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
const TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const isoOr = (s: string | null | undefined): string | null => {
  const ms = s ? Date.parse(s) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const httpsUrl = (u: string, fallback: string): string => {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && url.hostname === 'github.com' ? url.href : fallback;
  } catch {
    return fallback;
  }
};

function ciOfOne(
  status: string | null | undefined,
  conclusion: string | null | undefined,
): CiStatus {
  return ciOf([
    {
      id: 1,
      workflowId: 1,
      headSha: '',
      status: status ?? '',
      conclusion: conclusion ?? null,
      createdAt: '',
    },
  ]);
}

/** Inputs of `on.workflow_dispatch` from a workflow file (null: no dispatch). */
export function dispatchInputs(yamlText: string): WorkflowInput[] | null {
  let doc: unknown;
  try {
    doc = parseYaml(yamlText, { maxAliasCount: 50 });
  } catch {
    return null;
  }
  if (typeof doc !== 'object' || doc === null) return null;
  const rec = doc as Record<string, unknown>;
  // YAML 1.1 reads a bare `on` key as true.
  const on = rec.on ?? rec.true;
  if (on === 'workflow_dispatch') return [];
  if (Array.isArray(on)) return on.includes('workflow_dispatch') ? [] : null;
  if (typeof on !== 'object' || on === null || !('workflow_dispatch' in on)) return null;
  const wd = (on as Record<string, unknown>).workflow_dispatch;
  const inputs =
    typeof wd === 'object' && wd !== null ? (wd as Record<string, unknown>).inputs : undefined;
  if (typeof inputs !== 'object' || inputs === null) return [];
  const out: WorkflowInput[] = [];
  for (const [name, raw] of Object.entries(inputs as Record<string, unknown>).slice(0, 25)) {
    if (!INPUT_NAME_RE.test(name)) continue;
    const d = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const t = d.type;
    const type: WorkflowInput['type'] =
      t === 'boolean' || t === 'choice' || t === 'number' || t === 'environment' ? t : 'string';
    const options = Array.isArray(d.options)
      ? d.options
          .filter((o): o is string | number => typeof o === 'string' || typeof o === 'number')
          .map((o) => clip(String(o), 200))
          .slice(0, 100)
      : [];
    const def = d.default;
    out.push({
      name,
      type,
      description: typeof d.description === 'string' ? clip(d.description, 300) : '',
      required: d.required === true,
      default:
        typeof def === 'boolean' || (typeof def === 'number' && Number.isFinite(def))
          ? def
          : typeof def === 'string'
            ? clip(def, 500)
            : null,
      options,
    });
  }
  return out;
}

/** Checks dispatch values against the workflow definition; returns the strings GitHub gets. */
export function checkDispatchInputs(
  defs: readonly WorkflowInput[],
  values: Record<string, string | boolean | number>,
): Record<string, string> {
  const byName = new Map(defs.map((d) => [d.name, d]));
  for (const k of Object.keys(values)) {
    if (!byName.has(k)) throw new HttpError(400, 'invalid_input', undefined, 'Unbekannte Eingabe');
  }
  const out: Record<string, string> = {};
  for (const d of defs) {
    const v = values[d.name];
    if (v === undefined) {
      if (d.required && d.default === null)
        throw new HttpError(400, 'invalid_input', undefined, 'Pflicht-Eingabe fehlt');
      continue;
    }
    const bad = (): never => {
      throw new HttpError(400, 'invalid_input', undefined, 'Eingabe passt nicht zum Workflow');
    };
    switch (d.type) {
      case 'boolean':
        if (typeof v !== 'boolean') bad();
        out[d.name] = String(v);
        break;
      case 'number':
        if (typeof v !== 'number' || !Number.isFinite(v)) bad();
        out[d.name] = String(v);
        break;
      case 'choice':
        if (typeof v !== 'string' || !d.options.includes(v)) bad();
        out[d.name] = String(v);
        break;
      default:
        // eslint-disable-next-line no-control-regex
        if (typeof v !== 'string' || /[\x00-\x08\x0b-\x1f\x7f]/.test(v)) bad();
        out[d.name] = String(v);
    }
  }
  return out;
}

/** Next free tag vJJJJ.MM.TT-N of the day `now` in the core's zone. */
export function nextReleaseTag(existing: readonly string[], now: number): string {
  const day = dayKey().format(now).replaceAll('-', '.');
  const prefix = `v${day}-`;
  let max = 0;
  for (const t of existing) {
    if (!t.startsWith(prefix)) continue;
    const n = Number.parseInt(t.slice(prefix.length), 10);
    if (Number.isFinite(n) && String(n) === t.slice(prefix.length)) max = Math.max(max, n);
  }
  return `${prefix}${max + 1}`;
}

export interface GithubExtDeps {
  db: Db;
  now: Clock;
  github: GithubService;
  alerts: AlertService;
  scheduler: Scheduler;
  log: FastifyBaseLogger;
  box: SecretBox;
  hub: Pick<AgentHub, 'call' | 'stream' | 'isConnected'>;
}

export class GithubExt {
  private readonly background = new Set<Promise<void>>();
  readonly gate: ReleaseGate;
  readonly automation: GithubAutomation;
  readonly updater: ImageUpdater;
  readonly notify: GithubNotify;
  readonly previews: PreviewService;

  constructor(private readonly deps: GithubExtDeps) {
    deps.github.forbiddenListeners.add((callId, accepted) => this.learnForbidden(callId, accepted));
    this.gate = new ReleaseGate({
      db: deps.db,
      now: deps.now,
      github: deps.github,
      scheduler: deps.scheduler,
      log: deps.log,
      track: (p) => this.track(p),
    });
    const track = (p: Promise<unknown>): void => this.track(p);
    this.automation = new GithubAutomation({ ...deps, track });
    this.gate.outcomeListeners.add((o) => this.automation.outcome(o));
    this.updater = new ImageUpdater(deps);
    this.notify = new GithubNotify(deps);
    this.previews = new PreviewService({ ...deps, track });
    deps.github.onChange((id, deleted) => {
      if (deleted && !deps.github.repoRow(id)) dropRepoOptions(deps.db, id, deps.now());
    });
  }

  private get client() {
    return this.deps.github.client;
  }

  start(): void {
    this.gate.start();
    this.previews.start();
    this.deps.scheduler.every('github.updates', DAY_MS, () => {
      if (this.deps.github.isEnabled() && this.deps.github.hasToken())
        this.track(this.updater.daily());
    });
    this.deps.scheduler.every('github.permissions', DAY_MS, () => {
      if (this.deps.github.isEnabled() && this.deps.github.hasToken()) this.track(this.check());
    });
  }

  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  track(p: Promise<unknown>): void {
    const tracked = p.then(
      () => undefined,
      (err: unknown) => {
        if (err instanceof GithubError || err instanceof HttpError) {
          this.deps.log.info(
            { kind: err instanceof GithubError ? err.kind : err.code },
            'github ext failed',
          );
          return;
        }
        this.deps.log.error(
          { err: err instanceof Error ? { name: err.name, stack: err.stack } : 'error' },
          'github ext job failed',
        );
      },
    );
    this.background.add(tracked);
    void tracked.finally(() => this.background.delete(tracked));
  }

  private audit(action: string, target: string | null, details: Record<string, unknown>): void {
    writeAudit(this.deps.db, this.deps.now(), { actor: 'admin', action, target, details });
  }

  private repo(id: string): GithubRepoRow {
    const row = this.deps.github.repoRow(id);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }

  /** Writing route: refused before any request when write access is off. */
  private writable(id: string): GithubRepoRow {
    const row = this.repo(id);
    if (!this.deps.github.writeEnabled(id))
      throw new HttpError(403, 'forbidden', undefined, 'Schreibzugriff für dieses Repo ist aus');
    return row;
  }

  private fail(err: unknown): HttpError {
    return this.deps.github.httpError(err);
  }

  // ---- permission report --------------------------------------------------------

  private learned(): Record<string, 'write' | 'no_write'> {
    return learnedSchema.parse(readSetting(this.deps.db, LEARNED_KEY) ?? {});
  }

  private learn(key: GithubPermissionKey, v: 'write' | 'no_write'): void {
    const cur = this.learned();
    if (cur[key] === v) return;
    writeSetting(this.deps.db, LEARNED_KEY, { ...cur, [key]: v }, this.deps.now());
  }

  private learnForbidden(callId: string, accepted: string | null): void {
    const def = PERMISSIONS.find(
      (p) => p.calls.includes(callId) || (accepted !== null && accepted.includes(`${p.header}=`)),
    );
    if (def) this.learn(def.key, 'no_write');
  }

  private learnWrite(callId: string): void {
    const def = PERMISSIONS.find((p) => p.calls.includes(callId));
    if (def) this.learn(def.key, 'write');
  }

  report(): GithubPermissionReport | null {
    const parsed = githubPermissionReportSchema.safeParse(readSetting(this.deps.db, REPORT_KEY));
    return parsed.success ? parsed.data : null;
  }

  clearReport(): void {
    writeSetting(this.deps.db, REPORT_KEY, null, this.deps.now());
    writeSetting(this.deps.db, LEARNED_KEY, {}, this.deps.now());
    this.deps.alerts.resolve(EXPIRY_ALERT);
  }

  /** Reads what the token may do (scopes or probe calls) and its expiry. */
  async check(): Promise<GithubPermissionReport> {
    if (!this.deps.github.hasToken()) throw new HttpError(409, 'conflict');
    try {
      await this.client.user();
    } catch (err) {
      throw this.fail(err);
    }
    const info = this.client.tokenInfo;
    const probeRepo = this.deps.github.repoList()[0] ?? null;
    const warnings: string[] = [];
    let rows: PermissionRow[];
    let tokenKind: GithubPermissionReport['tokenKind'];
    if (info.scopes !== null) {
      tokenKind = 'classic';
      const scopes = info.scopes;
      rows = PERMISSIONS.map((def) => {
        const have = classicLevel(scopes, def.key);
        return this.row(def, have);
      });
      warnings.push(
        'Klassisches Token: gilt für alle Repos des Kontos. Empfohlen ist ein Fine-grained Token nur für ausgewählte Repos.',
      );
      for (const s of scopes) {
        const hit = BROAD_SCOPES.find(([re]) => re.test(s));
        if (hit) warnings.push(`Zu breites Recht ${hit[1]}`);
      }
    } else {
      tokenKind = 'fine_grained';
      const learned = this.learned();
      rows = [];
      for (const def of PERMISSIONS) {
        let have: PermissionRow['have'] = 'unknown';
        if (probeRepo && def.probe !== null) {
          const status = await this.client.probe(`${repoPath(probeRepo.fullName)}${def.probe}`);
          have = status === 200 ? 'read' : status === 403 ? 'none' : 'unknown';
          if (def.key === 'metadata' && status === 404) have = 'none';
        }
        if (def.need === 'write' && have !== 'none') {
          const l = learned[def.key];
          if (l === 'write') have = 'write';
          else if (l === 'no_write') have = 'read';
          else if (have === 'read') have = 'unknown';
        }
        rows.push(this.row(def, have));
      }
      if (!probeRepo)
        warnings.push('Noch kein Repo verfolgt: Rechte zeigen sich nach dem ersten Repo.');
      if (rows.some((r) => r.need === 'write' && r.verdict === 'unknown'))
        warnings.push(
          'Schreibrechte zeigen sich beim ersten schreibenden Aufruf (GitHub verrät sie vorher nicht).',
        );
    }
    if (rows.some((r) => r.verdict === 'too_much'))
      warnings.push(
        'Das Token hat Administration-Rechte. Die Zentrale braucht sie nie: Token neu anlegen.',
      );
    const now = this.deps.now();
    if (info.expiresAt === null && tokenKind === 'fine_grained')
      warnings.push('Token ohne Ablaufdatum. Empfohlen: 90 Tage.');
    this.expiryAlert(info.expiresAt, now);
    const report: GithubPermissionReport = {
      tokenKind,
      checkedAt: new Date(now).toISOString(),
      probeRepo: probeRepo?.fullName ?? null,
      expiresAt: info.expiresAt === null ? null : new Date(info.expiresAt).toISOString(),
      scopes: info.scopes ?? [],
      rows,
      warnings: warnings.slice(0, 20),
    };
    writeSetting(this.deps.db, REPORT_KEY, report, now);
    return report;
  }

  private row(def: PermDef, have: PermissionRow['have']): PermissionRow {
    return {
      key: def.key,
      label: def.label,
      need: def.need,
      optional: def.optional,
      have,
      verdict: verdict(def, have),
      purpose: def.purpose,
    };
  }

  private expiryAlert(expiresAt: number | null, now: number): void {
    if (expiresAt === null || expiresAt - now > EXPIRY_WARN_MS) {
      this.deps.alerts.resolve(EXPIRY_ALERT);
      return;
    }
    const days = Math.max(0, Math.ceil((expiresAt - now) / DAY_MS));
    this.deps.alerts.raise(
      EXPIRY_ALERT,
      'warn',
      days === 0
        ? 'GitHub-Token ist abgelaufen'
        : `GitHub-Token läuft in ${days} ${days === 1 ? 'Tag' : 'Tagen'} ab`,
      'Neues Fine-grained Token anlegen und unter Einstellungen → GitHub eintragen.',
      null,
      'github',
    );
  }

  // ---- pull requests --------------------------------------------------------------

  async pulls(): Promise<{
    pulls: PullSummary[];
    errors: { repoFullName: string; reason: string }[];
  }> {
    if (!this.deps.github.hasToken()) return { pulls: [], errors: [] };
    const pulls: PullSummary[] = [];
    const errors: { repoFullName: string; reason: string }[] = [];
    for (const repo of this.deps.github.repoList()) {
      try {
        pulls.push(...(await this.repoPulls(repo)));
      } catch (err) {
        if (!(err instanceof GithubError)) throw err;
        errors.push({ repoFullName: repo.fullName, reason: err.reason });
        if (err.kind === 'unauthorized' || err.kind === 'rate_limited') break;
      }
    }
    pulls.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { pulls, errors };
  }

  private async repoPulls(repo: GithubRepoRow): Promise<PullSummary[]> {
    const base = repoPath(repo.fullName);
    const list = await this.client.send(
      'GET',
      `${base}/pulls?state=open&per_page=${MAX_PULLS_PER_REPO}`,
      (j) => z.array(pullItemSchema).parse(j).slice(0, MAX_PULLS_PER_REPO),
      { etag: true },
    );
    const out: PullSummary[] = [];
    for (const p of list) out.push(await this.pullSummary(repo, p.number, true));
    return out;
  }

  private async pullSummary(repo: GithubRepoRow, n: number, etag: boolean): Promise<PullSummary> {
    const base = repoPath(repo.fullName);
    const d = await this.client.send(
      'GET',
      `${base}/pulls/${n}`,
      (j) => pullDetailSchema.parse(j),
      {
        etag,
      },
    );
    const reviews = await this.client.send(
      'GET',
      `${base}/pulls/${n}/reviews?per_page=100`,
      (j) => reviewsSchema.parse(j),
      { etag: true },
    );
    let ci: CiStatus = 'off';
    try {
      ci = await this.client.send(
        'GET',
        `${base}/actions/runs?head_sha=${d.head.sha}&per_page=100`,
        (j) => ciOf(reduceRuns(j).filter((r) => r.headSha === d.head.sha)),
        { etag },
      );
    } catch (err) {
      if (!(err instanceof GithubError) || (err.kind !== 'forbidden' && err.kind !== 'not_found'))
        throw err;
    }
    const latest = new Map<string, string>();
    for (const r of reviews) {
      if (r.state === 'COMMENTED' || r.state === 'PENDING') continue;
      latest.set(r.user?.login ?? '?', r.state);
    }
    const states = [...latest.values()];
    const review: PullSummary['review'] = states.includes('CHANGES_REQUESTED')
      ? 'changes_requested'
      : states.includes('APPROVED')
        ? 'approved'
        : (d.requested_reviewers?.length ?? 0) > 0
          ? 'pending'
          : 'none';
    const mergeable = d.mergeable ?? null;
    const conflict = mergeable === false && d.mergeable_state === 'dirty';
    const writeEnabled = this.deps.github.writeEnabled(repo.id);
    const draft = d.draft === true;
    const block = !writeEnabled
      ? 'Schreibzugriff für dieses Repo ist aus'
      : d.state !== 'open'
        ? 'PR ist nicht mehr offen'
        : draft
          ? 'Entwurf'
          : ci === 'crit'
            ? 'CI ist nicht grün'
            : ci === 'busy'
              ? 'CI läuft noch'
              : conflict
                ? 'Konflikt mit dem Ziel-Branch'
                : mergeable === null
                  ? 'GitHub prüft noch, ob das Mergen geht'
                  : mergeable === false
                    ? 'GitHub erlaubt das Mergen nicht'
                    : d.mergeable_state === 'blocked'
                      ? 'Branch-Schutz verlangt noch etwas (z. B. ein Review)'
                      : null;
    return {
      repoId: repo.id,
      repoFullName: repo.fullName,
      number: d.number,
      title: clip(d.title, 300),
      author: clip(d.user?.login ?? '', 100),
      headRef: clip(d.head.ref, 255),
      baseRef: clip(d.base.ref, 255),
      headSha: d.head.sha,
      draft,
      createdAt: isoOr(d.created_at) ?? new Date(0).toISOString(),
      htmlUrl: httpsUrl(d.html_url, `https://github.com/${repo.fullName}/pull/${d.number}`),
      ci,
      review,
      mergeable,
      conflict,
      writeEnabled,
      canMerge: block === null,
      mergeBlock: block,
    };
  }

  /** Merges a PR with the repo's merge method; only if CI is green and GitHub says mergeable. */
  async merge(repoId: string, n: number): Promise<{ merged: boolean; sha: string | null }> {
    const repo = this.writable(repoId);
    try {
      const pr = await this.pullSummary(repo, n, false);
      if (!pr.canMerge) {
        this.audit('github.pull_merge_refused', repoId, { number: n, reason: pr.mergeBlock });
        throw new HttpError(409, 'ci_not_green', undefined, pr.mergeBlock ?? undefined);
      }
      const info = await this.client.repo(repo.fullName);
      const method = info.mergeMethods?.[0] ?? 'merge';
      const res = await this.client.send(
        'PUT',
        `${repoPath(repo.fullName)}/pulls/${n}/merge`,
        (j) => mergeResultSchema.parse(j),
        { body: { merge_method: method, sha: pr.headSha } },
      );
      this.learnWrite('pull.merge');
      const sha = res.sha && /^[0-9a-f]{40}$/.test(res.sha) ? res.sha : null;
      this.audit('github.pull_merged', repoId, {
        repo: repo.fullName,
        number: n,
        method,
        sha,
        result: res.merged === true ? 'merged' : 'not_merged',
      });
      this.deps.github.poll().catch(() => undefined);
      return { merged: res.merged === true, sha };
    } catch (err) {
      if (!(err instanceof HttpError && err.code === 'ci_not_green'))
        this.audit('github.pull_merge_failed', repoId, {
          repo: repo.fullName,
          number: n,
          error: kindOf(err),
        });
      throw this.fail(err);
    }
  }

  async updateBranch(repoId: string, n: number): Promise<void> {
    const repo = this.writable(repoId);
    try {
      const pr = await this.pullSummary(repo, n, false);
      await this.client.send(
        'PUT',
        `${repoPath(repo.fullName)}/pulls/${n}/update-branch`,
        () => null,
        {
          body: { expected_head_sha: pr.headSha },
          ok: [202],
        },
      );
      this.learnWrite('pull.update');
      this.audit('github.pull_updated', repoId, { repo: repo.fullName, number: n, result: 'ok' });
    } catch (err) {
      this.audit('github.pull_update_failed', repoId, {
        repo: repo.fullName,
        number: n,
        error: kindOf(err),
      });
      throw this.fail(err);
    }
  }

  async close(repoId: string, n: number): Promise<void> {
    const repo = this.writable(repoId);
    try {
      await this.client.send('PATCH', `${repoPath(repo.fullName)}/pulls/${n}`, () => null, {
        body: { state: 'closed' },
      });
      this.learnWrite('pull.close');
      this.audit('github.pull_closed', repoId, { repo: repo.fullName, number: n, result: 'ok' });
    } catch (err) {
      this.audit('github.pull_close_failed', repoId, {
        repo: repo.fullName,
        number: n,
        error: kindOf(err),
      });
      throw this.fail(err);
    }
  }

  // ---- actions ----------------------------------------------------------------------

  async runs(repoId: string): Promise<WorkflowRunSummary[]> {
    const repo = this.repo(repoId);
    try {
      return await this.client.send(
        'GET',
        `${repoPath(repo.fullName)}/actions/runs?per_page=20`,
        (j) =>
          runListSchema
            .parse(j)
            .workflow_runs.slice(0, 20)
            .map((r) => ({
              id: r.id,
              runNumber: r.run_number ?? 0,
              name: clip(r.name ?? '', 200),
              workflowId: r.workflow_id,
              branch: clip(r.head_branch ?? '', 255),
              sha: r.head_sha,
              event: clip(r.event ?? '', 60),
              status: clip(r.status ?? '', 40),
              conclusion: r.conclusion ? clip(r.conclusion, 40) : null,
              ci: ciOfOne(r.status, r.conclusion),
              createdAt: isoOr(r.created_at) ?? new Date(0).toISOString(),
              htmlUrl: httpsUrl(r.html_url ?? '', `https://github.com/${repo.fullName}/actions`),
            })),
        { etag: true },
      );
    } catch (err) {
      throw this.fail(err);
    }
  }

  async jobs(repoId: string, runId: number): Promise<JobSummary[]> {
    const repo = this.repo(repoId);
    try {
      return await this.client.send(
        'GET',
        `${repoPath(repo.fullName)}/actions/runs/${runId}/jobs?per_page=50`,
        (j) =>
          jobListSchema
            .parse(j)
            .jobs.slice(0, 50)
            .map((x) => ({
              id: x.id,
              name: clip(x.name, 200),
              status: clip(x.status ?? '', 40),
              conclusion: x.conclusion ? clip(x.conclusion, 40) : null,
              ci: ciOfOne(x.status, x.conclusion),
              startedAt: isoOr(x.started_at),
              completedAt: isoOr(x.completed_at),
              steps: (x.steps ?? []).slice(0, 200).map((st) => ({
                name: clip(st.name, 200),
                ci: ciOfOne(st.status, st.conclusion),
              })),
            })),
        { etag: false },
      );
    } catch (err) {
      throw this.fail(err);
    }
  }

  async jobLog(repoId: string, jobId: number): Promise<{ lines: string[]; truncated: boolean }> {
    const repo = this.repo(repoId);
    try {
      const { text, cut } = await this.client.jobLog(repo.fullName, jobId);
      const tail = logTail(this.deps.github.scrubToken(text));
      return { lines: tail.lines, truncated: tail.truncated || cut };
    } catch (err) {
      throw this.fail(err);
    }
  }

  async rerunFailed(repoId: string, runId: number): Promise<void> {
    const repo = this.writable(repoId);
    try {
      await this.client.send(
        'POST',
        `${repoPath(repo.fullName)}/actions/runs/${runId}/rerun-failed-jobs`,
        () => null,
        { body: {}, ok: [201] },
      );
      this.learnWrite('run.rerun');
      this.audit('github.run_rerun', repoId, { repo: repo.fullName, runId, result: 'ok' });
    } catch (err) {
      this.audit('github.run_rerun_failed', repoId, {
        repo: repo.fullName,
        runId,
        error: kindOf(err),
      });
      throw this.fail(err);
    }
  }

  async workflows(repoId: string): Promise<WorkflowSummary[]> {
    const repo = this.repo(repoId);
    const base = repoPath(repo.fullName);
    try {
      const list = await this.client.send(
        'GET',
        `${base}/actions/workflows?per_page=50`,
        (j) => workflowListSchema.parse(j).workflows.slice(0, 50),
        { etag: true },
      );
      const out: WorkflowSummary[] = [];
      for (const w of list) {
        let inputs: WorkflowInput[] | null = null;
        if (WFILE_RE.test(w.path) && (w.state ?? 'active') === 'active') {
          try {
            const file = await this.client.send(
              'GET',
              `${base}/contents/${w.path}?ref=${encodeURIComponent(repo.defaultBranch)}`,
              (j) => contentSchema.parse(j),
              { etag: true },
            );
            inputs = dispatchInputs(Buffer.from(file.content, 'base64').toString('utf8'));
          } catch (err) {
            if (
              !(err instanceof GithubError) ||
              (err.kind !== 'not_found' && err.kind !== 'invalid')
            )
              throw err;
          }
        }
        out.push({
          id: w.id,
          name: clip(w.name, 200),
          path: clip(w.path, 200),
          state: clip(w.state ?? '', 40),
          dispatch: inputs !== null,
          inputs: inputs ?? [],
        });
      }
      return out;
    } catch (err) {
      throw this.fail(err);
    }
  }

  async dispatch(
    repoId: string,
    workflowId: number,
    req: { ref: string; inputs: Record<string, string | boolean | number> },
  ): Promise<void> {
    const repo = this.writable(repoId);
    const wf = (await this.workflows(repoId)).find((w) => w.id === workflowId);
    if (!wf) throw new HttpError(404, 'not_found');
    if (!wf.dispatch)
      throw new HttpError(409, 'conflict', undefined, 'Workflow hat kein workflow_dispatch');
    const inputs = checkDispatchInputs(wf.inputs, req.inputs);
    try {
      await this.client.send(
        'POST',
        `${repoPath(repo.fullName)}/actions/workflows/${workflowId}/dispatches`,
        () => null,
        { body: { ref: req.ref, inputs }, ok: [204] },
      );
      this.learnWrite('workflow.dispatch');
      this.audit('github.workflow_dispatch', repoId, {
        repo: repo.fullName,
        workflowId,
        ref: req.ref,
        inputs: Object.keys(inputs),
        result: 'ok',
      });
    } catch (err) {
      this.audit('github.workflow_dispatch_failed', repoId, {
        repo: repo.fullName,
        workflowId,
        error: kindOf(err),
      });
      throw this.fail(err);
    }
  }

  // ---- releases ---------------------------------------------------------------------

  private async tagShas(repo: GithubRepoRow): Promise<Map<string, string>> {
    const tags = await this.client.send(
      'GET',
      `${repoPath(repo.fullName)}/tags?per_page=100`,
      (j) => tagListSchema.parse(j),
      { etag: true },
    );
    return new Map(tags.map((t) => [t.name, t.commit.sha]));
  }

  async releases(repoId: string): Promise<{ releases: ReleaseSummary[]; nextTag: string }> {
    const repo = this.repo(repoId);
    try {
      const list = await this.client.send(
        'GET',
        `${repoPath(repo.fullName)}/releases?per_page=30`,
        (j) => z.array(releaseItemSchema).parse(j).slice(0, 30),
        { etag: true },
      );
      const shas = await this.tagShas(repo);
      const targets = this.deps.github.repoTargets(repoId);
      const releases: ReleaseSummary[] = list
        .filter((r) => TAG_RE.test(r.tag_name) && !r.tag_name.includes('..'))
        .map((r) => {
          const sha = shas.get(r.tag_name) ?? null;
          return {
            id: r.id,
            tag: r.tag_name,
            name: clip(r.name ?? r.tag_name, 200),
            sha,
            createdAt: isoOr(r.created_at) ?? new Date(0).toISOString(),
            htmlUrl: httpsUrl(r.html_url, `https://github.com/${repo.fullName}/releases`),
            draft: r.draft === true,
            prerelease: r.prerelease === true,
            liveOn: sha === null ? [] : targets.filter((t) => t.liveSha === sha).map((t) => t.id),
          };
        });
      return { releases, nextTag: nextReleaseTag([...shas.keys()], this.deps.now()) };
    } catch (err) {
      throw this.fail(err);
    }
  }

  /** Release of the LIVE commit of a target; notes from the commits since the last release. */
  async createRelease(repoId: string, targetId: string): Promise<ReleaseSummary> {
    const repo = this.writable(repoId);
    const target = this.deps.github.targetRow(targetId);
    if (!target || target.repoId !== repoId) throw new HttpError(404, 'not_found');
    const sha = target.liveSha;
    if (!sha) throw new HttpError(409, 'conflict', undefined, 'Auf diesem Ziel läuft noch nichts');
    try {
      const { releases, nextTag } = await this.releases(repoId);
      const lastSha = releases.find((r) => !r.draft && r.sha !== null)?.sha ?? null;
      const commits = this.deps.github.branchCommits(repoId, target.branch);
      const start = commits.findIndex((c) => c.sha === sha);
      const notes: string[] = [];
      if (start !== -1) {
        for (const c of commits.slice(start)) {
          if (c.sha === lastSha) break;
          // Foreign text: no mentions, no HTML.
          const msg = c.message.replace(/@/g, '@​').replace(/</g, '&lt;');
          notes.push(`- ${msg} (${shortSha(c.sha)})`);
          if (notes.length >= 30) break;
        }
      }
      const body = notes.length > 0 ? notes.join('\n') : `Stand ${shortSha(sha)}`;
      const created = await this.client.send(
        'POST',
        `${repoPath(repo.fullName)}/releases`,
        (j) => releaseItemSchema.parse(j),
        {
          body: {
            tag_name: nextTag,
            target_commitish: sha,
            name: nextTag,
            body,
            draft: false,
            prerelease: false,
          },
          ok: [201],
        },
      );
      this.learnWrite('release.create');
      this.audit('github.release_created', repoId, {
        repo: repo.fullName,
        tag: nextTag,
        sha,
        targetId,
        result: 'ok',
      });
      return {
        id: created.id,
        tag: nextTag,
        name: nextTag,
        sha,
        createdAt: isoOr(created.created_at) ?? new Date(this.deps.now()).toISOString(),
        htmlUrl: httpsUrl(created.html_url, `https://github.com/${repo.fullName}/releases`),
        draft: false,
        prerelease: false,
        liveOn: this.deps.github
          .repoTargets(repoId)
          .filter((t) => t.liveSha === sha)
          .map((t) => t.id),
      };
    } catch (err) {
      this.audit('github.release_failed', repoId, {
        repo: repo.fullName,
        targetId,
        error: kindOf(err),
      });
      throw this.fail(err);
    }
  }

  /**
   * Deploys a release tag on a target (also an older one: rollback to any
   * release). If it fails, the commit that was LIVE before goes back on
   * automatically (afterDeploy).
   */
  async releaseDeploy(targetId: string, tag: string): Promise<Deploy> {
    const target = this.deps.github.targetRow(targetId);
    if (!target) throw new HttpError(404, 'not_found');
    const repo = this.repo(target.repoId);
    let sha: string | undefined;
    try {
      sha = (await this.tagShas(repo)).get(tag);
    } catch (err) {
      throw this.fail(err);
    }
    if (sha === undefined) throw new HttpError(404, 'not_found');
    if (!this.deps.github.deployer.reserve(target.id)) throw new HttpError(409, 'busy');
    const current = this.deps.github.targetRow(target.id);
    if (!current) {
      this.deps.github.deployer.release(target.id);
      throw new HttpError(404, 'not_found');
    }
    const message = this.deps.github
      .branchCommits(repo.id, target.branch)
      .find((c) => c.sha === sha)?.message;
    try {
      return this.deps.github.deployer.start({
        target: current,
        repo,
        sha,
        trigger: 'release',
        actor: 'admin',
        message: message ?? `Release ${tag}`,
      });
    } catch (err) {
      this.deps.github.deployer.release(target.id);
      throw err;
    }
  }
}

function kindOf(err: unknown): string {
  if (err instanceof GithubError) return err.kind;
  if (err instanceof HttpError) return err.code;
  return 'internal';
}

function reduceRuns(j: unknown): WorkflowRun[] {
  return z
    .object({
      workflow_runs: z.array(
        z.object({
          id: z.number(),
          workflow_id: z.number(),
          head_sha: z.string(),
          status: z.string().nullish(),
          conclusion: z.string().nullish(),
          created_at: z.string(),
        }),
      ),
    })
    .parse(j)
    .workflow_runs.map((r) => ({
      id: r.id,
      workflowId: r.workflow_id,
      headSha: r.head_sha,
      status: r.status ?? '',
      conclusion: r.conclusion ?? null,
      createdAt: r.created_at,
    }));
}

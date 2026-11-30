import { isIPv4 } from 'node:net';
import { and, eq, like } from 'drizzle-orm';
import { z } from 'zod';
import {
  PROJECT_PORT_MAX,
  PROJECT_PORT_MIN,
  PROJECT_REVISIONS_KEPT,
  PROJECTS_MAX,
  PROJECTS_ROOT,
  projectConfigSchema,
  projectDetectionSchema,
  projectImageTag,
  projectInspectDataSchema,
  projectStatusDataSchema,
  proxySetDataSchema,
  type Project,
  type ProjectConfig,
  type ProjectDetectResponse,
  type ProjectDomainStatus,
  type ProjectInspectData,
  type ProjectLogResponse,
  type ProjectRevision,
  type ProjectStatus,
  type ProjectStatusData,
  type ProjectTrigger,
  type ProxyRoute,
  type ProxyRouteStatus,
  type RevisionStatus,
} from '@hz/shared';
import { RpcError, type StreamChunk } from '../agents/hub.js';
import { valueProblem } from '../appstore/render.js';
import { sanitizeReason } from '../checks/service.js';
import { randomToken } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import { containers, servers, type ServerRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import type { DomainService } from '../domains/service.js';
import type { FeatureContext } from '../features.js';
import { rpcReason } from '../games/service.js';
import { HttpError } from '../http/errors.js';
import { timeZone } from '../timezone.js';
import { recipeForKind, detectProject, type Recipe } from './detect.js';
import { redact, StreamRedactor } from './redact.js';
import {
  checkRepoCompose,
  checkSlotCompose,
  labelled,
  otherSlot,
  RecipeError,
  renderDockerfile,
  renderRepoEnv,
  renderSlotCompose,
  renderSlotEnv,
  type RuntimeTemplates,
  type Slot,
  type SlotRun,
} from './recipes.js';

/**
 * M28 Projekte hosten (packages/shared/src/api/projects.ts). Projects live in the
 * settings table (key projects.v1, no migration); secrets AES-256-GCM encrypted.
 *
 * Deploy of a commit (one at a time per project, in the background):
 *   project.inspect (fetch, read the commit) -> recipe of the confirmed kind ->
 *   project.build (fixed recipe, limits) -> compose.write + compose.up of the M21-checked
 *   compose file with the old and the new revision (two slots a/b, two host ports on the
 *   Tailscale IP) -> health gate (HTTP path or "runs 60 s" for workers) -> switch: the
 *   compose file keeps only the new slot (compose removes the old container) and the
 *   proxy points to the new port. A failed build or gate never touches the old
 *   revision: it keeps running and an alert says why. Workers are stopped before the
 *   new revision starts (a bot must not run twice) and brought back on failure.
 */

export const SETTINGS_KEY = 'projects.v1';
export const LOG_KEY_PREFIX = 'projects.log.';
export const SECRETS_AAD = 'projects.secrets';
export const SLOT_ENV_AAD = 'projects.slot_env';
export const OWNER_PREFIX = 'project:';
export const POLL_MS = 5 * 60_000;
export const PROXY_TICK_MS = 60_000;
export const WORKER_GATE_MS = 60_000;
/** Shorter secrets would turn every match in the log into ***. */
export const SECRET_MIN = 4;
export const CORE_HOST_DOMAIN =
  'Auf dem Server der Zentrale gibt es keine Projekt-Domain: der Projekt-Proxy bräuchte Port 443, den tailscale serve für die Zentrale belegt. Anderen Server wählen oder ohne Domain im Tailnet betreiben.';
const GATE_TICK_MS = 3_000;
const LOG_MAX_BYTES = 256 * 1024;
const LOG_KEEP_BYTES = 64 * 1024;
const INSPECT_TIMEOUT_MS = 12 * 60_000;
const WRITE_TIMEOUT_MS = 30_000;
const UP_TIMEOUT_MS = 15 * 60_000;
const DOWN_TIMEOUT_MS = 5 * 60_000;
const STATUS_TIMEOUT_MS = 30_000;
const PROXY_TIMEOUT_MS = 6 * 60_000;

const shaRe = /^[0-9a-f]{40}$/;
const slotSchema = z.object({
  sha: z.string().regex(shaRe),
  image: z.string().max(80),
  envEnc: z.string().nullable(),
  /** kind compose: the checked compose file of this revision (rollback without fetch). */
  compose: z
    .string()
    .max(256 * 1024)
    .nullable()
    .default(null),
});
type StoredSlot = z.infer<typeof slotSchema>;

const revisionSchema = z.object({
  sha: z.string().regex(shaRe),
  status: z.enum(['building', 'starting', 'live', 'failed', 'previous']),
  trigger: z.enum(['create', 'manual', 'push', 'rollback']),
  startedAt: z.number().int(),
  finishedAt: z.number().int().nullable(),
  summary: z.string().max(300).nullable(),
});

const storedSchema = z.object({
  id: z.string(),
  name: z.string(),
  serverId: z.string(),
  repoUrl: z.string(),
  branch: z.string(),
  keyName: z.string().nullable(),
  config: projectConfigSchema,
  detection: projectDetectionSchema.nullable(),
  vars: z.record(z.string(), z.string()),
  secretsEnc: z.string().nullable(),
  ports: z.object({ a: z.number().int(), b: z.number().int() }),
  slots: z.object({ a: slotSchema.nullable(), b: slotSchema.nullable() }),
  live: z.enum(['a', 'b']).nullable(),
  status: z.enum(['new', 'deploying', 'running', 'stopped', 'failed', 'removing']),
  lastError: z.string().max(300).nullable(),
  revisions: z.array(revisionSchema),
  lastFailedSha: z.string().nullable(),
  certId: z.string().nullable(),
  proxyStatus: z.enum(['ok', 'waiting_cert', 'refused', 'pending']).nullable(),
  domainError: z.string().max(200).nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type StoredProject = z.infer<typeof storedSchema>;

interface RunLog {
  chunks: { channel: 'stdout' | 'stderr' | 'progress'; text: string }[];
  bytes: number;
  running: boolean;
  secrets: string[];
  redactor: StreamRedactor;
}

export interface CreateInput {
  name: string;
  serverId: string;
  repoUrl: string;
  branch: string;
  config: ProjectConfig;
  deploy: boolean;
}

export interface EnvInput {
  vars: Record<string, string>;
  secrets: Record<string, string | null>;
  restart: boolean;
}

export interface ProjectsDeps {
  templates: RuntimeTemplates;
  domains: DomainService | null;
  /** Tests: shorter gate waits. */
  gateTickMs?: number;
  workerGateMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** CI of a commit (GitHub module, app.ts setCi); null = no CI known. */
  ci?: CiLookup;
}

/** 'ok' | 'crit' | 'busy' | 'off' like the M5 CI state; null: unknown, deploy as without CI. */
export type CiLookup = (
  repoUrl: string,
  sha: string,
) => Promise<'ok' | 'crit' | 'busy' | 'off' | null>;

export const CI_TICK_MS = 30_000;
export const CI_WAIT_MS = 30 * 60_000;

/** owner/repo of a GitHub link (https or git@), else null. */
export function githubFullName(url: string): string | null {
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(
      url,
    );
  return m ? `${m[1]}/${m[2]}` : null;
}

class DeployFailed extends Error {
  constructor(readonly summary: string) {
    super(summary);
  }
}

const clip = (s: string, n = 300): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Directory of the compose files (compose.write / compose.up / compose.down). */
export const runDir = (name: string): string => `${PROJECTS_ROOT}${name}/hzp-${name}`;
export const appIdOf = (name: string): string => `hzp-${name}`;
export const certNameOf = (name: string): string => `project-${name}`;
export const keyNameOf = (name: string): string => `project-${name}`;

export class ProjectService {
  private projects = new Map<string, StoredProject>();
  private readonly busy = new Set<string>();
  private readonly logs = new Map<string, RunLog>();
  private readonly tracked = new Set<Promise<void>>();
  private readonly proxySent = new Map<string, string>();
  private enabled: boolean;
  private stopped = false;

  constructor(
    private readonly ctx: FeatureContext,
    private readonly deps: ProjectsDeps,
  ) {
    this.enabled = ctx.modules.enabled('projects');
    this.load();
  }

  // ---- storage -------------------------------------------------------------------------

  private load(): void {
    const raw = readSetting(this.ctx.db, SETTINGS_KEY);
    const list = z.array(z.unknown()).catch([]).parse(raw);
    for (const item of list) {
      const p = storedSchema.safeParse(item);
      if (!p.success) continue;
      // A deploy that ran while the core stopped did not finish.
      if (p.data.status === 'deploying') {
        p.data.status = p.data.live ? 'running' : 'failed';
        p.data.lastError = 'Deploy durch Neustart der Zentrale abgebrochen';
        for (const r of p.data.revisions)
          if (r.status === 'building' || r.status === 'starting') {
            r.status = 'failed';
            r.summary = 'Abgebrochen (Neustart der Zentrale)';
          }
      }
      if (p.data.status === 'removing') p.data.status = 'failed';
      this.projects.set(p.data.id, p.data);
    }
  }

  private save(): void {
    writeSetting(this.ctx.db, SETTINGS_KEY, [...this.projects.values()], this.ctx.now());
  }

  private update(p: StoredProject, patch: Partial<StoredProject>): void {
    Object.assign(p, patch, { updatedAt: this.ctx.now() });
    this.save();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
  }

  // ---- reads ---------------------------------------------------------------------------

  private requireRow(id: string): StoredProject {
    const p = this.projects.get(id);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  }

  private server(id: string): ServerRow | undefined {
    return this.ctx.db.select().from(servers).where(eq(servers.id, id)).get();
  }

  /** Server with the core container (hz.role=core in its inventory), like M17 updates. */
  hostsCore(serverId: string): boolean {
    return this.ctx.db
      .select({ info: containers.infoJson })
      .from(containers)
      .where(and(eq(containers.serverId, serverId), like(containers.infoJson, '%"role":"core"%')))
      .all()
      .some((r) => {
        try {
          return (JSON.parse(r.info) as { role?: unknown }).role === 'core';
        } catch {
          return false;
        }
      });
  }

  /** A domain on the core's server or one another project already uses is refused. */
  private checkDomain(serverId: string, domain: ProjectConfig['domain'], selfId: string | null) {
    if (!domain) return;
    if (this.hostsCore(serverId))
      throw new HttpError(400, 'invalid_input', undefined, CORE_HOST_DOMAIN);
    const dup = [...this.projects.values()].some(
      (o) => o.id !== selfId && o.config.domain?.name === domain.name,
    );
    if (dup)
      throw new HttpError(409, 'exists', undefined, 'Diese Domain nutzt schon ein anderes Projekt');
  }

  private tsIp(server: ServerRow | undefined): string | null {
    const ip = server?.tailscaleIp ?? null;
    return ip !== null && isIPv4(ip) ? ip : null;
  }

  private secretsOf(p: StoredProject): Record<string, string> {
    if (p.secretsEnc === null) return {};
    const parsed = z
      .record(z.string(), z.string())
      .safeParse(JSON.parse(this.ctx.box.decrypt(p.secretsEnc, SECRETS_AAD)) as unknown);
    return parsed.success ? parsed.data : {};
  }

  private slotEnv(slot: StoredSlot): Record<string, string> {
    if (slot.envEnc === null) return {};
    const parsed = z
      .record(z.string(), z.string())
      .safeParse(JSON.parse(this.ctx.box.decrypt(slot.envEnc, SLOT_ENV_AAD)) as unknown);
    return parsed.success ? parsed.data : {};
  }

  private secretValues(p: StoredProject): string[] {
    const values = new Set(Object.values(this.secretsOf(p)));
    for (const s of [p.slots.a, p.slots.b]) {
      if (!s) continue;
      const env = this.slotEnv(s);
      for (const [k, v] of Object.entries(env))
        if (!(k in p.vars) || p.vars[k] !== v) values.add(v);
    }
    return [...values].filter((v) => v.length >= 4);
  }

  private domainStatus(p: StoredProject): ProjectDomainStatus | null {
    const d = p.config.domain;
    if (!d) return null;
    const domains = this.deps.domains;
    let dns: ProjectDomainStatus['dns'] = 'missing';
    let cert: ProjectDomainStatus['cert'] = 'missing';
    let lastError = p.domainError;
    if (domains?.isEnabled()) {
      const rec = domains.relayRecord(`${OWNER_PREFIX}${p.id}`, 'A');
      if (rec) {
        dns = rec.status;
        if (rec.lastError) lastError = lastError ?? rec.lastError;
      }
      if (p.certId) {
        try {
          const c = domains.certificate(p.certId);
          cert = c.status;
          if (c.lastError) lastError = lastError ?? c.lastError;
        } catch {
          cert = 'missing';
        }
      }
    } else {
      lastError = lastError ?? 'Modul Domains ist aus';
    }
    return {
      name: d.name,
      public: d.public,
      dns,
      cert,
      proxy: p.proxyStatus ?? 'pending',
      url: `https://${d.name}`,
      lastError: lastError === null ? null : clip(lastError, 200),
    };
  }

  private toProject(p: StoredProject, server?: ServerRow): Project {
    const s = server ?? this.server(p.serverId);
    const ip = this.tsIp(s);
    const liveSlot = p.live ? p.slots[p.live] : null;
    const port = p.live ? (p.config.kind === 'compose' ? p.ports.a : p.ports[p.live]) : null;
    const rows = this.ctx.db
      .select()
      .from(containers)
      .where(
        and(eq(containers.serverId, p.serverId), eq(containers.composeProject, appIdOf(p.name))),
      )
      .all();
    return {
      id: p.id,
      name: p.name,
      serverId: p.serverId,
      serverName: (s?.name ?? p.serverId).slice(0, 64),
      repoUrl: p.repoUrl,
      branch: p.branch,
      config: p.config,
      detection: p.detection,
      status: p.status,
      liveSha: liveSlot?.sha ?? null,
      tailnetUrl:
        !p.config.worker && ip !== null && port !== null && liveSlot
          ? `http://${ip}:${port}`
          : null,
      domain: this.domainStatus(p),
      vars: { ...p.vars },
      secretKeys: Object.keys(this.secretsOf(p)).sort(),
      revisions: p.revisions.map((r) => ({ ...r }) satisfies ProjectRevision),
      containers: rows.slice(0, 20).map((c) => ({
        name: c.name.slice(0, 128),
        state: c.state.slice(0, 32),
        cpuPercent: c.cpu,
        memBytes: c.memBytes,
      })),
      lastError: p.lastError,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  list(): Project[] {
    const byId = new Map(
      this.ctx.db
        .select()
        .from(servers)
        .all()
        .map((s) => [s.id, s]),
    );
    return [...this.projects.values()]
      .sort((a, b) => a.name.localeCompare(b.name, 'de'))
      .map((p) => this.toProject(p, byId.get(p.serverId)));
  }

  get(id: string): Project {
    return this.toProject(this.requireRow(id));
  }

  log(id: string): ProjectLogResponse {
    const p = this.requireRow(id);
    const run = this.logs.get(p.id);
    if (run) return { running: run.running, chunks: run.chunks.map((c) => ({ ...c })) };
    const stored = z
      .object({
        chunks: z.array(
          z.object({ channel: z.enum(['stdout', 'stderr', 'progress']), text: z.string() }),
        ),
      })
      .safeParse(readSetting(this.ctx.db, `${LOG_KEY_PREFIX}${p.id}`));
    return { running: false, chunks: stored.success ? stored.data.chunks : [] };
  }

  // ---- create / detect -------------------------------------------------------------------

  private nameTaken(name: string, serverId: string): string | null {
    if ([...this.projects.values()].some((p) => p.name === name))
      return 'Diesen Projektnamen gibt es schon';
    const foreign = this.ctx.db
      .select({ project: containers.composeProject })
      .from(containers)
      .where(eq(containers.serverId, serverId))
      .all()
      .some((c) => c.project === appIdOf(name));
    return foreign ? 'Auf dem Server läuft schon ein Compose-Projekt mit diesem Namen' : null;
  }

  private requireServer(serverId: string): ServerRow {
    const server = this.server(serverId);
    if (!server) throw new HttpError(404, 'not_found');
    if (this.ctx.servers.isVirtual(serverId))
      throw new HttpError(400, 'invalid_input', undefined, 'Server ohne Agent');
    return server;
  }

  private async inspect(
    p: Pick<StoredProject, 'name' | 'repoUrl' | 'branch' | 'keyName' | 'serverId'>,
    sha?: string,
    fresh = false,
  ): Promise<ProjectInspectData> {
    const data = await this.ctx.hub.call(
      p.serverId,
      'project.inspect',
      {
        name: p.name,
        repoUrl: p.repoUrl,
        branch: p.branch,
        ...(sha ? { sha } : {}),
        ...(p.keyName ? { keyName: p.keyName } : {}),
        fresh,
      },
      { timeoutMs: INSPECT_TIMEOUT_MS },
    );
    const parsed = projectInspectDataSchema.safeParse(data);
    if (!parsed.success) throw new DeployFailed('Antwort des Agents unlesbar');
    return parsed.data;
  }

  private async ensureKey(serverId: string, name: string): Promise<string | null> {
    try {
      const r = (await this.ctx.hub.call(serverId, 'deploy.key', { name: keyNameOf(name) })) as {
        publicKey?: unknown;
      };
      return typeof r.publicKey === 'string' ? r.publicKey.slice(0, 600) : null;
    } catch {
      return null;
    }
  }

  async detect(input: {
    name: string;
    serverId: string;
    repoUrl: string;
    branch: string;
  }): Promise<ProjectDetectResponse> {
    this.requireServer(input.serverId);
    const taken = this.nameTaken(input.name, input.serverId);
    if (taken) throw new HttpError(409, 'exists', undefined, taken);
    if (!this.ctx.hub.isConnected(input.serverId)) throw new HttpError(409, 'agent_offline');
    // One "Erkennen" per server at a time (each one fetches a repo there).
    if (this.detecting.has(input.serverId)) throw new HttpError(409, 'busy');
    this.detecting.add(input.serverId);
    try {
      return await this.detectOn(input);
    } finally {
      this.detecting.delete(input.serverId);
    }
  }

  private readonly detecting = new Set<string>();

  private async detectOn(input: {
    name: string;
    serverId: string;
    repoUrl: string;
    branch: string;
  }): Promise<ProjectDetectResponse> {
    const ssh = input.repoUrl.startsWith('git@');
    const deployKey = ssh ? await this.ensureKey(input.serverId, input.name) : null;
    let data: ProjectInspectData;
    try {
      data = await this.inspect(
        { ...input, keyName: ssh ? keyNameOf(input.name) : null },
        undefined,
        true,
      );
    } catch (err) {
      const reason = err instanceof DeployFailed ? err.summary : rpcReason(err, 'Repo holen');
      return {
        sha: null,
        detection: null,
        problems: [clip(ssh ? `${reason}. Ist der Deploy-Key im Repo hinterlegt?` : reason)],
        deployKey,
      };
    }
    const recipe = detectProject(data);
    return { sha: data.sha, detection: recipe.detection, problems: recipe.problems, deployKey };
  }

  private allocatePorts(serverId: string): { a: number; b: number } {
    const used = new Set<number>();
    for (const p of this.projects.values()) {
      if (p.serverId !== serverId) continue;
      used.add(p.ports.a);
      used.add(p.ports.b);
    }
    const st = this.ctx.db
      .select({ ports: containers.portsJson })
      .from(containers)
      .where(eq(containers.serverId, serverId))
      .all();
    for (const r of st) {
      const list = z
        .array(z.object({ publicPort: z.number().optional() }).loose())
        .catch([])
        .parse(JSON.parse(r.ports) as unknown);
      for (const x of list) if (typeof x.publicPort === 'number') used.add(x.publicPort);
    }
    for (let port = PROJECT_PORT_MIN; port < PROJECT_PORT_MAX; port += 2) {
      if (!used.has(port) && !used.has(port + 1)) return { a: port, b: port + 1 };
    }
    throw new HttpError(409, 'conflict', undefined, 'Keine freien Projekt-Ports mehr');
  }

  create(input: CreateInput): Project {
    if (this.projects.size >= PROJECTS_MAX)
      throw new HttpError(409, 'conflict', undefined, `Höchstens ${PROJECTS_MAX} Projekte`);
    const server = this.requireServer(input.serverId);
    const taken = this.nameTaken(input.name, input.serverId);
    if (taken) throw new HttpError(409, 'exists', undefined, taken);
    if (this.tsIp(server) === null)
      throw new HttpError(400, 'invalid_input', undefined, 'Tailscale-IP des Servers unbekannt');
    this.checkDomain(input.serverId, input.config.domain, null);
    const now = this.ctx.now();
    const p: StoredProject = {
      id: randomToken(12),
      name: input.name,
      serverId: input.serverId,
      repoUrl: input.repoUrl,
      branch: input.branch,
      keyName: input.repoUrl.startsWith('git@') ? keyNameOf(input.name) : null,
      config: input.config,
      detection: null,
      vars: {},
      secretsEnc: null,
      ports: this.allocatePorts(input.serverId),
      slots: { a: null, b: null },
      live: null,
      status: 'new',
      lastError: null,
      revisions: [],
      lastFailedSha: null,
      certId: null,
      proxyStatus: null,
      domainError: null,
      createdAt: now,
      updatedAt: now,
    };
    this.projects.set(p.id, p);
    this.save();
    this.audit('project.created', p.id, {
      name: p.name,
      serverId: p.serverId,
      repoUrl: p.repoUrl,
      branch: p.branch,
      kind: p.config.kind,
    });
    this.track(this.syncDomain(p));
    if (input.deploy) this.startDeploy(p, undefined, 'create');
    return this.get(p.id);
  }

  /** Whether `next` makes the domain public (step-up in the route). */
  needsStepUp(id: string, next: ProjectConfig): boolean {
    const p = this.requireRow(id);
    if (next.domain?.public !== true) return false;
    // Turning public on, or pointing an already public project at another name.
    return p.config.domain?.public !== true || p.config.domain.name !== next.domain.name;
  }

  updateConfig(id: string, config: ProjectConfig): Project {
    const p = this.requireRow(id);
    if (this.busy.has(p.id)) throw new HttpError(409, 'busy');
    this.checkDomain(p.serverId, config.domain, p.id);
    const prevDomain = p.config.domain;
    this.update(p, { config });
    this.audit('project.config_updated', p.id, {
      name: p.name,
      kind: config.kind,
      domain: config.domain?.name ?? null,
      public: config.domain?.public ?? false,
    });
    if (JSON.stringify(prevDomain) !== JSON.stringify(config.domain)) {
      this.update(p, { proxyStatus: null, domainError: null });
      this.track(this.syncDomain(p, prevDomain?.name ?? null));
    }
    this.track(this.syncProxies());
    return this.get(p.id);
  }

  updateEnv(id: string, input: EnvInput): Project {
    const p = this.requireRow(id);
    for (const [k, v] of Object.entries(input.vars)) {
      const prob = valueProblem(v, 1000);
      if (prob) throw new HttpError(400, 'invalid_input', undefined, `Variable ${k} ${prob}`);
    }
    const kept = new Map(Object.entries(this.secretsOf(p)));
    for (const [k, v] of Object.entries(input.secrets)) {
      if (v === null) {
        kept.delete(k);
        continue;
      }
      const prob =
        v.length < SECRET_MIN ? `braucht mindestens ${SECRET_MIN} Zeichen` : valueProblem(v, 4096);
      if (prob) throw new HttpError(400, 'invalid_input', undefined, `Secret ${k} ${prob}`);
      kept.set(k, v);
    }
    const secrets: Record<string, string> = Object.fromEntries(kept);
    const clash = Object.keys(secrets).find((k) => k in input.vars);
    if (clash)
      throw new HttpError(400, 'invalid_input', undefined, `${clash} ist Variable und Secret`);
    this.update(p, {
      vars: { ...input.vars },
      secretsEnc:
        Object.keys(secrets).length === 0
          ? null
          : this.ctx.box.encrypt(JSON.stringify(secrets), SECRETS_AAD),
    });
    // Keys only, never values.
    this.audit('project.env_updated', p.id, {
      name: p.name,
      vars: Object.keys(input.vars).sort(),
      secrets: Object.keys(secrets).sort(),
    });
    if (input.restart && p.live && p.slots[p.live]) {
      this.startDeploy(p, p.slots[p.live]?.sha, 'manual');
    }
    return this.get(p.id);
  }

  // ---- deploy ----------------------------------------------------------------------------

  deploy(id: string, sha: string | undefined, trigger: ProjectTrigger): Project {
    const p = this.requireRow(id);
    if (trigger === 'rollback') {
      if (!sha || !p.revisions.some((r) => r.sha === sha))
        throw new HttpError(404, 'not_found', undefined, 'Revision unbekannt');
    }
    this.startDeploy(p, sha, trigger);
    return this.get(p.id);
  }

  private startDeploy(p: StoredProject, sha: string | undefined, trigger: ProjectTrigger): void {
    if (this.busy.has(p.id) || p.status === 'removing') throw new HttpError(409, 'busy');
    if (!this.ctx.hub.isConnected(p.serverId)) throw new HttpError(409, 'agent_offline');
    this.busy.add(p.id);
    this.update(p, { status: 'deploying', lastError: null });
    this.audit('project.deploy', p.id, { name: p.name, sha: sha ?? null, trigger });
    this.track(
      this.runDeploy(p, sha, trigger).finally(() => {
        this.busy.delete(p.id);
      }),
    );
  }

  private logStart(p: StoredProject): RunLog {
    const secrets = this.secretValues(p);
    const run: RunLog = {
      chunks: [],
      bytes: 0,
      running: true,
      secrets,
      redactor: new StreamRedactor(secrets),
    };
    this.logs.set(p.id, run);
    return run;
  }

  private push(run: RunLog, channel: RunLog['chunks'][number]['channel'], text: string): void {
    // Agent output may split a secret over two chunks: the redactor holds back a tail.
    const clean =
      channel === 'progress' ? redact(text, run.secrets) : run.redactor.push(channel, text);
    this.append(run, channel, clean);
  }

  private flushOutput(run: RunLog): void {
    for (const ch of run.redactor.channels()) {
      if (ch === 'stdout' || ch === 'stderr') this.append(run, ch, run.redactor.flush(ch));
    }
  }

  private append(run: RunLog, channel: RunLog['chunks'][number]['channel'], clean: string): void {
    if (clean === '') return;
    run.chunks.push({ channel, text: clean });
    run.bytes += Buffer.byteLength(clean, 'utf8');
    while (run.bytes > LOG_MAX_BYTES && run.chunks.length > 1) {
      const old = run.chunks.shift();
      if (old) run.bytes -= Buffer.byteLength(old.text, 'utf8');
    }
  }

  private progress(run: RunLog, text: string): void {
    this.push(run, 'progress', `${text}\n`);
  }

  private logEnd(p: StoredProject, run: RunLog): void {
    this.flushOutput(run);
    run.running = false;
    const keep: RunLog['chunks'] = [];
    let bytes = 0;
    for (let i = run.chunks.length - 1; i >= 0; i--) {
      const c = run.chunks[i];
      if (!c) continue;
      bytes += Buffer.byteLength(c.text, 'utf8');
      if (bytes > LOG_KEEP_BYTES) break;
      keep.unshift(c);
    }
    writeSetting(this.ctx.db, `${LOG_KEY_PREFIX}${p.id}`, { chunks: keep }, this.ctx.now());
  }

  private setRevision(
    p: StoredProject,
    sha: string,
    status: RevisionStatus,
    summary: string | null,
    trigger?: ProjectTrigger,
  ): void {
    const now = this.ctx.now();
    let rev = p.revisions.find(
      (r) => r.sha === sha && (r.status === 'building' || r.status === 'starting'),
    );
    if (!rev) {
      rev = {
        sha,
        status,
        trigger: trigger ?? 'manual',
        startedAt: now,
        finishedAt: null,
        summary,
      };
      p.revisions.unshift(rev);
    }
    rev.status = status;
    rev.summary = summary === null ? null : clip(summary);
    if (status === 'live' || status === 'failed') rev.finishedAt = now;
    if (status === 'live') {
      for (const r of p.revisions) if (r !== rev && r.status === 'live') r.status = 'previous';
    }
    // Keep the last N, but never drop the live one.
    while (p.revisions.length > PROJECT_REVISIONS_KEPT) {
      const idx = p.revisions.map((r) => r.status).lastIndexOf('previous');
      const drop = idx >= 0 && idx === p.revisions.length - 1 ? idx : p.revisions.length - 1;
      if (p.revisions[drop]?.status === 'live') break;
      p.revisions.splice(drop, 1);
    }
    this.update(p, {});
  }

  private envFor(p: StoredProject): Record<string, string> {
    return { ...p.vars, ...this.secretsOf(p) };
  }

  private async status(p: StoredProject): Promise<ProjectStatusData> {
    const data = await this.ctx.hub.call(
      p.serverId,
      'project.status',
      { name: p.name },
      {
        timeoutMs: STATUS_TIMEOUT_MS,
      },
    );
    const parsed = projectStatusDataSchema.safeParse(data);
    if (!parsed.success) throw new DeployFailed('Antwort des Agents unlesbar');
    return parsed.data;
  }

  private async writeAndUp(
    p: StoredProject,
    files: { compose: string; env: string },
  ): Promise<void> {
    const dir = runDir(p.name);
    await this.ctx.hub.call(
      p.serverId,
      'compose.write',
      { dir, files: { 'compose.yml': files.compose, '.env': files.env } },
      { timeoutMs: WRITE_TIMEOUT_MS },
    );
    await this.ctx.hub.call(p.serverId, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS });
  }

  /** Compose + env for the built kinds with these slots. */
  private slotFiles(p: StoredProject, slots: readonly SlotRun[], bindIp: string) {
    const appId = appIdOf(p.name);
    const compose = labelled(renderSlotCompose({ appId, config: p.config, slots }), appId);
    const keys = [...new Set(slots.flatMap((s) => Object.keys(s.env)))];
    const problems = checkSlotCompose(compose, appId, keys);
    if (problems.length > 0)
      throw new DeployFailed(`Compose-Prüfung: ${problems.slice(0, 2).join('; ')}`);
    const env = renderSlotEnv({ appId, bindIp, tz: timeZone(), ports: p.ports, slots });
    return { compose, env };
  }

  private slotRun(p: StoredProject, slot: Slot): SlotRun | null {
    const s = p.slots[slot];
    if (!s) return null;
    return { slot, image: s.image, env: this.slotEnv(s) };
  }

  private async build(p: StoredProject, run: RunLog, sha: string, recipe: Recipe): Promise<string> {
    const image = projectImageTag(p.name, sha);
    const st = await this.status(p);
    if (st.images.includes(image)) {
      this.progress(run, `Image ${image} ist schon gebaut`);
      return image;
    }
    let dockerfile: { source: 'repo' } | { source: 'generated'; content: string };
    if (p.config.kind === 'dockerfile') dockerfile = { source: 'repo' };
    else {
      const content = renderDockerfile(recipe, p.config, this.deps.templates);
      if (content === null) throw new DeployFailed('Kein Dockerfile');
      dockerfile = { source: 'generated', content };
    }
    this.progress(
      run,
      `Bauen (${dockerfile.source === 'repo' ? 'Dockerfile aus dem Repo' : 'Vorlage'})`,
    );
    const stream = this.ctx.hub.stream(
      p.serverId,
      'project.build',
      {
        name: p.name,
        sha,
        dockerfile,
        memoryMb: p.config.memoryMb,
        timeoutMin: p.config.buildTimeoutMin,
      },
      { timeoutMs: (p.config.buildTimeoutMin + 5) * 60_000 },
    );
    stream.on('data', (c: StreamChunk) => this.push(run, c.channel, c.chunk));
    const end = await stream.done;
    stream.removeAllListeners('data');
    this.flushOutput(run);
    if (end.code !== 0) {
      const reason =
        end.code === 124
          ? `Build nach ${p.config.buildTimeoutMin} Min abgebrochen`
          : end.error === 'disconnected'
            ? 'Verbindung zum Agent verloren'
            : `Build fehlgeschlagen${end.code > 0 ? ` (Exit ${end.code})` : ''}`;
      throw new DeployFailed(reason);
    }
    return image;
  }

  /** HTTP gate (web) or "runs 60 s" (worker). Resolves with null or a German reason. */
  private async gate(
    p: StoredProject,
    run: RunLog,
    slot: Slot | null,
    bindIp: string,
  ): Promise<string | null> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const tick = this.deps.gateTickMs ?? GATE_TICK_MS;
    if (p.config.worker) {
      const need = this.deps.workerGateMs ?? WORKER_GATE_MS;
      this.progress(run, `Prüfen: Container läuft ${Math.round(need / 1000)} s`);
      const service = slot ? `app-${slot}` : null;
      let since: { startedAt: string | null; restarts: number } | null = null;
      let waited = 0;
      while (waited <= need + p.config.healthTimeoutS * 1000) {
        const st = await this.status(p);
        const mine = st.containers.filter((c) => service === null || c.service === service);
        if (mine.length === 0) return 'Container fehlt';
        if (mine.some((c) => !c.running))
          return 'Container läuft nicht (beendet oder neu gestartet)';
        const first = mine[0];
        const key = {
          startedAt: first?.startedAt ?? null,
          restarts: mine.reduce((a, c) => a + c.restartCount, 0),
        };
        if (since && (since.startedAt !== key.startedAt || since.restarts !== key.restarts))
          return 'Container ist neu gestartet';
        since ??= key;
        if (waited >= need) return null;
        await sleep(tick);
        waited += tick;
      }
      return 'Zeitüberschreitung';
    }
    const port = p.config.kind === 'compose' || slot === null ? p.ports.a : p.ports[slot];
    const url = `http://${bindIp}:${port}${p.config.healthPath}`;
    this.progress(run, `Prüfen: HTTP ${p.config.healthPath} (bis ${p.config.healthTimeoutS} s)`);
    const deadline = p.config.healthTimeoutS * 1000;
    let waited = 0;
    let last = 'keine Antwort';
    while (waited <= deadline) {
      try {
        const r = (await this.ctx.hub.call(
          p.serverId,
          'check.http',
          { url, method: 'GET', expectStatusMin: 200, expectStatusMax: 399, timeoutMs: 5_000 },
          { timeoutMs: 10_000 },
        )) as { ok?: unknown; status?: unknown };
        if (r.ok === true) return null;
        last = typeof r.status === 'number' ? `HTTP ${r.status}` : 'keine Antwort';
      } catch (err) {
        if (err instanceof RpcError && (err.code === 'offline' || err.code === 'disconnected'))
          return 'Verbindung zum Agent verloren';
      }
      await sleep(tick);
      waited += tick;
    }
    return `Health-Check ${p.config.healthPath} nicht erfolgreich (${last})`;
  }

  /** Repo with CI (GitHub module on): red never deploys, running CI is waited for. */
  private async waitForCi(run: RunLog, repoUrl: string, sha: string): Promise<void> {
    const ci = this.ciLookup ?? this.deps.ci;
    if (!ci) return;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    for (let tries = 0; ; tries++) {
      let st: Awaited<ReturnType<CiLookup>>;
      try {
        st = await ci(repoUrl, sha);
      } catch {
        st = null;
      }
      if (st === 'crit') throw new DeployFailed('CI ist rot (GitHub Actions), nicht deployt');
      if (st !== 'busy') return;
      if (tries === 0) this.progress(run, 'Warte auf grüne CI (GitHub Actions)');
      if (this.stopped || tries >= CI_WAIT_MS / CI_TICK_MS)
        throw new DeployFailed('CI nach 30 Min nicht fertig');
      await sleep(CI_TICK_MS);
    }
  }

  private ciLookup: CiLookup | undefined;

  /** app.ts: CI through the GitHub module (only while it is on and has a token). */
  setCi(fn: CiLookup | undefined): void {
    this.ciLookup = fn;
  }

  private async runDeploy(
    p: StoredProject,
    wanted: string | undefined,
    trigger: ProjectTrigger,
  ): Promise<void> {
    const run = this.logStart(p);
    let sha: string | null = wanted ?? null;
    let started = false;
    const previousLive = p.live;
    const server = this.server(p.serverId);
    const bindIp = this.tsIp(server);
    try {
      if (bindIp === null) throw new DeployFailed('Tailscale-IP des Servers unbekannt');
      this.progress(run, `Repo holen (${p.branch})`);
      const data = await this.inspect(p, wanted);
      sha = data.sha;
      this.setRevision(p, sha, 'building', null, trigger);
      if (trigger !== 'rollback') await this.waitForCi(run, p.repoUrl, sha);
      const recipe = recipeForKind(p.config.kind, data);
      if (p.detection === null) this.update(p, { detection: detectProject(data).detection });
      if (recipe.problems.length > 0)
        throw new DeployFailed(recipe.problems.slice(0, 2).join('; '));
      const env = this.envFor(p);
      const envEnc =
        Object.keys(env).length === 0
          ? null
          : this.ctx.box.encrypt(JSON.stringify(env), SLOT_ENV_AAD);

      if (p.config.kind === 'compose') {
        const file = recipe.composeFile;
        const text = file ? data.files[file] : undefined;
        if (text === undefined) throw new DeployFailed('Compose-Datei nicht lesbar');
        const appId = appIdOf(p.name);
        let compose: string;
        try {
          compose = labelled(text, appId);
        } catch {
          throw new DeployFailed('Compose-Datei kann nicht gelesen werden');
        }
        const problems = checkRepoCompose(compose, appId, Object.keys(env));
        if (problems.length > 0)
          throw new DeployFailed(`Compose-Prüfung (M21): ${problems.slice(0, 2).join('; ')}`);
        const envText = renderRepoEnv({ appId, bindIp, tz: timeZone(), port: p.ports.a, env });
        this.setRevision(p, sha, 'starting', null);
        this.progress(run, 'Starten (Compose)');
        started = true;
        await this.writeAndUp(p, { compose, env: envText });
        const why = await this.gate(p, run, null, bindIp);
        if (why) throw new DeployFailed(why);
        p.slots.a = { sha, image: '', envEnc, compose };
        p.live = 'a';
      } else {
        const image = await this.build(p, run, sha, recipe);
        const slot: Slot = p.live ? otherSlot(p.live) : 'a';
        const fresh: SlotRun = { slot, image, env };
        const old = p.live ? this.slotRun(p, p.live) : null;
        // Workers: never two at once. Web: old and new side by side until the gate passed.
        const both = old && !p.config.worker ? [old, fresh] : [fresh];
        const files = this.slotFiles(p, both, bindIp);
        this.setRevision(p, sha, 'starting', null);
        this.progress(run, `Starten (Revision ${sha.slice(0, 7)}, Slot ${slot.toUpperCase()})`);
        started = true;
        await this.writeAndUp(p, files);
        const why = await this.gate(p, run, slot, bindIp);
        if (why) throw new DeployFailed(why);
        if (both.length > 1) {
          this.progress(run, 'Umschalten: alte Revision stoppen');
          await this.writeAndUp(p, this.slotFiles(p, [fresh], bindIp));
        }
        p.slots[slot] = { sha, image, envEnc, compose: null };
        p.live = slot;
      }
      this.setRevision(p, sha, 'live', 'Live');
      this.update(p, { status: 'running', lastError: null, lastFailedSha: null });
      this.progress(run, `Live: ${sha.slice(0, 7)}`);
      this.ctx.alerts.resolve(`project:${p.id}:deploy`, {
        title: `Projekt ${p.name} läuft wieder`,
        body: `Revision ${sha.slice(0, 7)} ist live.`,
      });
      this.audit('project.deployed', p.id, { name: p.name, sha, trigger });
      await this.cleanupImages(p);
      await this.syncProxies();
    } catch (err) {
      const summary = clip(
        redact(
          err instanceof DeployFailed
            ? err.summary
            : err instanceof RecipeError
              ? err.reason
              : rpcReason(err, sha ? 'Deploy' : 'Repo holen'),
          run.secrets,
        ),
      );
      this.progress(run, `Fehlgeschlagen: ${summary}`);
      if (started && bindIp !== null) await this.restoreOld(p, run, previousLive, bindIp);
      if (sha) this.setRevision(p, sha, 'failed', summary, trigger);
      this.update(p, {
        status: p.live ? 'running' : 'failed',
        lastError: summary,
        lastFailedSha: sha,
      });
      this.ctx.alerts.raise(
        `project:${p.id}:deploy`,
        'warn',
        `Projekt ${p.name}: Deploy fehlgeschlagen`,
        `${sha ? `Revision ${sha.slice(0, 7)}: ` : ''}${summary}${p.live ? ' Die alte Revision läuft weiter.' : ''}`,
        p.serverId,
        'container',
      );
      this.audit('project.deploy_failed', p.id, { name: p.name, sha, trigger, summary });
    } finally {
      this.logEnd(p, run);
    }
  }

  /** After a failed start: back to the revision that was live (or stop the new one). */
  private async restoreOld(
    p: StoredProject,
    run: RunLog,
    live: Slot | null,
    bindIp: string,
  ): Promise<void> {
    try {
      if (live && p.slots[live]) {
        this.progress(run, 'Alte Revision bleibt live');
        if (p.config.kind === 'compose') {
          const s = p.slots[live];
          if (s?.compose) {
            const env = this.slotEnv(s);
            await this.writeAndUp(p, {
              compose: s.compose,
              env: renderRepoEnv({
                appId: appIdOf(p.name),
                bindIp,
                tz: timeZone(),
                port: p.ports.a,
                env,
              }),
            });
          }
        } else {
          const old = this.slotRun(p, live);
          if (old) await this.writeAndUp(p, this.slotFiles(p, [old], bindIp));
        }
      } else {
        this.progress(run, 'Neue Revision stoppen');
        await this.ctx.hub.call(
          p.serverId,
          'compose.down',
          { dir: runDir(p.name) },
          { timeoutMs: DOWN_TIMEOUT_MS },
        );
      }
    } catch (err) {
      this.progress(
        run,
        `Zurückschalten fehlgeschlagen: ${redact(rpcReason(err, 'Compose'), run.secrets)}`,
      );
    }
  }

  private async cleanupImages(p: StoredProject): Promise<void> {
    const keep = [
      ...new Set(
        p.revisions
          .filter((r) => r.status === 'live' || r.status === 'previous')
          .map((r) => projectImageTag(p.name, r.sha)),
      ),
    ].slice(0, 20);
    try {
      await this.ctx.hub.call(
        p.serverId,
        'project.cleanup',
        { name: p.name, keep },
        { timeoutMs: 60_000 },
      );
    } catch {
      // Cleanup is best effort; the next deploy tries again.
    }
  }

  // ---- start / stop / restart -----------------------------------------------------------

  action(id: string, action: 'start' | 'stop' | 'restart'): Project {
    const p = this.requireRow(id);
    if (this.busy.has(p.id) || p.status === 'deploying' || p.status === 'removing')
      throw new HttpError(409, 'busy');
    if (!p.live) throw new HttpError(409, 'conflict', undefined, 'Noch keine Revision live');
    if (!this.ctx.hub.isConnected(p.serverId)) throw new HttpError(409, 'agent_offline');
    this.busy.add(p.id);
    this.audit(`project.${action}`, p.id, { name: p.name });
    const dir = runDir(p.name);
    this.track(
      (async () => {
        try {
          if (action !== 'start')
            await this.ctx.hub.call(
              p.serverId,
              'compose.down',
              { dir },
              { timeoutMs: DOWN_TIMEOUT_MS },
            );
          if (action === 'stop') {
            this.update(p, { status: 'stopped', lastError: null });
            return;
          }
          await this.ctx.hub.call(p.serverId, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS });
          this.update(p, { status: 'running', lastError: null });
        } catch (err) {
          this.update(p, {
            lastError: clip(
              redact(
                rpcReason(err, action === 'stop' ? 'Stoppen' : 'Starten'),
                this.secretValues(p),
              ),
            ),
          });
        } finally {
          this.busy.delete(p.id);
        }
      })(),
    );
    return this.get(p.id);
  }

  async runtimeLog(id: string): Promise<string> {
    const p = this.requireRow(id);
    if (!this.ctx.hub.isConnected(p.serverId)) throw new HttpError(409, 'agent_offline');
    let st: ProjectStatusData;
    try {
      st = await this.status(p);
    } catch (err) {
      throw new HttpError(502, 'agent_error', undefined, rpcReason(err, 'Status'));
    }
    const live = p.live ? `app-${p.live}` : null;
    const c =
      st.containers.find((x) => p.config.kind !== 'compose' && x.service === live) ??
      st.containers.find((x) => x.running) ??
      st.containers[0];
    if (!c || c.name === '') return '';
    const stream = this.ctx.hub.stream(
      p.serverId,
      'container.logs',
      { id: c.name, tail: 300, follow: false },
      { timeoutMs: 15_000 },
    );
    let text = '';
    stream.on('data', (ch: StreamChunk) => {
      if (text.length < 512 * 1024) text += ch.chunk;
    });
    await stream.done;
    stream.removeAllListeners('data');
    return redact(text, this.secretValues(p));
  }

  // ---- remove ----------------------------------------------------------------------------

  remove(id: string, confirmName: string): void {
    const p = this.requireRow(id);
    if (confirmName !== p.name) throw new HttpError(400, 'confirm_mismatch');
    if (this.busy.has(p.id)) throw new HttpError(409, 'busy');
    if (!this.ctx.hub.isConnected(p.serverId)) throw new HttpError(409, 'agent_offline');
    this.busy.add(p.id);
    this.update(p, { status: 'removing' });
    this.audit('project.removed', p.id, { name: p.name, serverId: p.serverId });
    this.track(
      (async () => {
        try {
          await this.ctx.hub
            .call(
              p.serverId,
              'compose.down',
              { dir: runDir(p.name) },
              { timeoutMs: DOWN_TIMEOUT_MS },
            )
            .catch((err: unknown) => {
              // Never deployed: no compose folder yet.
              if (!(err instanceof RpcError && err.code === 'not_found')) throw err;
            });
          await this.removeDomain(p, p.config.domain?.name ?? null);
          await this.ctx.hub.call(
            p.serverId,
            'project.remove',
            { name: p.name, confirmName: p.name },
            { timeoutMs: 5 * 60_000 },
          );
          this.projects.delete(p.id);
          this.logs.delete(p.id);
          writeSetting(this.ctx.db, `${LOG_KEY_PREFIX}${p.id}`, null, this.ctx.now());
          this.save();
          this.ctx.alerts.resolve(`project:${p.id}:deploy`);
          await this.syncProxies();
        } catch (err) {
          this.update(p, { status: 'failed', lastError: clip(rpcReason(err, 'Entfernen')) });
        } finally {
          this.busy.delete(p.id);
        }
      })(),
    );
  }

  // ---- polling ---------------------------------------------------------------------------

  /** New commits on the branch -> deploy (M25-style polling, no webhooks). */
  async poll(): Promise<void> {
    if (!this.enabled || this.stopped) return;
    for (const p of [...this.projects.values()]) {
      if (!p.config.autoDeploy || this.busy.has(p.id)) continue;
      if (p.status === 'removing' || p.status === 'stopped' || p.status === 'new') continue;
      if (!this.ctx.hub.isConnected(p.serverId)) continue;
      try {
        const data = await this.inspect(p);
        const liveSha = p.live ? p.slots[p.live]?.sha : null;
        if (data.sha === liveSha || data.sha === p.lastFailedSha || this.busy.has(p.id)) continue;
        this.startDeploy(p, data.sha, 'push');
      } catch {
        // Next poll tries again.
      }
    }
  }

  // ---- domains + proxy -------------------------------------------------------------------

  private async removeDomain(p: StoredProject, _prevName: string | null): Promise<void> {
    const domains = this.deps.domains;
    if (!domains) return;
    try {
      await domains.removeRecord(`${OWNER_PREFIX}${p.id}`);
    } catch {
      // Module off or provider unreachable; the record stays at the provider.
    }
    if (p.certId) {
      try {
        await domains.deleteCertificate(p.certId);
      } catch {
        // Already gone.
      }
      p.certId = null;
    }
  }

  /** DNS record (A: Tailscale IP, public: server IP) and certificate of the project domain. */
  async syncDomain(p: StoredProject, prevName: string | null = null): Promise<void> {
    const domains = this.deps.domains;
    const d = p.config.domain;
    if (!domains) return;
    if (prevName !== null && prevName !== d?.name) await this.removeDomain(p, prevName);
    if (!d) {
      if (prevName !== null || p.certId) await this.removeDomain(p, prevName);
      this.update(p, { domainError: null, proxyStatus: null });
      return;
    }
    if (!domains.isEnabled()) {
      this.update(p, { domainError: 'Modul Domains ist aus' });
      return;
    }
    const providerId = domains.providerForName(d.name);
    if (!providerId) {
      this.update(p, { domainError: 'Kein DNS-Anbieter mit dieser Zone (Internet → Domains)' });
      return;
    }
    if (this.hostsCore(p.serverId)) {
      this.update(p, { domainError: CORE_HOST_DOMAIN });
      return;
    }
    const ip = this.tsIp(this.server(p.serverId));
    if (!d.public && ip === null) {
      this.update(p, { domainError: 'Tailscale-IP des Servers unbekannt' });
      return;
    }
    try {
      await domains.ensureRecord({
        ownerRef: `${OWNER_PREFIX}${p.id}`,
        providerId,
        name: d.name,
        type: 'A',
        target: d.public
          ? { kind: 'server', serverId: p.serverId }
          : { kind: 'static', value: ip ?? '' },
      });
      if (!p.certId) {
        const cert = domains.createCertificate({
          providerId,
          names: [d.name],
          ca: 'letsencrypt',
          autoRenew: true,
          deploy: [{ serverId: p.serverId, name: certNameOf(p.name) }],
        });
        p.certId = cert.id;
      }
      this.update(p, { domainError: null });
    } catch (err) {
      const msg =
        err instanceof HttpError
          ? (err.userMessage ?? 'DNS-Eintrag abgelehnt')
          : 'DNS-Eintrag fehlgeschlagen';
      this.update(p, { domainError: clip(sanitizeReason(msg), 200) });
    }
  }

  /** Sends proxy.set to every server whose routes changed (or wait for a certificate). */
  async syncProxies(): Promise<void> {
    if (!this.enabled || this.stopped) return;
    const byServer = new Map<string, { routes: ProxyRoute[]; owners: StoredProject[] }>();
    for (const p of this.projects.values()) {
      if (!byServer.has(p.serverId)) byServer.set(p.serverId, { routes: [], owners: [] });
      const d = p.config.domain;
      if (!d || p.config.worker || !p.live || p.status === 'stopped' || p.status === 'removing')
        continue;
      // Not set up (no DNS, no provider, core's server, port 443 taken): no route.
      if (this.hostsCore(p.serverId)) {
        if (p.domainError !== CORE_HOST_DOMAIN) this.update(p, { domainError: CORE_HOST_DOMAIN });
        continue;
      }
      if (p.domainError !== null) continue;
      const ip = this.tsIp(this.server(p.serverId));
      if (ip === null) continue;
      const port = p.config.kind === 'compose' ? p.ports.a : p.ports[p.live];
      const entry = byServer.get(p.serverId);
      entry?.routes.push({
        host: d.name,
        upstream: { ip, port },
        certName: certNameOf(p.name),
        public: d.public,
      });
      entry?.owners.push(p);
    }
    for (const serverId of this.proxySent.keys())
      if (!byServer.has(serverId)) byServer.set(serverId, { routes: [], owners: [] });
    for (const [serverId, { routes, owners }] of byServer) {
      const ip = this.tsIp(this.server(serverId));
      if (ip === null || !this.ctx.hub.isConnected(serverId)) continue;
      const key = JSON.stringify(routes);
      const waiting = owners.some((o) => o.proxyStatus !== 'ok' && o.proxyStatus !== 'refused');
      if (this.proxySent.get(serverId) === key && !waiting) continue;
      if (routes.length === 0 && !this.proxySent.has(serverId)) continue;
      try {
        const res = proxySetDataSchema.parse(
          await this.ctx.hub.call(
            serverId,
            'proxy.set',
            { bindIp: ip, routes },
            { timeoutMs: PROXY_TIMEOUT_MS },
          ),
        );
        this.proxySent.set(serverId, key);
        for (const o of owners) {
          const st: ProxyRouteStatus | undefined = res.routes.find(
            (r) => r.host === o.config.domain?.name,
          )?.status;
          o.proxyStatus = st ?? 'pending';
        }
        if (routes.length === 0) this.proxySent.delete(serverId);
        this.save();
      } catch (err) {
        // Port 443 held by another program (agent `busy`): shown on the project, retried
        // by the minute tick (syncDomain clears domainError, then the route is sent again).
        const taken = err instanceof RpcError && err.code === 'busy' && err.detail.includes('443');
        for (const o of owners) {
          o.proxyStatus = 'pending';
          if (taken) o.domainError = clip(sanitizeReason(err.detail), 300);
        }
        if (taken) this.save();
      }
    }
  }

  /** Minute tick: domains that are not set up yet, proxies waiting for certificates. */
  async tick(): Promise<void> {
    if (!this.enabled || this.stopped) return;
    for (const p of this.projects.values()) {
      if (p.config.domain && (p.domainError !== null || p.certId === null))
        await this.syncDomain(p);
    }
    await this.syncProxies();
  }

  // ---- misc ------------------------------------------------------------------------------

  private audit(action: string, target: string, details?: Record<string, unknown>): void {
    writeAudit(this.ctx.db, this.ctx.now(), {
      actor: 'admin',
      action,
      target,
      ...(details ? { details } : {}),
    });
  }

  private track(p: Promise<void>): void {
    const t = p.catch((err: unknown) => {
      this.ctx.log.error(
        { err: err instanceof Error ? { name: err.name, stack: err.stack } : 'error' },
        'project task failed',
      );
    });
    this.tracked.add(t);
    void t.finally(() => this.tracked.delete(t));
  }

  async idle(): Promise<void> {
    while (this.tracked.size > 0) await Promise.all([...this.tracked]);
  }

  stop(): void {
    this.stopped = true;
  }

  /** Status as string for tests. */
  statusOf(id: string): ProjectStatus | undefined {
    return this.projects.get(id)?.status;
  }
}

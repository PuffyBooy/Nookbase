import { isIPv4 } from 'node:net';
import { and, eq } from 'drizzle-orm';
import {
  APP_CUSTOM_TEMPLATES_MAX,
  APP_IMPORT_CONFIG_MAX,
  APP_LIMIT_PER_SERVER,
  APPS_ROOT,
  APP_BACKUP_MAX_FILES,
  appBackupDataSchema,
  appBackupsDataSchema,
  appHttpsDataSchema,
  appIdSchema,
  appRestoreDataSchema,
  appTemplateMetaSchema,
  filterTemplates,
  type AppBackupSchedule,
  type AppBackupsResponse,
  type AppBind,
  type AppHttpsData,
  type AppBundleSummary,
  type AppPreviewResponse,
  type AppStatus,
  type AppTemplateDetail,
  type AppTemplateMeta,
  type AppTemplateSummary,
  type AppTemplatesQuery,
  type AppVersionsResponse,
  type InstalledApp,
  type ListeningPort,
  type PortMapping,
} from '@hz/shared';
import { RpcError } from '../agents/hub.js';
import type { FeatureContext } from '../features.js';
import { localTime } from '../calendar.js';
import { randomToken } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import {
  appTemplates,
  apps,
  containers,
  deployTargets,
  gameServers,
  servers,
  serverState,
  type AppRow,
  type ServerRow,
} from '../db/schema.js';
import { gigabytes } from '../format.js';
import { collectUsed, firstFree, MIN_PORT, type UsedPorts } from '../games/ports.js';
import type { HostPort } from '../games/render.js';
import { dockerArch, rpcReason } from '../games/service.js';
import { importFileName, normalizeFireflyImportConfig } from './import-config.js';

const pad2 = (n: number): string => String(n).padStart(2, '0');
/** Today ("YYYY-MM-DD") in the configured zone. */
function todayIso(now: number): string {
  const w = localTime(now);
  return `${w.year}-${pad2(w.month)}-${pad2(w.day)}`;
}
import { HttpError } from '../http/errors.js';
import { timeZone } from '../timezone.js';
import {
  backupStateIds,
  forgetApp,
  pushVersion,
  readBackupState,
  readHistory,
  readHttpsState,
  readImportsState,
  writeImportsState,
  setSchedule,
  writeBackupState,
  writeHistory,
  writeHttpsState,
} from './app-state.js';
import type { CatalogService } from './catalog.js';
import { analyzeCompose } from './compose-check.js';
import {
  pemBody,
  renderCompose,
  renderEnv,
  resolveValues,
  RenderError,
  type ParamValue,
  type ResolvedPort,
  type ResolvedValues,
} from './render.js';
import {
  checkTemplate,
  exceptionsOf,
  lowPortsOf,
  templateKeys,
  trimChar,
  type AppTemplate,
  type StoreInfo,
} from './templates.js';

/**
 * Installed apps (M21): install from a template with compose.write + compose.up
 * into /opt/homelab/apps/<appId>/, start/stop/restart/update, remove with
 * app.remove. Work on the server runs in the background (routes answer 202);
 * one action per app at a time.
 *
 * M29: search and filters, bundles, imported catalog templates (same checks,
 * never exceptions), exceptions of built-in templates (step-up and an explicit
 * accept), version history with rollback, backups per app (app.backup /
 * app.backups / app.restore on the agent) with an optional daily schedule.
 */

export const SECRETS_AAD = 'apps.secrets';
const MIB = 1024 * 1024;
const WRITE_TIMEOUT_MS = 30_000;
const UP_TIMEOUT_MS = 15 * 60_000;
const PULL_TIMEOUT_MS = 15 * 60_000;
const DOWN_TIMEOUT_MS = 5 * 60_000;
const REMOVE_TIMEOUT_MS = 5 * 60_000;
const BACKUP_TIMEOUT_MS = 60 * 60_000;
const RESTORE_TIMEOUT_MS = 60 * 60_000;
const LIST_TIMEOUT_MS = 30_000;
/** A scheduled backup runs at most once in this time (one per day at the chosen hour). */
const BACKUP_MIN_GAP_MS = 20 * 3_600_000;
export const APP_BACKUP_TICK_MS = 10 * 60_000;
const DATA_DIR_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export type AppAction = 'start' | 'stop' | 'restart' | 'update';

/** Request after zod (defaults applied). */
export interface InstallInput {
  templateId: string;
  serverId: string;
  appId: string;
  name: string;
  bind: AppBind;
  params: Record<string, ParamValue>;
  /** M29: the admin accepted the template's exceptions (the route also asks for step-up). */
  acceptExceptions?: boolean;
}

type HttpsSpec = NonNullable<Extract<AppTemplateMeta['params'][number], { type: 'port' }>['https']>;

interface StoredPort {
  key: string;
  port: number;
  protocol: 'tcp' | 'udp';
  label: string;
  web: boolean;
}

function parse<T>(json: string | null): T | null {
  if (json === null) return null;
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

export const appDir = (appId: string): string => `${APPS_ROOT}${appId}`;
/** Note of the M11 allowed-port entries (via PortAuditService.syncGame: `game:app:<appId>`). */
const portOwner = (appId: string): string => `app:${appId}`;

/** First problem as a fixed hint (≤ 200 chars, the error envelope limit). */
const hint = (problems: readonly string[]): string => {
  const text = problems.slice(0, 3).join('; ');
  return text.length > 200 ? `${text.slice(0, 197)}…` : text;
};

/** Folders below ./data the agent creates before up (names only). */
const dataDirsOf = (dirs: readonly string[]): string[] =>
  [...new Set(dirs)].filter((d) => DATA_DIR_RE.test(d)).slice(0, 20);

const EXCEPTIONS_UNACCEPTED = 'Die Ausnahmen dieser Vorlage müssen bestätigt werden';
const NOT_RESTORABLE =
  'Backup enthält Verknüpfungen (Symlinks oder Hardlinks) und ist nicht wiederherstellbar';

/** Template with exceptions that count (built-in only). */
const hasExceptions = (t: AppTemplate): boolean =>
  t.source === 'builtin' && t.meta.exceptions.length > 0;

interface Prepared {
  template: AppTemplate;
  server: ServerRow;
  resolved: ResolvedValues;
  bindIp: string | null;
  compose: string;
  env: string;
  maskedEnv: string;
  /** Folders below data/ the agent creates (M29). */
  dataDirs: string[];
  problems: string[];
  /** Problems that are conflicts (409) rather than input errors. */
  conflicts: string[];
  /** The app folder or compose project is taken (409 exists). */
  exists: string[];
}

export class AppService {
  private readonly tracked = new Set<Promise<void>>();
  private readonly busy = new Set<string>();

  constructor(
    private readonly ctx: FeatureContext,
    private readonly builtin: ReadonlyMap<string, AppTemplate>,
    private readonly store: StoreInfo = { rank: new Map(), bundles: [] },
    private readonly catalog: CatalogService | null = null,
  ) {}

  // ---- templates ---------------------------------------------------------------------

  private customRows() {
    return this.ctx.db.select().from(appTemplates).all();
  }

  private customOf(id: string): AppTemplate | null {
    const row = this.ctx.db.select().from(appTemplates).where(eq(appTemplates.id, id)).get();
    if (!row) return null;
    const meta = appTemplateMetaSchema.safeParse(parse<unknown>(row.metaJson));
    if (!meta.success) return null;
    return { source: 'custom', meta: meta.data, compose: row.compose };
  }

  template(id: string): AppTemplate | null {
    return this.builtin.get(id) ?? this.customOf(id) ?? this.catalog?.template(id) ?? null;
  }

  /** Installing this template needs step-up (it has exceptions). Unknown: false (404 later). */
  needsStepUp(templateId: string): boolean {
    const t = this.template(templateId);
    return t !== null && hasExceptions(t);
  }

  /** Updating or rolling back this installed app needs step-up. */
  appNeedsStepUp(id: string): boolean {
    const row = this.row(id);
    if (!row) return false;
    const t = this.template(row.templateId);
    return t !== null && t.source === row.source && hasExceptions(t);
  }

  private installedCount(): Map<string, number> {
    const out = new Map<string, number>();
    for (const r of this.ctx.db.select({ t: apps.templateId, s: apps.source }).from(apps).all()) {
      const k = `${r.s}:${r.t}`;
      out.set(k, (out.get(k) ?? 0) + 1);
    }
    return out;
  }

  private allTemplates(): AppTemplate[] {
    const all: AppTemplate[] = [...this.builtin.values()];
    for (const row of this.customRows()) {
      const t = this.customOf(row.id);
      if (t) all.push(t);
    }
    if (this.catalog) all.push(...this.catalog.templates());
    return all;
  }

  templateList(query?: AppTemplatesQuery): AppTemplateSummary[] {
    const counts = this.installedCount();
    const unranked = this.store.rank.size;
    const items: AppTemplateSummary[] = this.allTemplates().map((t) => ({
      id: t.meta.id,
      source: t.source,
      name: t.meta.name,
      description: t.meta.description,
      category: t.meta.category,
      version: t.meta.version,
      arch: t.meta.arch,
      minRamMb: t.meta.minRamMb,
      installed: counts.get(`${t.source}:${t.meta.id}`) ?? 0,
      keywords: t.meta.keywords,
      related: t.meta.related,
      exceptions: t.source === 'builtin' ? t.meta.exceptions : [],
      added: t.meta.added ?? null,
      rank: t.source === 'builtin' ? (this.store.rank.get(t.meta.id) ?? unranked) : unranked + 1,
      catalog: t.origin?.catalog ?? null,
      blocked:
        t.problems !== undefined && t.problems.length > 0 ? hint(t.problems).slice(0, 300) : null,
    }));
    if (!query) return items;
    return filterTemplates(items, query);
  }

  templateDetail(id: string): AppTemplateDetail {
    const t = this.template(id);
    if (!t) throw new HttpError(404, 'not_found');
    return {
      source: t.source,
      meta: t.meta,
      compose: t.compose,
      ...(t.origin ? { origin: t.origin } : {}),
      ...(t.problems ? { problems: t.problems.slice(0, 40).map((p) => p.slice(0, 300)) } : {}),
    };
  }

  // ---- bundles -----------------------------------------------------------------------

  bundleList(): AppBundleSummary[] {
    return this.store.bundles.flatMap((b) => {
      const ts = b.apps.map((id) => this.builtin.get(id));
      if (ts.some((t) => t === undefined)) return [];
      const list = ts as AppTemplate[];
      const first = list[0]?.meta.arch ?? [];
      return [
        {
          id: b.id,
          name: b.name,
          description: b.description,
          apps: list.map((t) => ({ id: t.meta.id, name: t.meta.name })),
          minRamMb: list.reduce((s, t) => s + t.meta.minRamMb, 0),
          arch: first.filter((a) => list.every((t) => t.meta.arch.includes(a))),
          exceptions: list.some(hasExceptions),
        },
      ];
    });
  }

  bundleNeedsStepUp(bundleId: string): boolean {
    return this.bundleList().find((b) => b.id === bundleId)?.exceptions ?? false;
  }

  /** The template id as app folder, or <id>-2 … <id>-9 when taken. */
  private freeAppId(serverId: string, templateId: string): string | null {
    const base = trimChar(templateId.slice(0, 29), '-', false);
    for (let n = 1; n <= 9; n += 1) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!appIdSchema.safeParse(id).success) continue;
      if (this.folderTaken(serverId, id).length === 0) return id;
    }
    return null;
  }

  /** M34: a free app folder for a template on a server (<id>, <id>-2 … <id>-9), or null. */
  suggestAppId(serverId: string, templateId: string): string | null {
    return this.freeAppId(serverId, templateId);
  }

  /**
   * M34: one stored secret value of an installed app (e.g. the Pi-hole password
   * the connect step needs). Internal only: no route returns it, nothing is audited
   * because nothing leaves the core.
   */
  secretValue(id: string, key: string): string | null {
    const row = this.row(id);
    if (!row) return null;
    const v = this.secretsOf(row)[key];
    return typeof v === 'string' && v !== '' ? v : null;
  }

  /**
   * Installs every app of a bundle with its defaults. All apps are checked
   * first (values, ports among each other, summed RAM); nothing starts when one
   * of them cannot be installed.
   */
  installBundle(
    bundleId: string,
    input: { serverId: string; bind: AppBind; acceptExceptions: boolean },
  ): InstalledApp[] {
    const bundle = this.store.bundles.find((b) => b.id === bundleId);
    if (!bundle) throw new HttpError(404, 'not_found');
    const server = this.serverRow(input.serverId);
    if (!server) throw new HttpError(404, 'not_found');
    const inputs: InstallInput[] = [];
    const problems: string[] = [];
    const conflicts: string[] = [];
    const seen = new Set<string>();
    let ram = 0;
    for (const templateId of bundle.apps) {
      const t = this.builtin.get(templateId);
      if (!t) throw new HttpError(404, 'not_found');
      const appId = this.freeAppId(server.id, templateId);
      if (appId === null) {
        conflicts.push(`${t.meta.name}: kein freier App-Ordner`);
        continue;
      }
      const one: InstallInput = {
        templateId,
        serverId: server.id,
        appId,
        name: t.meta.name,
        bind: input.bind,
        params: {},
        acceptExceptions: input.acceptExceptions,
      };
      const p = this.prepare(one);
      problems.push(...p.problems.map((x) => `${t.meta.name}: ${x}`));
      conflicts.push(...[...p.exists, ...p.conflicts].map((x) => `${t.meta.name}: ${x}`));
      for (const port of p.resolved.ports) {
        const k = `${port.protocol}/${port.port}`;
        if (seen.has(k)) conflicts.push(`Port ${port.port}/${port.protocol} ist im Paket doppelt`);
        seen.add(k);
      }
      ram += t.meta.minRamMb;
      inputs.push(one);
    }
    if (problems.length > 0) throw new HttpError(400, 'invalid_input', undefined, hint(problems));
    if (conflicts.length > 0) throw new HttpError(409, 'conflict', undefined, hint(conflicts));
    const current = this.ctx.db
      .select({ id: apps.id })
      .from(apps)
      .where(eq(apps.serverId, server.id))
      .all().length;
    if (current + inputs.length > APP_LIMIT_PER_SERVER) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        `Höchstens ${APP_LIMIT_PER_SERVER} Apps pro Server`,
      );
    }
    if (!this.ctx.hub.isConnected(server.id)) throw new HttpError(409, 'agent_offline');
    const short = this.ramProblem(server.id, ram);
    if (short !== null) throw new HttpError(409, 'insufficient_ram', undefined, short);
    this.audit('app.bundle_installed', bundle.id, {
      serverId: server.id,
      apps: inputs.map((i) => i.appId),
    });
    return inputs.map((i) => this.install(i));
  }

  private assertTemplateSafe(meta: AppTemplateMeta, compose: string): void {
    const problems = checkTemplate(meta, compose, 'custom').problems;
    if (problems.length > 0) {
      throw new HttpError(400, 'invalid_input', undefined, `Unsichere Vorlage: ${hint(problems)}`);
    }
  }

  private assertCustomIdFree(id: string): void {
    if (this.builtin.has(id)) {
      throw new HttpError(409, 'exists', undefined, 'Eine eingebaute Vorlage hat diese ID');
    }
    if (this.catalog?.template(id)) {
      throw new HttpError(409, 'exists', undefined, 'Eine importierte Vorlage hat diese ID');
    }
  }

  createCustom(meta: AppTemplateMeta, compose: string): AppTemplateDetail {
    this.assertCustomIdFree(meta.id);
    this.assertTemplateSafe(meta, compose);
    if (this.customRows().length >= APP_CUSTOM_TEMPLATES_MAX) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        `Höchstens ${APP_CUSTOM_TEMPLATES_MAX} eigene Vorlagen`,
      );
    }
    const now = this.ctx.now();
    try {
      this.ctx.db
        .insert(appTemplates)
        .values({
          id: meta.id,
          metaJson: JSON.stringify(meta),
          compose,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } catch {
      throw new HttpError(409, 'exists', undefined, 'Eine Vorlage mit dieser ID gibt es schon');
    }
    this.audit('app.template_created', meta.id, { name: meta.name });
    return this.templateDetail(meta.id);
  }

  updateCustom(id: string, meta: AppTemplateMeta, compose: string): AppTemplateDetail {
    if (this.builtin.has(id)) {
      throw new HttpError(403, 'forbidden', undefined, 'Eingebaute Vorlagen sind nicht änderbar');
    }
    if (!this.customOf(id)) throw new HttpError(404, 'not_found');
    if (meta.id !== id) throw new HttpError(400, 'invalid_input', undefined, 'ID passt nicht');
    this.assertTemplateSafe(meta, compose);
    this.ctx.db
      .update(appTemplates)
      .set({ metaJson: JSON.stringify(meta), compose, updatedAt: this.ctx.now() })
      .where(eq(appTemplates.id, id))
      .run();
    this.audit('app.template_updated', id, { name: meta.name });
    return this.templateDetail(id);
  }

  deleteCustom(id: string): void {
    if (this.builtin.has(id)) {
      throw new HttpError(403, 'forbidden', undefined, 'Eingebaute Vorlagen sind nicht löschbar');
    }
    if (
      !this.ctx.db
        .select({ id: appTemplates.id })
        .from(appTemplates)
        .where(eq(appTemplates.id, id))
        .get()
    ) {
      throw new HttpError(404, 'not_found');
    }
    const used = this.ctx.db
      .select({ id: apps.id })
      .from(apps)
      .where(and(eq(apps.templateId, id), eq(apps.source, 'custom')))
      .get();
    if (used)
      throw new HttpError(409, 'in_use', undefined, 'Vorlage wird noch von einer App verwendet');
    this.ctx.db.delete(appTemplates).where(eq(appTemplates.id, id)).run();
    this.audit('app.template_deleted', id);
  }

  // ---- checks --------------------------------------------------------------------------

  private serverRow(id: string): ServerRow | undefined {
    return this.ctx.db.select().from(servers).where(eq(servers.id, id)).get();
  }

  private bindIp(server: ServerRow, bind: AppBind): string | null {
    switch (bind) {
      case 'localhost':
        return '127.0.0.1';
      case 'all':
        return '0.0.0.0';
      case 'tailnet':
        return server.tailscaleIp !== null && isIPv4(server.tailscaleIp)
          ? server.tailscaleIp
          : null;
    }
  }

  /** Host ports used on the server: listeners, container ports, games, other apps. */
  private usedPorts(serverId: string, exceptAppId?: string): UsedPorts {
    const st = this.ctx.db
      .select({ listening: serverState.listeningPortsJson })
      .from(serverState)
      .where(eq(serverState.serverId, serverId))
      .get();
    const own = exceptAppId === undefined ? null : appDir(exceptAppId);
    const containerPorts = this.ctx.db
      .select({ ports: containers.portsJson, dir: containers.composeDir })
      .from(containers)
      .where(eq(containers.serverId, serverId))
      .all()
      .filter((r) => own === null || r.dir !== own)
      .flatMap((r) => parse<PortMapping[]>(r.ports) ?? []);
    const games = this.ctx.db
      .select({ ports: gameServers.portsJson, rcon: gameServers.rconPort })
      .from(gameServers)
      .where(eq(gameServers.serverId, serverId))
      .all()
      .map((g) => ({ ports: parse<HostPort[]>(g.ports) ?? [], rconPort: g.rcon }));
    const used = collectUsed({
      listening: parse<ListeningPort[]>(st?.listening ?? null) ?? [],
      containerPorts,
      games,
    });
    for (const a of this.ctx.db.select().from(apps).where(eq(apps.serverId, serverId)).all()) {
      if (a.appId === exceptAppId) continue;
      for (const p of parse<StoredPort[]>(a.portsJson) ?? []) used[p.protocol].add(p.port);
    }
    return used;
  }

  private portConflicts(
    serverId: string,
    ports: readonly ResolvedPort[],
    exceptAppId?: string,
  ): string[] {
    const used = this.usedPorts(serverId, exceptAppId);
    return ports
      .filter((p) => used[p.protocol].has(p.port))
      .map((p) => `Port ${p.port}/${p.protocol} ist auf dem Server belegt`);
  }

  /**
   * Checks a rendered compose.yml with the template's keys and exceptions
   * (built-in only). Returns problems and the data folders.
   */
  private checkRendered(
    t: Pick<AppTemplate, 'source' | 'meta'>,
    compose: string,
    appId: string,
  ): { problems: string[]; dataDirs: string[] } {
    const { keys, portKeys } = templateKeys(t.meta);
    const a = analyzeCompose(compose, { keys, portKeys, appId, exceptions: exceptionsOf(t) });
    return { problems: a.problems, dataDirs: dataDirsOf(a.dataDirs) };
  }

  /** Validates and renders an install request. Never throws for input problems. */
  private prepare(input: InstallInput): Prepared {
    const template = this.template(input.templateId);
    if (!template) throw new HttpError(404, 'not_found');
    const server = this.serverRow(input.serverId);
    if (!server) throw new HttpError(404, 'not_found');
    const problems: string[] = [];
    const conflicts: string[] = [];
    const meta = template.meta;
    problems.push(...(template.problems ?? []));
    problems.push(...checkTemplate(meta, template.compose, template.source).problems);
    if (hasExceptions(template) && input.acceptExceptions !== true) {
      problems.push(EXCEPTIONS_UNACCEPTED);
    }

    const arch = dockerArch(server.arch);
    if (arch !== null && !meta.arch.includes(arch)) problems.push(`Läuft nicht auf ${arch}`);

    const { resolved, problems: valueProblems } = resolveValues(
      meta,
      input.params,
      undefined,
      undefined,
      lowPortsOf(template),
    );
    problems.push(...valueProblems);

    // M36: a template may restrict its bind addresses (Ollama: tailnet only).
    if (meta.binds && !meta.binds.includes(input.bind)) {
      problems.push('Diese Bind-Adresse ist für die Vorlage nicht erlaubt');
    }
    const bindIp = this.bindIp(server, input.bind);
    if (bindIp === null) problems.push('Tailscale-IP unbekannt');

    const exists = this.folderTaken(server.id, input.appId);
    const count = this.ctx.db
      .select({ id: apps.id })
      .from(apps)
      .where(eq(apps.serverId, server.id))
      .all().length;
    if (count >= APP_LIMIT_PER_SERVER)
      conflicts.push(`Höchstens ${APP_LIMIT_PER_SERVER} Apps pro Server`);
    conflicts.push(...this.portConflicts(server.id, resolved.ports));

    let compose = template.compose;
    let env = '';
    let maskedEnv = '';
    let dataDirs: string[] = [];
    try {
      compose = renderCompose(template.compose, input.appId);
      const checked = this.checkRendered(template, compose, input.appId);
      problems.push(...checked.problems);
      dataDirs = checked.dataDirs;
    } catch (err) {
      if (!(err instanceof RenderError)) throw err;
      problems.push('Compose-Datei kann nicht gerendert werden');
    }
    if (valueProblems.length === 0 && bindIp !== null) {
      const ctx = { appId: input.appId, appDir: appDir(input.appId), bindIp, tz: timeZone() };
      try {
        env = renderEnv(meta, ctx, resolved);
        maskedEnv = renderEnv(meta, ctx, resolved, true);
      } catch (err) {
        if (!(err instanceof RenderError)) throw err;
        problems.push(`Wert für ${err.key} kann nicht geschrieben werden`);
      }
    }
    return {
      template,
      server,
      resolved,
      bindIp,
      compose,
      env,
      maskedEnv,
      dataDirs,
      problems: [...new Set(problems)],
      conflicts: [...new Set(conflicts)],
      exists,
    };
  }

  /**
   * Why `appId` cannot be used on the server (German, empty = free). compose
   * down --remove-orphans in /opt/homelab/apps/<appId> acts on the compose
   * project <appId>: a project of the same name (the agent's own stack, a deploy
   * target, a hand-made stack) would lose its containers. So refused: names
   * starting with `homelab`, an app of the same folder, a container of the
   * inventory with that compose project or that folder, a GitHub deploy target
   * in, above or below that folder or with the same folder name.
   */
  private folderTaken(serverId: string, appId: string): string[] {
    const out: string[] = [];
    if (appId.startsWith('homelab')) out.push('Namen mit „homelab“ sind reserviert');
    const taken = this.ctx.db
      .select({ id: apps.id })
      .from(apps)
      .where(and(eq(apps.serverId, serverId), eq(apps.appId, appId)))
      .get();
    if (taken) out.push('Diesen App-Ordner gibt es auf dem Server schon');
    const dir = appDir(appId);
    const foreign = this.ctx.db
      .select({ project: containers.composeProject, dir: containers.composeDir })
      .from(containers)
      .where(eq(containers.serverId, serverId))
      .all()
      .some((c) => c.project === appId || c.dir === dir);
    if (foreign && !taken) {
      out.push('Auf dem Server läuft schon ein Compose-Projekt mit diesem Namen');
    }
    const deploy = this.ctx.db
      .select({ path: deployTargets.path })
      .from(deployTargets)
      .where(eq(deployTargets.serverId, serverId))
      .all()
      .some((d) => {
        const path = d.path.replace(/\/+$/, '');
        return (
          path === dir ||
          path.startsWith(`${dir}/`) ||
          dir.startsWith(`${path}/`) ||
          path.split('/').pop() === appId
        );
      });
    if (deploy) out.push('Ein GitHub-Deploy-Ziel nutzt diesen Ordner oder Namen');
    return out;
  }

  /** RAM problem text (M10 reserve), or null when it fits or RAM is unknown. */
  private ramProblem(serverId: string, minRamMb: number): string | null {
    const r = this.ctx.throttle.ramCheck(serverId, minRamMb * MIB, []);
    if (r.kind !== 'insufficient') return null;
    const left = Math.max(0, r.details.freeBytes - r.details.reserveBytes);
    return `Zu wenig RAM, ${gigabytes(left)} frei`;
  }

  /** RAM reserve on every path that starts the app; holds the RAM until release(). */
  private admit(serverId: string, minRamMb: number): () => void {
    const needed = minRamMb * MIB;
    const r = this.ctx.throttle.ramCheck(serverId, needed, []);
    if (r.kind === 'insufficient') {
      const left = Math.max(0, r.details.freeBytes - r.details.reserveBytes);
      throw new HttpError(
        409,
        'insufficient_ram',
        undefined,
        `Zu wenig RAM, ${gigabytes(left)} frei`,
        r.details,
      );
    }
    return this.ctx.throttle.holdRam(serverId, needed);
  }

  preview(templateId: string, input: InstallInput): AppPreviewResponse {
    if (input.templateId !== templateId) {
      throw new HttpError(400, 'invalid_input', undefined, 'Vorlage passt nicht');
    }
    // The preview shows the exceptions; accepting them is the install's job.
    const p = this.prepare({ ...input, acceptExceptions: true });
    const ram = this.ramProblem(p.server.id, p.template.meta.minRamMb);
    const problems = [...p.problems, ...p.exists, ...p.conflicts, ...(ram ? [ram] : [])].map((x) =>
      x.slice(0, 300),
    );
    if (!this.ctx.hub.isConnected(p.server.id)) problems.push('Agent offline');
    return {
      compose: p.compose,
      env: p.maskedEnv,
      problems,
      freePorts: this.freePorts(
        p.server.id,
        p.resolved.ports,
        new Set(
          p.template.meta.params.flatMap((x) => (x.type === 'port' && x.fixed ? [x.key] : [])),
        ),
      ),
    };
  }

  /**
   * For each port of the request that is taken on the server: the next free port
   * upwards (2026-11-30, the install wizard takes it without asking). Ports below
   * 1024 (DNS 53) and fixed ports (Ollama 11434) get no alternative, they only work
   * on their own number.
   */
  private freePorts(
    serverId: string,
    ports: readonly ResolvedPort[],
    fixed: ReadonlySet<string>,
  ): Record<string, number> {
    const used = this.usedPorts(serverId);
    const out: Record<string, number> = {};
    const mine: UsedPorts = { tcp: new Set(), udp: new Set() };
    for (const p of ports) if (!used[p.protocol].has(p.port)) mine[p.protocol].add(p.port);
    for (const p of ports) {
      if (!used[p.protocol].has(p.port) || p.port < MIN_PORT || fixed.has(p.key)) continue;
      const both: UsedPorts = {
        tcp: new Set([...used.tcp, ...mine.tcp]),
        udp: new Set([...used.udp, ...mine.udp]),
      };
      const free = firstFree(both, p.port + 1, p.protocol, 1);
      if (free === null) continue;
      out[p.key] = free;
      mine[p.protocol].add(free);
    }
    return out;
  }

  // ---- installed apps ------------------------------------------------------------------

  row(id: string): AppRow | undefined {
    return this.ctx.db.select().from(apps).where(eq(apps.id, id)).get();
  }

  private requireRow(id: string): AppRow {
    const row = this.row(id);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }

  private secretsOf(row: AppRow): Record<string, string> {
    if (row.secretsEnc === null) return {};
    return parse<Record<string, string>>(this.ctx.box.decrypt(row.secretsEnc, SECRETS_AAD)) ?? {};
  }

  private containersOf(row: AppRow): InstalledApp['containers'] {
    const dir = appDir(row.appId);
    return this.ctx.db
      .select()
      .from(containers)
      .where(eq(containers.serverId, row.serverId))
      .all()
      .filter((c) =>
        c.composeDir !== null ? c.composeDir === dir : c.composeProject === row.appId,
      )
      .filter((c) => {
        // Never the core's or the agent's own containers (label hz.role).
        const info = parse<{ role?: unknown }>(c.infoJson);
        return info?.role === undefined;
      })
      .map((c) => ({
        name: c.name.slice(0, 128),
        state: c.state.slice(0, 32),
        health: c.health.slice(0, 16),
      }));
  }

  summary(row: AppRow, known?: Pick<ServerRow, 'name' | 'tailscaleIp'>): InstalledApp {
    const server = known ?? this.serverRow(row.serverId);
    const ports = parse<StoredPort[]>(row.portsJson) ?? [];
    const web = ports.find((p) => p.web);
    const ip = server?.tailscaleIp ?? null;
    // localhost: only reachable on the server itself, no link.
    const url =
      web && row.bind !== 'localhost' && ip !== null && isIPv4(ip)
        ? `http://${ip}:${web.port}`
        : null;
    const template = this.template(row.templateId);
    return {
      id: row.id,
      appId: row.appId,
      name: row.name,
      serverId: row.serverId,
      serverName: (server?.name ?? row.serverId).slice(0, 64),
      templateId: row.templateId,
      source: row.source === 'custom' || row.source === 'catalog' ? row.source : 'builtin',
      templateName: (template?.meta.name ?? row.templateId).slice(0, 40),
      version: row.version,
      bind: row.bind === 'all' || row.bind === 'localhost' ? row.bind : 'tailnet',
      ports: ports.map((p) => ({ port: p.port, protocol: p.protocol, label: p.label })),
      url,
      status: row.status as AppStatus,
      params: parse<Record<string, ParamValue>>(row.paramsJson) ?? {},
      hasSecrets: row.secretsEnc !== null,
      containers: this.containersOf(row),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastError: row.lastError,
      https: this.httpsOf(row, ports),
      importConfigs: this.importsOf(row),
    };
  }

  // ---- import configurations (template importConfigs) ---------------------------------

  private importKind(row: AppRow): 'firefly-importer' | null {
    const template = this.template(row.templateId);
    if (!template || template.source !== 'builtin' || row.source !== 'builtin') return null;
    return template.meta.importConfigs ?? null;
  }

  private importsOf(row: AppRow): InstalledApp['importConfigs'] {
    if (this.importKind(row) === null) return null;
    return { files: readImportsState(this.ctx.db, row.id) };
  }

  /**
   * Writes one import configuration to <app>/data/import (readable for the
   * container user). The daily job of the app imports every file there. Step-up
   * in the route.
   */
  async addImportConfig(
    id: string,
    name: string,
    content: string,
  ): Promise<{ app: InstalledApp; rangeFixed: boolean }> {
    const row = this.requireRow(id);
    this.assertIdle(row);
    const kind = this.importKind(row);
    if (kind === null) throw new HttpError(404, 'not_found');
    const r = normalizeFireflyImportConfig(content, todayIso(this.ctx.now()));
    if (!r.ok) throw new HttpError(400, 'invalid_input', undefined, r.reason);
    const fileName = importFileName(name);
    const list = readImportsState(this.ctx.db, row.id);
    const others = list.filter((f) => f.name !== fileName);
    if (others.length >= APP_IMPORT_CONFIG_MAX) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        `Höchstens ${APP_IMPORT_CONFIG_MAX} Import-Einstellungen`,
      );
    }
    try {
      await this.ctx.hub.call(
        row.serverId,
        'compose.write',
        { dir: `${appDir(row.appId)}/data/import`, files: { [fileName]: r.json }, readable: true },
        { timeoutMs: WRITE_TIMEOUT_MS },
      );
    } catch (err) {
      // Agents before 2026-12-01 do not know compose.write `readable`.
      if (err instanceof RpcError && err.code === 'invalid_params') {
        throw new HttpError(
          502,
          'agent_error',
          undefined,
          'Vom Agent abgelehnt (Agent aktualisieren)',
        );
      }
      throw new HttpError(502, 'agent_error', undefined, rpcReason(err, 'Import-Einstellung'));
    }
    const now = this.ctx.now();
    writeImportsState(this.ctx.db, row.id, [...others, { name: fileName, at: now }], now);
    this.audit('app.import_config', row.id, {
      appId: row.appId,
      file: fileName,
      rangeFixed: r.rangeFixed,
    });
    return { app: this.summary(this.requireRow(id)), rangeFixed: r.rangeFixed };
  }

  // ---- M43 HTTPS on the tailnet (app.https) --------------------------------------------

  /** Port parameters with `https` of a built-in template, with the current host port. */
  private httpsParams(
    row: AppRow,
    ports: readonly StoredPort[],
  ): { key: string; label: string; port: number; https: HttpsSpec }[] {
    const template = this.template(row.templateId);
    if (!template || template.source !== 'builtin' || row.source !== 'builtin') return [];
    return template.meta.params.flatMap((p) => {
      if (p.type !== 'port' || p.https === undefined || p.protocol !== 'tcp') return [];
      const stored = ports.find((x) => x.key === p.key);
      if (!stored) return [];
      return [{ key: p.key, label: p.label, port: stored.port, https: p.https }];
    });
  }

  /**
   * Shares of the app: every `https` port of the template plus shares whose
   * template port is gone (update/rollback), so each running share can be
   * switched off. A share counts as on while its state row exists; the stored
   * ports are the ones on the host.
   */
  private httpsOf(row: AppRow, ports: readonly StoredPort[]): InstalledApp['https'] {
    const state = readHttpsState(this.ctx.db, row.id);
    const params = this.httpsParams(row, ports);
    const entry = (
      key: string,
      label: string,
      httpsPort: number,
      path: { path: string; label: string } | null,
    ): InstalledApp['https'][number] => {
      const st = state[key];
      const url =
        st !== undefined && st.dnsName !== null ? `https://${st.dnsName}:${st.httpsPort}` : null;
      return {
        key,
        label,
        httpsPort: st?.httpsPort ?? httpsPort,
        enabled: st !== undefined,
        url,
        link:
          url !== null && path !== null ? { label: path.label, url: `${url}${path.path}` } : null,
      };
    };
    const fromTemplate = params.map((p) => {
      const st = state[p.key];
      const same = st === undefined || (st.port === p.port && st.httpsPort === p.https.port);
      const path =
        same && p.https.path !== undefined
          ? { path: p.https.path, label: p.https.pathLabel ?? p.label }
          : null;
      return entry(p.key, p.label, p.https.port, path);
    });
    const known = new Set(params.map((p) => p.key));
    const orphans = Object.entries(state)
      .filter(([k]) => !known.has(k))
      .map(([k, st]) => entry(k, k, st.httpsPort, null));
    return [...fromTemplate, ...orphans].slice(0, 4);
  }

  private async callHttps(
    row: AppRow,
    port: number,
    httpsPort: number,
    enable: boolean,
  ): Promise<AppHttpsData> {
    let raw: unknown;
    try {
      raw = await this.ctx.hub.call(
        row.serverId,
        'app.https',
        { appId: row.appId, port, httpsPort, enable },
        { timeoutMs: LIST_TIMEOUT_MS },
      );
    } catch (err) {
      if (err instanceof RpcError && err.code === 'busy') {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          `Port ${httpsPort} wird auf dem Server schon für etwas anderes freigegeben.`,
        );
      }
      throw new HttpError(502, 'agent_error', undefined, rpcReason(err, 'HTTPS-Freigabe'));
    }
    const data = appHttpsDataSchema.safeParse(raw);
    if (!data.success) throw new HttpError(502, 'agent_error');
    return data.data;
  }

  /** Shares one `https` port of the app on the tailnet (or stops it). Step-up in the route. */
  async setHttps(id: string, key: string, enable: boolean): Promise<InstalledApp> {
    const row = this.requireRow(id);
    this.assertIdle(row);
    const ports = parse<StoredPort[]>(row.portsJson) ?? [];
    const p = this.httpsParams(row, ports).find((x) => x.key === key);
    const state = readHttpsState(this.ctx.db, row.id);
    const st = state[key];
    const rest = Object.fromEntries(Object.entries(state).filter(([k]) => k !== key));
    if (!enable) {
      if (st === undefined && !p) throw new HttpError(404, 'not_found');
      // Always the ports stored when it was switched on: those are on the host.
      if (st !== undefined) await this.callHttps(row, st.port, st.httpsPort, false);
      writeHttpsState(this.ctx.db, row.id, rest, this.ctx.now());
      this.audit('app.https_off', row.id, { appId: row.appId, key });
      return this.summary(this.requireRow(id));
    }
    if (!p) throw new HttpError(404, 'not_found');
    if (row.status !== 'running') {
      throw new HttpError(409, 'conflict', undefined, 'Erst die App starten.');
    }
    // Ports changed since (update/rollback): drop the old share first.
    if (st !== undefined && (st.port !== p.port || st.httpsPort !== p.https.port)) {
      await this.callHttps(row, st.port, st.httpsPort, false);
      writeHttpsState(this.ctx.db, row.id, rest, this.ctx.now());
    }
    const data = await this.callHttps(row, p.port, p.https.port, true);
    writeHttpsState(
      this.ctx.db,
      row.id,
      { ...rest, [key]: { httpsPort: p.https.port, port: p.port, dnsName: data.dnsName } },
      this.ctx.now(),
    );
    this.audit('app.https_on', row.id, {
      appId: row.appId,
      httpsPort: p.https.port,
      port: p.port,
    });
    return this.summary(this.requireRow(id));
  }

  /** Before removing the app: stops every share it has; throws when one fails. */
  private async httpsOffAll(row: AppRow): Promise<void> {
    const state = readHttpsState(this.ctx.db, row.id);
    for (const [key, st] of Object.entries(state)) {
      await this.callHttps(row, st.port, st.httpsPort, false);
      const left = Object.fromEntries(
        Object.entries(readHttpsState(this.ctx.db, row.id)).filter(([k]) => k !== key),
      );
      writeHttpsState(this.ctx.db, row.id, left, this.ctx.now());
    }
  }

  list(): InstalledApp[] {
    const byId = new Map(
      this.ctx.db
        .select({ id: servers.id, name: servers.name, tailscaleIp: servers.tailscaleIp })
        .from(servers)
        .all()
        .map((s) => [s.id, s]),
    );
    return this.ctx.db
      .select()
      .from(apps)
      .all()
      .sort((a, b) => a.name.localeCompare(b.name, 'de') || a.id.localeCompare(b.id))
      .map((r) => this.summary(r, byId.get(r.serverId)));
  }

  get(id: string): InstalledApp {
    return this.summary(this.requireRow(id));
  }

  secrets(id: string): Record<string, string> {
    const row = this.requireRow(id);
    const values = this.secretsOf(row);
    this.audit('app.secrets_viewed', row.id, {
      appId: row.appId,
      keys: Object.keys(values).sort(),
    });
    return values;
  }

  install(input: InstallInput): InstalledApp {
    const p = this.prepare(input);
    if (p.problems.length > 0)
      throw new HttpError(400, 'invalid_input', undefined, hint(p.problems));
    if (p.exists.length > 0) throw new HttpError(409, 'exists', undefined, hint(p.exists));
    if (p.conflicts.length > 0) throw new HttpError(409, 'conflict', undefined, hint(p.conflicts));
    if (!this.ctx.hub.isConnected(p.server.id)) throw new HttpError(409, 'agent_offline');
    const release = this.admit(p.server.id, p.template.meta.minRamMb);

    const id = randomId();
    const now = this.ctx.now();
    const ports: StoredPort[] = p.resolved.ports.map((x) => ({ ...x }));
    try {
      this.ctx.db
        .insert(apps)
        .values({
          id,
          serverId: p.server.id,
          appId: input.appId,
          name: input.name,
          templateId: p.template.meta.id,
          source: p.template.source,
          version: p.template.meta.version,
          bind: input.bind,
          paramsJson: JSON.stringify(p.resolved.values),
          secretsEnc:
            Object.keys(p.resolved.secrets).length === 0
              ? null
              : this.ctx.box.encrypt(JSON.stringify(p.resolved.secrets), SECRETS_AAD),
          portsJson: JSON.stringify(ports),
          status: 'installing',
          lastError: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } catch {
      release();
      throw new HttpError(
        409,
        'exists',
        undefined,
        'Diesen App-Ordner gibt es auf dem Server schon',
      );
    }
    this.syncPorts(p.server.id, input.appId, input.bind, ports);
    pushVersion(
      this.ctx.db,
      id,
      {
        version: p.template.meta.version,
        compose: p.compose,
        meta: p.template.meta,
        values: p.resolved.values,
      },
      now,
    );
    this.audit('app.installed', id, {
      appId: input.appId,
      name: input.name,
      templateId: p.template.meta.id,
      source: p.template.source,
      serverId: p.server.id,
      bind: input.bind,
      ports: ports.map((x) => ({ port: x.port, protocol: x.protocol })),
      keys: Object.keys(input.params).sort(),
      ...(hasExceptions(p.template)
        ? { exceptions: p.template.meta.exceptions.map((e) => e.kind) }
        : {}),
    });
    const secrets = Object.values(p.resolved.secrets);
    this.run(id, async () => {
      const dir = appDir(input.appId);
      let what = 'Dateien schreiben';
      try {
        await this.ctx.hub.call(
          p.server.id,
          'compose.write',
          {
            dir,
            files: { 'compose.yml': p.compose, '.env': p.env },
            ...(p.dataDirs.length > 0 ? { dataDirs: p.dataDirs } : {}),
          },
          { timeoutMs: WRITE_TIMEOUT_MS },
        );
        what = 'Container starten';
        await this.ctx.hub.call(p.server.id, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS });
        this.setStatus(id, 'running', null);
      } catch (err) {
        this.fail(id, 'app.install_failed', rpcReason(err, what, secrets));
      } finally {
        release();
      }
    });
    return this.get(id);
  }

  private syncPorts(
    serverId: string,
    appId: string,
    bind: string,
    ports: readonly StoredPort[],
  ): void {
    const list = bind === 'all' ? ports.map((p) => ({ port: p.port, proto: p.protocol })) : [];
    this.ctx.ports.syncGame(serverId, portOwner(appId), list);
  }

  private assertIdle(row: AppRow): void {
    if (this.busy.has(row.id)) throw new HttpError(409, 'busy');
    if (row.status === 'installing' || row.status === 'removing' || row.status === 'updating') {
      throw new HttpError(409, 'busy');
    }
    if (!this.ctx.hub.isConnected(row.serverId)) throw new HttpError(409, 'agent_offline');
  }

  action(id: string, action: AppAction, acceptExceptions = false): InstalledApp {
    const row = this.requireRow(id);
    this.assertIdle(row);
    if (action === 'update') return this.update(row, {}, false, acceptExceptions);
    const dir = appDir(row.appId);
    const secrets = Object.values(this.secretsOf(row));
    const needsRam = action === 'start' && row.status !== 'running';
    const minRamMb = this.template(row.templateId)?.meta.minRamMb ?? 0;
    const release = needsRam ? this.admit(row.serverId, minRamMb) : () => undefined;
    this.audit(`app.${action}`, row.id, { appId: row.appId, name: row.name });
    this.run(row.id, async () => {
      const hub = this.ctx.hub;
      try {
        if (action === 'stop' || action === 'restart') {
          await hub.call(row.serverId, 'compose.down', { dir }, { timeoutMs: DOWN_TIMEOUT_MS });
        }
        if (action === 'stop') {
          this.setStatus(row.id, 'stopped', null);
          return;
        }
        await hub.call(row.serverId, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS });
        this.setStatus(row.id, 'running', null);
      } catch (err) {
        const what = action === 'stop' ? 'Stoppen' : 'Container starten';
        this.fail(row.id, `app.${action}_failed`, rpcReason(err, what, secrets));
      } finally {
        release();
      }
    });
    return this.get(row.id);
  }

  /**
   * PUT /api/apps/:id/params: new values for an installed app, then like update
   * (re-render, compose.write, pull, up). Only when the template still exists and
   * the app already runs its version (no silent upgrade: 409 update_first).
   * Generated passwords cannot be changed (the app's database or encrypted data
   * keeps the old one), only pasted secrets (generate false) and plain values.
   */
  updateParams(
    id: string,
    input: Record<string, ParamValue>,
    acceptExceptions = false,
  ): InstalledApp {
    const row = this.requireRow(id);
    this.assertIdle(row);
    const template = this.template(row.templateId);
    if (!template || template.source !== row.source) throw new HttpError(409, 'conflict');
    if (template.meta.version !== row.version) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Erst die App aktualisieren, dann Werte ändern.',
      );
    }
    for (const p of template.meta.params) {
      if (
        p.type === 'password' &&
        p.generate &&
        p.multiline !== true &&
        Object.hasOwn(input, p.key) &&
        input[p.key] !== ''
      ) {
        throw new HttpError(
          400,
          'invalid_input',
          undefined,
          `„${p.label}“ kann nach der Installation nicht geändert werden.`,
        );
      }
    }
    // M43: a port shared as HTTPS keeps its number until the share is off.
    const shared = this.httpsOf(row, parse<StoredPort[]>(row.portsJson) ?? []);
    for (const h of shared) {
      const v = input[h.key];
      const current = (parse<StoredPort[]>(row.portsJson) ?? []).find((x) => x.key === h.key);
      if (h.enabled && v !== undefined && current !== undefined && Number(v) !== current.port) {
        throw new HttpError(
          409,
          'conflict',
          undefined,
          `Erst die HTTPS-Freigabe von „${h.label}“ ausschalten.`,
        );
      }
    }
    return this.update(row, input, true, acceptExceptions);
  }

  /** Values of the row resolved for `meta` (missing keys take defaults). */
  private resolveFor(
    row: AppRow,
    t: Pick<AppTemplate, 'source' | 'meta'>,
    input: Record<string, ParamValue>,
  ): { resolved: ResolvedValues; problems: string[]; prevSecrets: Record<string, string> } {
    const prevSecrets = this.secretsOf(row);
    const prevValues = parse<Record<string, ParamValue>>(row.paramsJson) ?? {};
    const known = new Set(t.meta.params.map((p) => p.key));
    const keep = (r: Record<string, ParamValue>) =>
      Object.fromEntries(Object.entries(r).filter(([k]) => known.has(k)));
    const { resolved, problems } = resolveValues(
      t.meta,
      input,
      { values: keep(prevValues), secrets: keep(prevSecrets) as Record<string, string> },
      undefined,
      lowPortsOf(t),
    );
    return { resolved, problems, prevSecrets };
  }

  /**
   * Update: re-renders compose.yml/.env from the current template (new pinned
   * images) with the stored values, then compose.write, compose.pull, compose.up.
   * Without the template (custom one deleted) only pull and up.
   */
  private update(
    row: AppRow,
    input: Record<string, ParamValue> = {},
    paramsChanged = false,
    acceptExceptions = false,
  ): InstalledApp {
    const template = this.template(row.templateId);
    const server = this.serverRow(row.serverId);
    if (!server) throw new HttpError(404, 'not_found');
    let prevSecrets = this.secretsOf(row);
    let next: Written | null = null;
    if (template && template.source === row.source) {
      if (hasExceptions(template) && !acceptExceptions) {
        throw new HttpError(400, 'invalid_input', undefined, EXCEPTIONS_UNACCEPTED);
      }
      const r = this.resolveFor(row, template, input);
      prevSecrets = r.prevSecrets;
      const all = [
        ...(template.problems ?? []),
        ...checkTemplate(template.meta, template.compose, template.source).problems,
        ...r.problems,
      ];
      const bindIp = this.bindIp(server, row.bind as AppBind);
      if (bindIp === null) all.push('Tailscale-IP unbekannt');
      if (all.length > 0) throw new HttpError(400, 'invalid_input', undefined, hint(all));
      const conflicts = this.portConflicts(row.serverId, r.resolved.ports, row.appId);
      if (conflicts.length > 0) throw new HttpError(409, 'conflict', undefined, hint(conflicts));
      const compose = renderCompose(template.compose, row.appId);
      const checked = this.checkRendered(template, compose, row.appId);
      if (checked.problems.length > 0) {
        throw new HttpError(400, 'invalid_input', undefined, hint(checked.problems));
      }
      if (bindIp === null) throw new HttpError(400, 'invalid_input');
      const env = renderEnv(
        template.meta,
        { appId: row.appId, appDir: appDir(row.appId), bindIp, tz: timeZone() },
        r.resolved,
      );
      next = {
        compose,
        env,
        dataDirs: checked.dataDirs,
        resolved: r.resolved,
        version: template.meta.version,
        meta: template.meta,
      };
    }
    this.audit(paramsChanged ? 'app.params_changed' : 'app.updated', row.id, {
      appId: row.appId,
      name: row.name,
      from: row.version,
      to: next?.version ?? row.version,
      ...(paramsChanged ? { keys: Object.keys(input).sort() } : {}),
    });
    this.writeAndStart(row, next, prevSecrets, 'app.update_failed', (now) => {
      if (next) {
        pushVersion(
          this.ctx.db,
          row.id,
          {
            version: next.version,
            compose: next.compose,
            meta: next.meta,
            values: next.resolved.values,
          },
          now,
        );
      }
    });
    return this.get(row.id);
  }

  /**
   * Background part of update and rollback: compose.write (when there are new
   * files), store the values, pull, up. `onWritten` runs after the files are on
   * the server.
   */
  private writeAndStart(
    row: AppRow,
    next: Written | null,
    prevSecrets: Record<string, string>,
    failAction: string,
    onWritten: (now: number) => void,
  ): void {
    this.setStatus(row.id, 'updating', null);
    const dir = appDir(row.appId);
    const raw = [...Object.values(prevSecrets), ...Object.values(next?.resolved.secrets ?? {})];
    // Also the one-line form of a pasted PEM key, as it stands in .env.
    const secrets = [...raw, ...raw.map((v) => pemBody(v)).filter((v): v is string => v !== null)];
    this.run(row.id, async () => {
      const hub = this.ctx.hub;
      let what = 'Dateien schreiben';
      try {
        if (next) {
          await hub.call(
            row.serverId,
            'compose.write',
            {
              dir,
              files: { 'compose.yml': next.compose, '.env': next.env },
              ...(next.dataDirs.length > 0 ? { dataDirs: next.dataDirs } : {}),
            },
            { timeoutMs: WRITE_TIMEOUT_MS },
          );
          const ports: StoredPort[] = next.resolved.ports.map((x) => ({ ...x }));
          const now = this.ctx.now();
          this.ctx.db
            .update(apps)
            .set({
              version: next.version,
              paramsJson: JSON.stringify(next.resolved.values),
              secretsEnc:
                Object.keys(next.resolved.secrets).length === 0
                  ? null
                  : this.ctx.box.encrypt(JSON.stringify(next.resolved.secrets), SECRETS_AAD),
              portsJson: JSON.stringify(ports),
              updatedAt: now,
            })
            .where(eq(apps.id, row.id))
            .run();
          this.syncPorts(row.serverId, row.appId, row.bind, ports);
          onWritten(now);
        }
        what = 'Images laden';
        await hub.call(row.serverId, 'compose.pull', { dir }, { timeoutMs: PULL_TIMEOUT_MS });
        what = 'Container starten';
        await hub.call(row.serverId, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS });
        this.setStatus(row.id, 'running', null);
      } catch (err) {
        this.fail(row.id, failAction, rpcReason(err, what, secrets));
      }
    });
  }

  // ---- versions and rollback (M29) -----------------------------------------------------

  versions(id: string): AppVersionsResponse {
    const row = this.requireRow(id);
    const h = readHistory(this.ctx.db, row.id);
    const t = this.template(row.templateId);
    return {
      current: row.version,
      available: t && t.source === row.source ? t.meta.version : null,
      history: h.previous.map((e, index) => ({
        index,
        version: e.version,
        replacedAt: e.replacedAt,
        exceptions: row.source === 'builtin' ? e.meta.exceptions : [],
      })),
      exceptions: t && t.source === row.source && hasExceptions(t) ? t.meta.exceptions : [],
    };
  }

  /**
   * Rollback (route: step-up): the compose.yml of an earlier version (its pinned
   * images) with the current values, checked again like an install. Data stays.
   */
  rollback(id: string, index: number, confirmName: string, acceptExceptions = false): InstalledApp {
    const row = this.requireRow(id);
    if (confirmName !== row.appId) throw new HttpError(400, 'confirm_mismatch');
    this.assertIdle(row);
    const server = this.serverRow(row.serverId);
    if (!server) throw new HttpError(404, 'not_found');
    const h = readHistory(this.ctx.db, row.id);
    const entry = h.previous[index];
    if (!entry) throw new HttpError(404, 'not_found');
    const source = row.source === 'custom' || row.source === 'catalog' ? row.source : 'builtin';
    const t = { source, meta: entry.meta } as const;
    if (source === 'builtin' && entry.meta.exceptions.length > 0 && !acceptExceptions) {
      throw new HttpError(400, 'invalid_input', undefined, EXCEPTIONS_UNACCEPTED);
    }
    const r = this.resolveFor(row, t, {});
    const checked = this.checkRendered(t, entry.compose, row.appId);
    const all = [...r.problems, ...checked.problems];
    const bindIp = this.bindIp(server, row.bind as AppBind);
    if (bindIp === null) all.push('Tailscale-IP unbekannt');
    if (all.length > 0 || bindIp === null) {
      throw new HttpError(400, 'invalid_input', undefined, hint(all));
    }
    const conflicts = this.portConflicts(row.serverId, r.resolved.ports, row.appId);
    if (conflicts.length > 0) throw new HttpError(409, 'conflict', undefined, hint(conflicts));
    let env: string;
    try {
      env = renderEnv(
        entry.meta,
        { appId: row.appId, appDir: appDir(row.appId), bindIp, tz: timeZone() },
        r.resolved,
      );
    } catch (err) {
      if (!(err instanceof RenderError)) throw err;
      throw new HttpError(400, 'invalid_input', undefined, 'Werte passen nicht zur alten Version');
    }
    const next: Written = {
      compose: entry.compose,
      env,
      dataDirs: checked.dataDirs,
      resolved: r.resolved,
      version: entry.version,
      meta: entry.meta,
    };
    this.audit('app.rolled_back', row.id, {
      appId: row.appId,
      name: row.name,
      from: row.version,
      to: entry.version,
    });
    this.writeAndStart(row, next, r.prevSecrets, 'app.rollback_failed', (now) => {
      const cur = readHistory(this.ctx.db, row.id);
      const rest = cur.previous.filter((_, i) => i !== index);
      const previous = cur.current ? [{ ...cur.current, replacedAt: now }, ...rest] : rest;
      writeHistory(
        this.ctx.db,
        row.id,
        {
          current: {
            version: entry.version,
            compose: entry.compose,
            meta: entry.meta,
            values: r.resolved.values,
            at: now,
          },
          previous: previous.slice(0, h.previous.length),
        },
        now,
      );
    });
    return this.get(row.id);
  }

  // ---- backups (M29) -------------------------------------------------------------------

  private async backupFiles(row: AppRow): Promise<AppBackupsResponse['backups']> {
    if (!this.ctx.hub.isConnected(row.serverId)) throw new HttpError(409, 'agent_offline');
    let raw: unknown;
    try {
      raw = await this.ctx.hub.call(
        row.serverId,
        'app.backups',
        { appId: row.appId },
        { timeoutMs: LIST_TIMEOUT_MS },
      );
    } catch (err) {
      throw new HttpError(502, 'agent_error', undefined, rpcReason(err, 'Backups lesen'));
    }
    const data = appBackupsDataSchema.safeParse(raw);
    if (!data.success) throw new HttpError(502, 'agent_error');
    const blocked = new Set(readBackupState(this.ctx.db, row.id).unrestorable);
    return data.data.files
      .map((f) => ({
        fileName: f.fileName,
        sizeBytes: f.sizeBytes,
        createdAt: f.mtimeMs,
        restorable: !blocked.has(f.fileName),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private backupResponse(row: AppRow, backups: AppBackupsResponse['backups']): AppBackupsResponse {
    const s = readBackupState(this.ctx.db, row.id);
    return {
      backups,
      schedule: s.schedule,
      running: this.busy.has(row.id),
      lastBackupAt: s.lastBackupAt,
      lastError: s.lastError,
    };
  }

  async backups(id: string): Promise<AppBackupsResponse> {
    const row = this.requireRow(id);
    return this.backupResponse(row, await this.backupFiles(row));
  }

  setBackupSchedule(id: string, schedule: AppBackupSchedule): AppBackupsResponse {
    const row = this.requireRow(id);
    setSchedule(this.ctx.db, row.id, schedule, this.ctx.now());
    this.audit('app.backup_schedule', row.id, { appId: row.appId, ...schedule });
    return this.backupResponse(row, []);
  }

  /** Backup now (admin) or from the schedule (system). The app keeps running. */
  backupNow(id: string, actor: 'admin' | 'system' = 'admin'): AppBackupsResponse {
    const row = this.requireRow(id);
    if (row.status === 'installing' || row.status === 'removing') throw new HttpError(409, 'busy');
    if (this.busy.has(row.id)) throw new HttpError(409, 'busy');
    if (!this.ctx.hub.isConnected(row.serverId)) throw new HttpError(409, 'agent_offline');
    const keep = readBackupState(this.ctx.db, row.id).schedule.keep;
    if (actor === 'admin') this.audit('app.backup', row.id, { appId: row.appId });
    this.run(row.id, async () => {
      let error: string | null = null;
      let unrestorable: string | null = null;
      try {
        const raw = await this.ctx.hub.call(
          row.serverId,
          'app.backup',
          { appId: row.appId, keep },
          { timeoutMs: BACKUP_TIMEOUT_MS },
        );
        const d = appBackupDataSchema.safeParse(raw);
        if (!d.success) error = 'Antwort des Agents ungültig';
        else if (!d.data.restorable) unrestorable = d.data.fileName;
      } catch (err) {
        error = rpcReason(err, 'Backup');
      }
      const now = this.ctx.now();
      const s = readBackupState(this.ctx.db, row.id);
      writeBackupState(
        this.ctx.db,
        row.id,
        {
          ...s,
          lastBackupAt: error === null ? now : s.lastBackupAt,
          lastError:
            error !== null ? error.slice(0, 300) : unrestorable !== null ? NOT_RESTORABLE : null,
          unrestorable:
            unrestorable === null
              ? s.unrestorable
              : [unrestorable, ...s.unrestorable].slice(0, APP_BACKUP_MAX_FILES),
        },
        now,
      );
      if (error !== null) {
        writeAudit(this.ctx.db, now, {
          actor: 'system',
          action: 'app.backup_failed',
          target: row.id,
          details: { appId: row.appId, reason: error.slice(0, 300) },
        });
      }
    });
    return this.backupResponse(row, []);
  }

  /**
   * Restore (route: step-up): stop the app, swap data/ for the archive's, start
   * it again when it ran before.
   */
  restore(id: string, fileName: string, confirmName: string): AppBackupsResponse {
    const row = this.requireRow(id);
    if (confirmName !== row.appId) throw new HttpError(400, 'confirm_mismatch');
    if (readBackupState(this.ctx.db, row.id).unrestorable.includes(fileName)) {
      throw new HttpError(409, 'conflict', undefined, NOT_RESTORABLE);
    }
    this.assertIdle(row);
    const wasRunning = row.status === 'running';
    const release = wasRunning
      ? this.admit(row.serverId, this.template(row.templateId)?.meta.minRamMb ?? 0)
      : () => undefined;
    this.audit('app.restored', row.id, { appId: row.appId, fileName });
    this.setStatus(row.id, 'updating', null);
    const dir = appDir(row.appId);
    this.run(row.id, async () => {
      const hub = this.ctx.hub;
      let what = 'Stoppen';
      let stopped = false;
      try {
        await hub.call(row.serverId, 'compose.down', { dir }, { timeoutMs: DOWN_TIMEOUT_MS });
        stopped = true;
        what = 'Wiederherstellen';
        const raw = await hub.call(
          row.serverId,
          'app.restore',
          { appId: row.appId, fileName },
          { timeoutMs: RESTORE_TIMEOUT_MS },
        );
        if (!appRestoreDataSchema.safeParse(raw).success) throw new Error('bad result');
        if (wasRunning) {
          what = 'Container starten';
          await hub.call(row.serverId, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS });
          this.setStatus(row.id, 'running', null);
        } else {
          this.setStatus(row.id, 'stopped', null);
        }
      } catch (err) {
        this.fail(row.id, 'app.restore_failed', rpcReason(err, what));
        // The old data stays in place when the restore fails: bring the app back up.
        if (stopped && wasRunning && what === 'Wiederherstellen') {
          await hub
            .call(row.serverId, 'compose.up', { dir }, { timeoutMs: UP_TIMEOUT_MS })
            .catch(() => undefined);
        }
      } finally {
        release();
      }
    });
    return this.backupResponse(row, []);
  }

  /** Schedule tick: at the chosen hour, at most once a day per app. */
  backupTick(): void {
    const now = this.ctx.now();
    const hour = localTime(now).hour;
    for (const id of backupStateIds(this.ctx.db)) {
      const s = readBackupState(this.ctx.db, id);
      if (!s.schedule.enabled || s.schedule.hour !== hour) continue;
      if (s.lastBackupAt !== null && now - s.lastBackupAt < BACKUP_MIN_GAP_MS) continue;
      const row = this.row(id);
      if (!row || this.busy.has(row.id) || !this.ctx.hub.isConnected(row.serverId)) continue;
      if (row.status === 'installing' || row.status === 'removing') continue;
      try {
        this.backupNow(row.id, 'system');
      } catch {
        // Busy or offline: the next tick of the hour tries again.
      }
    }
  }

  remove(id: string, confirmName: string, deleteData: boolean): void {
    const row = this.requireRow(id);
    if (confirmName !== row.appId) throw new HttpError(400, 'confirm_mismatch');
    if (this.busy.has(row.id) || row.status === 'removing') throw new HttpError(409, 'busy');
    if (!this.ctx.hub.isConnected(row.serverId)) throw new HttpError(409, 'agent_offline');
    this.setStatus(row.id, 'removing', null);
    const secrets = Object.values(this.secretsOf(row));
    this.run(row.id, async () => {
      try {
        await this.httpsOffAll(row);
      } catch (err) {
        // Never remove an app whose port may stay shared on the tailnet.
        const why = err instanceof HttpError && err.userMessage ? err.userMessage : 'Agent-Fehler';
        this.fail(
          row.id,
          'app.remove_failed',
          `HTTPS-Freigabe ließ sich nicht abschalten (${why}). Nichts entfernt.`,
        );
        return;
      }
      try {
        await this.ctx.hub.call(
          row.serverId,
          'app.remove',
          { appId: row.appId, deleteData },
          { timeoutMs: REMOVE_TIMEOUT_MS },
        );
        this.ctx.db.delete(apps).where(eq(apps.id, row.id)).run();
        forgetApp(this.ctx.db, row.id);
        this.ctx.ports.releaseGame(row.serverId, portOwner(row.appId));
        this.audit('app.removed', row.id, {
          appId: row.appId,
          name: row.name,
          serverId: row.serverId,
          deleteData,
        });
      } catch (err) {
        this.fail(row.id, 'app.remove_failed', rpcReason(err, 'Entfernen', secrets));
      }
    });
  }

  // ---- helpers -----------------------------------------------------------------------

  private run(id: string, fn: () => Promise<void>): void {
    this.busy.add(id);
    const p = fn()
      .catch((err: unknown) => {
        this.ctx.log.error(
          { appId: id, err: err instanceof Error ? err.name : 'error' },
          'app job failed',
        );
      })
      .finally(() => {
        this.busy.delete(id);
        this.tracked.delete(p);
      });
    this.tracked.add(p);
  }

  private setStatus(id: string, status: AppStatus, lastError: string | null): void {
    this.ctx.db
      .update(apps)
      .set({
        status,
        lastError: lastError === null ? null : lastError.slice(0, 300),
        updatedAt: this.ctx.now(),
      })
      .where(eq(apps.id, id))
      .run();
  }

  private fail(id: string, action: string, reason: string): void {
    const row = this.row(id);
    if (!row) return;
    this.setStatus(id, 'error', reason);
    writeAudit(this.ctx.db, this.ctx.now(), {
      actor: 'system',
      action,
      target: id,
      details: { appId: row.appId, reason: reason.slice(0, 300) },
    });
    this.ctx.log.info({ id, action }, 'app action failed');
  }

  private audit(action: string, target: string, details?: Record<string, unknown>): void {
    writeAudit(this.ctx.db, this.ctx.now(), {
      actor: 'admin',
      action,
      target,
      ...(details ? { details } : {}),
    });
  }

  idle(): Promise<void> {
    return Promise.all([...this.tracked]).then(() => undefined);
  }

  /** Running jobs finish on their own (idle); the schedule tick is stopped by the handle. */
  stop(): void {
    this.busy.clear();
  }
}

/** Files and values of a version about to be written (update, rollback). */
interface Written {
  compose: string;
  env: string;
  dataDirs: string[];
  resolved: ResolvedValues;
  version: string;
  meta: AppTemplateMeta;
}

/** Database id of an installed app (installedAppIdSchema: 16 URL-safe chars). */
const randomId = (): string => randomToken(12);

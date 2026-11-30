import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { eq } from 'drizzle-orm';
import { isAlias, isNode, parseDocument, stringify as stringifyYaml, visit } from 'yaml';
import {
  gameModInstallRequestSchema,
  recipeApplyRequestSchema,
  recipeApplyResponseSchema,
  recipeExportResponseSchema,
  recipePreviewRequestSchema,
  recipePreviewSchema,
  recipeSchema,
  redactSecretText,
  STACK_SECRET_PLACEHOLDER,
  RECIPE_KIND,
  RECIPE_VERSION,
  serverIdParamsSchema,
  type Recipe,
  type RecipePreview,
  type RecipeStep,
} from '@hz/shared';
import type { AppService } from '../appstore/service.js';
import type { Clock } from '../clock.js';
import { containerCoreId, type ContainerService } from '../containers/service.js';
import { randomToken } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { containers as containersTable } from '../db/schema.js';
import type { GameModsService } from '../games/mods.js';
import type { GameService } from '../games/service.js';
import { HttpError } from '../http/errors.js';
import { injectAs } from '../http/inject.js';
import type { ModuleService } from '../modules/service.js';
import type { SelfhealService } from '../selfheal/service.js';
import type { ServerService } from '../servers/service.js';
import type { TaskService } from '../tasks/service.js';
import type { ThrottleService } from '../throttle/service.js';

/**
 * Server-Rezept (docs/M24-KI-PLAN.md, Zusatzpaket 3): export of what the hub set
 * up on a server as YAML, import on another server step by step.
 *
 * Export never contains secrets: app passwords (stored encrypted, apart from the
 * params), secret game fields, command tasks, compose files of stacks, website
 * check ids. Import parses the YAML without aliases, checks it against
 * recipeSchema only, and runs every step through the existing route of the
 * admin (POST /api/apps/templates runs the M21 compose check, POST /api/apps,
 * POST /api/games, ...), so every value is checked a second time there.
 */

const PASSWORD_KEY = /(?:PASS|SECRET|TOKEN|KEY)/;

/**
 * An own app template in the export: literal values of secret-looking keys (and
 * known token formats) are blanked, `${VAR}` references stay (their values are
 * params, regenerated on the target). Same redactor as the stack versions.
 */
export function exportCompose(compose: string): string {
  return redactSecretText(compose).split(STACK_SECRET_PLACEHOLDER).join('');
}

const invalid = (message: string) => new HttpError(400, 'invalid_input', undefined, message);

/** YAML text to a plain value: no aliases, no tags, no duplicate keys, no warnings. */
function parseStrictYaml(text: string): unknown {
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0 || doc.warnings.length > 0) {
    throw invalid('Rezept ist kein gültiges YAML.');
  }
  let tagged = false;
  visit(doc, (_key, node) => {
    if (isAlias(node) || (isNode(node) && node.tag !== undefined && node.tag !== null)) {
      tagged = true;
      return visit.BREAK;
    }
    return undefined;
  });
  if (tagged || (doc.contents && isNode(doc.contents) && doc.contents.tag)) {
    throw invalid('Rezept darf keine YAML-Tags oder Aliase enthalten.');
  }
  try {
    return doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw invalid('Rezept ist kein gültiges YAML.');
  }
}

export interface RecipeDeps {
  db: Db;
  now: Clock;
  servers: ServerService;
  containers: ContainerService;
  games: GameService;
  mods: GameModsService;
  apps: AppService;
  tasks: TaskService;
  selfheal: SelfhealService;
  throttle: ThrottleService;
  modules: ModuleService;
}

function archOf(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const a = raw.toLowerCase();
  if (a === 'x86_64' || a === 'amd64') return 'amd64';
  if (a === 'aarch64' || a === 'arm64') return 'arm64';
  return a.slice(0, 20);
}

const ramMbOf = (g: string): number => Number(g.replace(/G$/, '')) * 1024;

/** Parses recipe YAML: no aliases, no prototype keys, then the strict schema only. */
export function parseRecipe(text: string): Recipe {
  if (/(^|[\s{,])["']?__proto__["']?\s*:/m.test(text)) {
    throw new HttpError(400, 'invalid_input', undefined, 'Rezept ungültig.');
  }
  const raw = parseStrictYaml(text);
  const p = recipeSchema.safeParse(raw);
  if (!p.success) {
    const v = (raw as { version?: unknown } | null)?.version;
    throw new HttpError(
      400,
      'invalid_input',
      undefined,
      typeof v === 'number' && v !== RECIPE_VERSION
        ? `Rezept-Version ${v} wird nicht unterstützt.`
        : 'Rezept passt nicht zum Schema.',
    );
  }
  return p.data;
}

type Step =
  | { kind: 'template'; i: number }
  | { kind: 'app'; i: number }
  | { kind: 'game'; i: number }
  | { kind: 'mods'; i: number }
  | { kind: 'priority'; i: number; game: boolean }
  | { kind: 'selfheal'; i: number }
  | { kind: 'task'; i: number };

/** The fixed order of the import: templates, apps, games, mods, priorities, selfheal, tasks. */
export function stepsOf(r: Recipe): Step[] {
  const out: Step[] = [];
  r.templates.forEach((_, i) => out.push({ kind: 'template', i }));
  r.apps.forEach((_, i) => out.push({ kind: 'app', i }));
  r.games.forEach((_, i) => out.push({ kind: 'game', i }));
  r.games.forEach((g, i) => {
    if (g.mods.length > 0) out.push({ kind: 'mods', i });
  });
  r.games.forEach((g, i) => {
    if (g.priority) out.push({ kind: 'priority', i, game: true });
  });
  r.priorities.forEach((_, i) => out.push({ kind: 'priority', i, game: false }));
  r.selfheal.forEach((_, i) => out.push({ kind: 'selfheal', i }));
  r.tasks.forEach((_, i) => out.push({ kind: 'task', i }));
  return out;
}

export class RecipeService {
  constructor(private readonly d: RecipeDeps) {}

  // ---- export ------------------------------------------------------------------------

  build(serverId: string): Recipe {
    const d = this.d;
    const det = d.servers.detail(serverId);
    if (!det) throw new HttpError(404, 'not_found');
    const templates = new Map<string, Recipe['templates'][number]>();
    const apps: Recipe['apps'] = [];
    if (d.modules.enabled('apps')) {
      for (const a of d.apps.list().filter((x) => x.serverId === serverId)) {
        const t = d.apps.template(a.templateId);
        const secretKeys = new Set(
          (t?.meta.params ?? []).filter((p) => p.type === 'password').map((p) => p.key),
        );
        const params = Object.fromEntries(
          Object.entries(a.params).filter(
            ([k, v]) =>
              !secretKeys.has(k) &&
              !PASSWORD_KEY.test(k) &&
              (typeof v !== 'string' || (v.length <= 200 && !/[\0$\r\n]/.test(v))),
          ),
        );
        apps.push({ templateId: a.templateId, appId: a.appId, name: a.name, bind: a.bind, params });
        if (a.source === 'custom' && t && !templates.has(t.meta.id)) {
          templates.set(t.meta.id, { meta: t.meta, compose: exportCompose(t.compose) });
        }
      }
    }
    const games: Recipe['games'] = [];
    if (d.modules.enabled('games')) {
      for (const s of d.games.list().filter((g) => g.serverId === serverId)) {
        const row = d.games.row(s.id);
        if (!row) continue;
        const tpl = d.games.templates.get(row.templateId)?.template;
        const secret = new Set(
          (tpl?.fields ?? [])
            .filter((f) => f.type === 'text' && f.secret === true)
            .map((f) => f.key),
        );
        const values = Object.fromEntries(
          Object.entries(d.games.fieldValuesOf(row)).filter(
            ([k, v]) =>
              !secret.has(k) &&
              !PASSWORD_KEY.test(k) &&
              (typeof v !== 'string' || (v.length <= 200 && !/[\0$\r\n]/.test(v))),
          ),
        );
        const prio = d.throttle.gamePriority(s.id);
        games.push({
          templateId: row.templateId,
          name: row.name,
          values,
          autoStopMinutes: row.autoStopMinutes,
          wakeOnConnect: row.wakeOnConnect,
          mods: d.mods.installedProjects(s.id).map((m) => ({
            projectId: m.projectId,
            title: m.title.slice(0, 200),
          })),
          priority:
            prio.priority === 'normal' && !prio.allowStop
              ? null
              : {
                  priority: prio.priority,
                  allowStop: prio.allowStop,
                  allowStopWithPlayers: prio.allowStopWithPlayers,
                },
        });
      }
    }
    const rows = d.db
      .select()
      .from(containersTable)
      .where(eq(containersTable.serverId, serverId))
      .all();
    const priorities: Recipe['priorities'] = [];
    for (const row of rows) {
      const p = d.throttle.containerPriority(row.id);
      if (p.protected || p.gameId !== null) continue;
      if (p.priority === 'normal' && !p.allowStop) continue;
      priorities.push({ container: row.name, priority: p.priority, allowStop: p.allowStop });
    }
    const selfheal: Recipe['selfheal'] = d.modules.enabled('selfheal')
      ? d.selfheal
          .rules()
          .filter((r) => r.serverId === serverId)
          .map((r) => ({ container: r.container, mode: r.mode }))
      : [];
    const tasks: Recipe['tasks'] = [];
    if (d.modules.enabled('tasks')) {
      for (const t of d.tasks.list().filter((x) => x.serverId === serverId)) {
        // Command tasks may hold a secret in the command: never exported.
        if (t.action.kind === 'command') continue;
        tasks.push({
          name: t.name,
          action: t.action,
          schedule: t.schedule,
          enabled: t.enabled,
          notifyOnFailure: t.notifyOnFailure,
        });
      }
    }
    const appNames = new Set(apps.map((a) => a.appId));
    const gameNames = new Set(games.map((g) => g.name));
    const stacks = new Map<string, Set<string>>();
    for (const row of rows) {
      const p = row.composeProject;
      if (!p || appNames.has(p) || gameNames.has(p) || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(p)) {
        continue;
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,255}$/.test(row.image)) continue;
      const set = stacks.get(p) ?? new Set<string>();
      set.add(row.image);
      stacks.set(p, set);
    }
    return recipeSchema.parse({
      kind: RECIPE_KIND,
      version: RECIPE_VERSION,
      exportedAt: new Date(d.now()).toISOString(),
      source: {
        name: det.server.name.slice(0, 64),
        arch: archOf(det.server.arch),
        ramBytes: det.ram?.totalBytes ?? null,
      },
      templates: [...templates.values()],
      apps,
      games,
      tasks,
      selfheal,
      priorities,
      stacks: [...stacks.entries()]
        .slice(0, 50)
        .map(([project, images]) => ({ project, images: [...images].slice(0, 30) })),
    });
  }

  export(serverId: string) {
    const r = this.build(serverId);
    const yaml = `# Homelab-Zentrale Server-Rezept v${RECIPE_VERSION}. Ohne Passwörter und Tokens.\n${stringifyYaml(r)}`;
    const base =
      r.source.name
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 60) || 'server';
    return recipeExportResponseSchema.parse({
      yaml,
      fileName: `${base}.rezept.yaml`,
      counts: {
        apps: r.apps.length,
        games: r.games.length,
        tasks: r.tasks.length,
        selfheal: r.selfheal.length,
        priorities: r.priorities.length,
        stacks: r.stacks.length,
      },
    });
  }

  // ---- import ------------------------------------------------------------------------

  private target(serverId: string) {
    const det = this.d.servers.detail(serverId);
    if (!det) throw new HttpError(404, 'not_found');
    return det;
  }

  preview(serverId: string, yaml: string): RecipePreview {
    const r = parseRecipe(yaml);
    const det = this.target(serverId);
    const arch = archOf(det.server.arch);
    const d = this.d;
    const steps: RecipeStep[] = [];
    const archProblem = (list: readonly string[] | undefined): string[] =>
      arch && list && !list.includes(arch) ? [`Läuft nicht auf ${arch}.`] : [];
    const existingApps = new Set(
      d.modules.enabled('apps')
        ? d.apps
            .list()
            .filter((a) => a.serverId === serverId)
            .map((a) => a.appId)
        : [],
    );
    const existingGames = new Set(
      d.modules.enabled('games')
        ? d.games
            .list()
            .filter((g) => g.serverId === serverId)
            .map((g) => g.name)
        : [],
    );
    const off = (m: 'apps' | 'games' | 'tasks' | 'selfheal', label: string): string[] =>
      d.modules.enabled(m) ? [] : [`Modul ${label} ist aus.`];
    let ramNeedMb = 0;
    for (const [index, s] of stepsOf(r).entries()) {
      const base = {
        index,
        kind: s.kind,
        ramMb: null,
        ports: [] as number[],
        notes: [] as string[],
      };
      switch (s.kind) {
        case 'template': {
          const t = r.templates[s.i];
          if (!t) break;
          const have = d.apps.template(t.meta.id);
          steps.push({
            ...base,
            title: `Eigene App-Vorlage ${t.meta.name} anlegen`,
            notes: have
              ? ['Gibt es schon, wird übersprungen.']
              : ['Compose wird wie beim Anlegen geprüft.'],
            problems: [
              ...off('apps', 'App-Store'),
              ...(have && have.source === 'builtin' ? ['ID einer eingebauten Vorlage.'] : []),
            ],
          });
          break;
        }
        case 'app': {
          const a = r.apps[s.i];
          if (!a) break;
          const t =
            d.apps.template(a.templateId) ??
            r.templates.find((x) => x.meta.id === a.templateId) ??
            null;
          const params = t?.meta.params ?? [];
          const ports = params
            .filter((p) => p.type === 'port')
            .map((p) => {
              const v = a.params[p.key];
              return typeof v === 'number' ? v : p.type === 'port' ? p.default : 0;
            });
          const pw = params.filter((p) => p.type === 'password');
          ramNeedMb += t?.meta.minRamMb ?? 0;
          steps.push({
            ...base,
            title: `App ${a.name} anlegen`,
            ramMb: t?.meta.minRamMb ?? null,
            ports,
            notes: [
              ...pw
                .filter((p) => p.type === 'password' && p.generate)
                .map((p) => `${p.label}: wird neu erzeugt`),
              ...pw
                .filter((p) => p.type === 'password' && !p.generate)
                .map((p) => `${p.label}: danach neu eintragen`),
            ].slice(0, 10),
            problems: [
              ...off('apps', 'App-Store'),
              ...(t ? archProblem(t.meta.arch) : ['Vorlage fehlt.']),
              ...(existingApps.has(a.appId) ? ['Diese App gibt es auf dem Server schon.'] : []),
            ],
          });
          break;
        }
        case 'game': {
          const g = r.games[s.i];
          if (!g) break;
          const tpl = d.games.templates.get(g.templateId)?.template;
          const ram = tpl
            ? ramMbOf(
                typeof g.values.MEMORY === 'string' && /^\d{1,3}G$/.test(g.values.MEMORY)
                  ? g.values.MEMORY
                  : tpl.ram.recommended,
              )
            : null;
          ramNeedMb += ram ?? 0;
          const secrets = (tpl?.fields ?? []).filter((f) => f.type === 'text' && f.secret === true);
          steps.push({
            ...base,
            title: `Gameserver ${g.name} anlegen`,
            ramMb: ram,
            ports: (tpl?.ports ?? []).map((p) => p.default).slice(0, 20),
            notes: [
              ...secrets.map((f) => `${f.label}: wird neu erzeugt`),
              'Die Welt kommt über ein Backup, nicht über das Rezept.',
            ].slice(0, 10),
            problems: [
              ...off('games', 'Gameserver'),
              ...(tpl ? archProblem(tpl.arch) : ['Vorlage fehlt.']),
              ...(existingGames.has(g.name)
                ? ['Diesen Gameserver gibt es auf dem Server schon.']
                : []),
            ],
          });
          break;
        }
        case 'mods': {
          const g = r.games[s.i];
          if (!g) break;
          steps.push({
            ...base,
            title: `${g.mods.length} Mods für ${g.name} installieren`,
            notes: ['Erst, wenn der Gameserver fertig eingerichtet ist.'],
            problems: off('games', 'Gameserver'),
          });
          break;
        }
        case 'priority': {
          const name = s.game ? r.games[s.i]?.name : r.priorities[s.i]?.container;
          const prio = s.game ? r.games[s.i]?.priority?.priority : r.priorities[s.i]?.priority;
          steps.push({
            ...base,
            title: `Priorität ${prio ?? ''} für ${name ?? ''}`,
            notes: s.game ? [] : ['Der Container muss schon laufen.'],
            problems: [],
          });
          break;
        }
        case 'selfheal': {
          const x = r.selfheal[s.i];
          steps.push({
            ...base,
            title: `Selbstheilung für ${x?.container ?? ''}`,
            problems: off('selfheal', 'Selbstheilung'),
          });
          break;
        }
        case 'task': {
          const x = r.tasks[s.i];
          steps.push({
            ...base,
            title: `Aufgabe ${x?.name ?? ''} anlegen`,
            problems: off('tasks', 'Geplante Aufgaben'),
          });
          break;
        }
      }
    }
    const ram = det.ram;
    return recipePreviewSchema.parse({
      sourceName: r.source.name,
      exportedAt: r.exportedAt,
      steps,
      arch: {
        source: r.source.arch,
        target: arch,
        ok: !r.source.arch || !arch || r.source.arch === arch,
      },
      ramNeedMb,
      ramFreeMb: ram ? Math.max(0, Math.round((ram.totalBytes - ram.usedBytes) / 1048576)) : null,
      stacks: r.stacks.map((x) => x.project),
    });
  }

  private gameIdOn(serverId: string, name: string): string {
    const g = this.d.games.list().find((x) => x.serverId === serverId && x.name === name);
    if (!g) {
      throw new HttpError(409, 'conflict', undefined, 'Gameserver ist noch nicht angelegt.');
    }
    return g.id;
  }

  /** One import step through its existing route, as the admin of `request`. */
  async apply(
    root: FastifyInstance,
    request: Parameters<typeof injectAs>[1],
    serverId: string,
    yaml: string,
    index: number,
  ): Promise<{ status: number; error: unknown | null; message: string }> {
    const r = parseRecipe(yaml);
    this.target(serverId);
    const s = stepsOf(r)[index];
    if (!s) throw new HttpError(404, 'not_found');
    const run = async (
      method: 'POST' | 'PUT',
      url: string,
      body: unknown,
      ok: string,
    ): Promise<{ status: number; error: unknown | null; message: string }> => {
      const res = await injectAs(root, request, method, url, body);
      return {
        status: res.status,
        error: res.error,
        message: res.error === null ? ok : (res.message ?? ''),
      };
    };
    const enc = encodeURIComponent;
    switch (s.kind) {
      case 'template': {
        const t = r.templates[s.i];
        if (!t) break;
        if (this.d.apps.template(t.meta.id)) {
          return { status: 200, error: null, message: 'Vorlage gibt es schon, übersprungen.' };
        }
        // The M21 compose check runs in this route.
        return run('POST', '/api/apps/templates', t, `Vorlage ${t.meta.name} angelegt.`);
      }
      case 'app': {
        const a = r.apps[s.i];
        if (!a) break;
        // Passwords are not in the recipe: the core generates them (generate: true).
        return run(
          'POST',
          '/api/apps',
          {
            templateId: a.templateId,
            serverId,
            appId: a.appId,
            name: a.name,
            bind: a.bind,
            params: a.params,
          },
          `App ${a.name} wird angelegt.`,
        );
      }
      case 'game': {
        const g = r.games[s.i];
        if (!g) break;
        const tpl = this.d.games.templates.get(g.templateId)?.template;
        const fresh = Object.fromEntries(
          (tpl?.fields ?? [])
            .filter((f) => f.type === 'text' && f.secret === true && f.optional !== true)
            .map((f) => [f.key, randomToken(12).replace(/[^A-Za-z0-9]/g, 'x')]),
        );
        return run(
          'POST',
          '/api/games',
          {
            templateId: g.templateId,
            serverId,
            name: g.name,
            values: { ...g.values, ...fresh },
            autoStopMinutes: g.autoStopMinutes,
            wakeOnConnect: g.wakeOnConnect,
          },
          `Gameserver ${g.name} wird eingerichtet.`,
        );
      }
      case 'mods': {
        const g = r.games[s.i];
        if (!g) break;
        const id = this.gameIdOn(serverId, g.name);
        let failed = 0;
        let last: { status: number; error: unknown } | null = null;
        for (const m of g.mods) {
          const body = gameModInstallRequestSchema.parse({ projectId: m.projectId });
          const res = await injectAs(root, request, 'POST', `/api/games/${enc(id)}/mods`, body);
          if (res.error !== null) {
            failed += 1;
            last = { status: res.status, error: res.error };
          }
        }
        if (last && failed === g.mods.length) return { ...last, message: 'Keine Mod installiert.' };
        return {
          status: 200,
          error: null,
          message:
            failed === 0
              ? `${g.mods.length} Mods installiert.`
              : `${g.mods.length - failed} von ${g.mods.length} Mods installiert.`,
        };
      }
      case 'priority': {
        if (s.game) {
          const g = r.games[s.i];
          if (!g?.priority) break;
          const id = this.gameIdOn(serverId, g.name);
          return run(
            'PUT',
            `/api/games/${enc(id)}/priority`,
            g.priority,
            `Priorität für ${g.name} gesetzt.`,
          );
        }
        const p = r.priorities[s.i];
        if (!p) break;
        const cid = containerCoreId(serverId, p.container);
        if (!this.d.containers.row(cid)) {
          throw new HttpError(409, 'conflict', undefined, 'Container läuft noch nicht.');
        }
        return run(
          'PUT',
          `/api/containers/${enc(cid)}/priority`,
          { priority: p.priority, allowStop: p.allowStop },
          `Priorität für ${p.container} gesetzt.`,
        );
      }
      case 'selfheal': {
        const x = r.selfheal[s.i];
        if (!x) break;
        return run(
          'PUT',
          `/api/selfheal/rules/${enc(serverId)}/${enc(x.container)}`,
          { mode: x.mode, checkId: null },
          `Selbstheilung für ${x.container} gesetzt.`,
        );
      }
      case 'task': {
        const x = r.tasks[s.i];
        if (!x) break;
        return run('POST', '/api/tasks', { serverId, ...x }, `Aufgabe ${x.name} angelegt.`);
      }
    }
    throw new HttpError(404, 'not_found');
  }
}

export interface RecipeRoutesOptions {
  db: Db;
  now: Clock;
  recipes: RecipeService;
  root: FastifyInstance;
}

/** /api/servers/:id/recipe and /api/recipes/* (admin session, always on). */
export const recipeRoutes: FastifyPluginAsync<RecipeRoutesOptions> = async (app, o) => {
  const audit = (action: string, target: string, details: Record<string, unknown>) =>
    writeAudit(o.db, o.now(), { actor: 'admin', action, target, details });

  app.get('/servers/:id/recipe', async (request) => {
    const { id } = serverIdParamsSchema.parse(request.params);
    const out = o.recipes.export(id);
    audit('recipe.export', id, out.counts);
    return out;
  });

  app.post('/recipes/preview', async (request) => {
    const { serverId, yaml } = recipePreviewRequestSchema.parse(request.body);
    return o.recipes.preview(serverId, yaml);
  });

  app.post('/recipes/apply', async (request, reply) => {
    const { serverId, yaml, step } = recipeApplyRequestSchema.parse(request.body);
    const res = await o.recipes.apply(o.root, request, serverId, yaml, step);
    audit(res.error === null ? 'recipe.step' : 'recipe.step_failed', serverId, {
      step,
      status: res.status,
    });
    if (res.error !== null) return reply.code(res.status).send(res.error);
    return recipeApplyResponseSchema.parse({ ok: true, message: res.message.slice(0, 300) });
  });
};

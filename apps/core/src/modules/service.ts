import type { FastifyInstance } from 'fastify';
import { MODULE_DEFAULTS, MODULES, modulesSchema, type ModuleId, type Modules } from '@hz/shared';
import type { Clock } from '../clock.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { decodedPath } from '../auth/guard.js';
import { sendError } from '../http/errors.js';

export const MODULES_SETTING = 'modules';

/**
 * Optional modules (packages/shared/src/api/modules.ts). Stored in `settings`
 * (row written by migration 10). Listeners start/stop the module's pollers,
 * connections and jobs, so a switch works without restart.
 */
export class ModuleService {
  private cached: Modules | null = null;
  private readonly listeners = new Set<(id: ModuleId, on: boolean) => void>();

  constructor(
    private readonly db: Db,
    private readonly now: Clock,
  ) {}

  get(): Modules {
    if (this.cached) return this.cached;
    const parsed = modulesSchema.partial().safeParse(readSetting(this.db, MODULES_SETTING) ?? {});
    const next: Modules = { ...MODULE_DEFAULTS };
    if (parsed.success) {
      for (const m of MODULES) {
        const v = parsed.data[m];
        if (v !== undefined) next[m] = v;
      }
    }
    this.cached = next;
    return next;
  }

  enabled(id: ModuleId): boolean {
    return this.get()[id];
  }

  /** Applies a patch; returns the modules whose state changed. */
  set(patch: { [K in ModuleId]?: boolean | undefined }): ModuleId[] {
    const prev = this.get();
    const next: Modules = { ...prev };
    for (const m of MODULES) {
      const v = patch[m];
      if (v !== undefined) next[m] = v;
    }
    const changed = MODULES.filter((m) => prev[m] !== next[m]);
    if (changed.length === 0) return [];
    writeSetting(this.db, MODULES_SETTING, next, this.now());
    this.cached = next;
    for (const m of changed) for (const fn of this.listeners) fn(m, next[m]);
    return changed;
  }

  private readonly offGuards = new Map<ModuleId, () => string | null>();

  /** A module may refuse being switched off (fixed German reason, or null). */
  setOffGuard(id: ModuleId, fn: () => string | null): void {
    this.offGuards.set(id, fn);
  }

  /** Reason why this patch must not switch a module off, or null. */
  offRefusal(patch: { [K in ModuleId]?: boolean | undefined }): string | null {
    const current = this.get();
    for (const m of MODULES) {
      if (patch[m] !== false || !current[m]) continue;
      const why = this.offGuards.get(m)?.() ?? null;
      if (why !== null) return why;
    }
    return null;
  }

  onChange(fn: (id: ModuleId, on: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

/** Path prefixes of each module (API, share pages of friends, share gateway API). */
const MODULE_PREFIXES: Record<ModuleId, readonly string[]> = {
  github: ['/api/github'],
  homeassistant: ['/api/ha'],
  games: [
    '/api/games',
    '/api/whitelist-requests',
    '/api/shares',
    '/api/settings/share-gateway',
    '/api/share-gateway',
    '/s',
    // M26 friends and the share gateway assistant
    '/api/friends',
    '/api/share-setup',
    // M39 Teil 2 invitation links
    '/api/invites',
    // M44 accounts and roles
    '/api/accounts',
    // M15 game relay
    '/api/relay',
  ],
  proxmox: ['/api/proxmox'],
  dnsfilter: ['/api/dnsfilter'],
  // M32: Automatische Portfreigabe rides on the FRITZ!Box connection.
  fritzbox: ['/api/fritzbox', '/api/portforward'],
  uptimekuma: ['/api/uptimekuma'],
  storage: ['/api/storage'],
  logsearch: ['/api/logsearch'],
  vulnscan: ['/api/vulnscan'],
  fail2ban: ['/api/fail2ban'],
  discordbot: ['/api/discord-bot'],
  voice: ['/api/voice'],
  tasks: ['/api/tasks'],
  selfheal: ['/api/selfheal'],
  speedtest: ['/api/speedtest'],
  domains: ['/api/domains'],
  apps: ['/api/apps'],
  cloud: ['/api/cloud'],
  printer: ['/api/printer'],
  ai: ['/api/ai'],
  finance: ['/api/finance'],
  // M33: below /api/cloud, so both `cloud` and the provider module must be on.
  cloudhetzner: ['/api/cloud/hetzner'],
  clouddigitalocean: ['/api/cloud/digitalocean'],
  cloudvultr: ['/api/cloud/vultr'],
  cloudoracle: ['/api/cloud/oracle'],
  // M31: the door page API and the wall ring tile.
  door: ['/api/door', '/api/wall/door'],
  projects: ['/api/projects'],
  // M40: admin API, the guest page and API in the tailnet. The gateway route checks the
  // module itself after its bearer token (like every share-gateway route, 401 first); the
  // public way also needs `games` (the share gateway belongs to it).
  filerequest: ['/api/file-requests', '/s/u', '/s/api/file-request'],
  switchbot: ['/api/switchbot'],
};

/**
 * Paths that belong to one module only, although they sit below another module's prefix
 * (M40: the tailnet upload page and API below `/s` work without `games`).
 */
const EXCLUSIVE_PREFIXES: readonly (readonly [ModuleId, string])[] = [
  ['filerequest', '/s/u'],
  ['filerequest', '/s/api/file-request'],
];

/** Module routes below another prefix (decoded path or route pattern). */
const MODULE_PATTERNS: Partial<Record<ModuleId, readonly RegExp[]>> = {
  // M15: PUT /api/servers/:id/ingress
  games: [/^\/api\/servers\/[^/]+\/ingress\/?$/],
};

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** The module a path belongs to, or null (the router is case-sensitive, so is this). */
export function moduleOfPath(path: string): ModuleId | null {
  return modulesOfPath(path)[0] ?? null;
}

/** Every module a path belongs to (M33: /api/cloud/hetzner is `cloud` and `cloudhetzner`). */
export function modulesOfPath(path: string): ModuleId[] {
  const own = EXCLUSIVE_PREFIXES.find(([, p]) => under(path, p));
  if (own) return [own[0]];
  return MODULES.filter(
    (m) =>
      MODULE_PREFIXES[m].some((p) => under(path, p)) ||
      (MODULE_PATTERNS[m]?.some((re) => re.test(path)) ?? false),
  );
}

/**
 * onRequest hook after the auth guard: routes of a disabled module answer
 * 404 module_disabled (an anonymous request still gets the guard's 401 first).
 * Both the decoded URL and the matched route pattern are checked.
 */
export function installModuleGate(app: FastifyInstance, modules: ModuleService): void {
  app.addHook('onRequest', async (request, reply) => {
    const decoded = decodedPath(request.url);
    const route = request.routeOptions.url;
    for (const p of [decoded, typeof route === 'string' ? route : null]) {
      if (p === null) continue;
      if (modulesOfPath(p).some((m) => !modules.enabled(m))) {
        return sendError(reply, 404, 'module_disabled');
      }
    }
    return undefined;
  });
}

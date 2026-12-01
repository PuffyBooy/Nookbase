import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { MAX_MESSAGE_BYTES, type ModuleId } from '@hz/shared';
import { AgentHub, type HubOptions } from './agents/hub.js';
import { agentRoutes } from './agents/routes.js';
import { AgentTokens } from './agents/tokens.js';
import { alertRoutes } from './alerts/routes.js';
import { AlertService } from './alerts/service.js';
import { nextWeeklyReport, weeklyReportText } from './alerts/weekly-report.js';
import { setupAuth, type AuthService } from './auth/index.js';
import { isApiPath, requestPath } from './auth/guard.js';
import { checkRoutes } from './checks/routes.js';
import { CheckService } from './checks/service.js';
import type { FetchLike } from './checks/rdap.js';
import { systemClock, type Clock } from './clock.js';
import type { Config } from './config.js';
import { ContainerLogs } from './containers/logs.js';
import { containerRoutes } from './containers/routes.js';
import { dockerRoutes } from './docker/routes.js';
import { revisionRoutes, type StackUpdateAdvisor } from './docker/revision-routes.js';
import { recordFromAgent, RevisionStore } from './docker/revisions.js';
import { ContainerService } from './containers/service.js';
import { createSecretBox, deriveSubkey } from './crypto.js';
import { openDatabase, type DbHandle } from './db/index.js';
import { seedDemo } from './demo/seed.js';
import { githubExtRoutes } from './github/ext-routes.js';
import { GithubExt } from './github/ext.js';
import { githubRoutes } from './github/routes.js';
import { GithubService } from './github/service.js';
import { githubFullName } from './projects/service.js';
import type { FetchLike as GithubFetch } from './github/client.js';
import { gameRoutes } from './games/routes.js';
import { gameFeatureRoutes } from './games/feature-routes.js';
import { GameModsService } from './games/mods.js';
import { GameNotifier } from './games/notify.js';
import { GameScheduleService } from './games/schedules.js';
import { GameStatsService } from './games/stats.js';
import { WhitelistRequests } from './games/whitelist-requests.js';
import { WishService } from './share/wishes.js';
import { ModpackService, modpackRoutes } from './games/modpacks.js';
import { RecipeService, recipeRoutes } from './recipes/index.js';
import { wishRoutes } from './share/wish-routes.js';
import { nextWallClock } from './calendar.js';
import { seedDemoGames } from './demo/games.js';
import { seedDemoUpdates } from './demo/updates.js';
import { migrateRoutes } from './games/migrate-routes.js';
import { GameService } from './games/service.js';
import { gameSettingsRoutes } from './games/settings-routes.js';
import type { MigrationService } from './games/migrate.js';
import { plusRoutes } from './games/plus.js';
import { setupGamePlus, type GamePlus } from './games/plus-setup.js';
import { GameSettingsService } from './games/settings.js';
import { GameSuggestionService } from './games/suggestions.js';
import { loadTemplates } from './games/templates.js';
import type { HaClientOptions } from './homeassistant/client.js';
import { haRoutes } from './homeassistant/routes.js';
import { HaService } from './homeassistant/service.js';
import { errorHandler, sendError } from './http/errors.js';
import { Integrations } from './integrations/index.js';
import type { IntegrationHttpOptions } from './integrations/http.js';
import { integrationRoutes } from './integrations/routes.js';
import { LiveHub, type LiveOptions } from './live/hub.js';
import { liveRoutes } from './live/routes.js';
import { DAY, HOUR, MetricsStore } from './metrics/store.js';
import { Notifier } from './push/notifier.js';
import { notifyRoutes } from './notify/routes.js';
import { ChannelFanoutSink, NotifyService } from './notify/service.js';
import type { NotifyTransport } from './notify/transport.js';
import { wolRoutes } from './wol/routes.js';
import { removeWolConfig, WolService } from './wol/service.js';
import type { UdpSender } from './wol/packet.js';
import { pushRoutes } from './push/routes.js';
import { fetchTransport, type PushTransport } from './push/sender.js';
import { PushService } from './push/service.js';
import { readNotifySettings } from './push/settings.js';
import { loadVapidKeys } from './push/vapid.js';
import { healthRoutes } from './routes/health.js';
import {
  featuresIdle,
  registerFeatureRoutes,
  setupFeatures,
  stopFeatures,
  type FeatureDeps,
  type Features,
} from './features.js';
import { Scheduler } from './scheduler.js';
import { serverRoutes } from './servers/routes.js';
import { serverAdminRoutes } from './servers/admin-routes.js';
import { setupUpdates } from './updates/index.js';
import { briefingRoutes } from './briefing/routes.js';
import { BriefingService } from './briefing/service.js';
import { installScriptRoutes, onboardingRoutes } from './servers/onboarding-routes.js';
import { OnboardingService } from './servers/onboarding.js';
import { tailscaleApiBase, TailscaleJoin, type TailscaleFetch } from './servers/tailscale.js';
import { PortAuditService } from './servers/ports.js';
import { portRoutes } from './servers/ports-routes.js';
import { ServerService } from './servers/service.js';
import { shareGatewayRoutes, shareTailnetRoutes } from './share/friend-routes.js';
import { FriendPortalService } from './share/portal.js';
import { InviteService } from './share/invites.js';
import { inviteRoutes } from './share/invite-routes.js';
import { FriendService } from './share/friends.js';
import { FriendCreateService } from './share/friend-create.js';
import { AccountService } from './share/accounts.js';
import { FriendServerService } from './share/friend-servers.js';
import { accountRoutes } from './share/accounts-routes.js';
import { friendRoutes } from './share/friends-routes.js';
import { shareNodeFence } from './share/fence.js';
import { ShareSetupService, type ShareSetupDeps } from './share/setup.js';
import { shareSetupRoutes } from './share/setup-routes.js';
import { redactShareUrl } from './share/redact.js';
import { ClamdScanner } from './filerequest/clamav.js';
import { FileStore } from './filerequest/files.js';
import { fileRequestGatewayRoutes, fileRequestTailnetRoutes } from './filerequest/guest-routes.js';
import { fileRequestRoutes } from './filerequest/routes.js';
import { FileRequestService } from './filerequest/service.js';
import { shareRoutes } from './share/routes.js';
import { ShareService } from './share/service.js';
import { exportRoutes, removeStaleExports } from './settings/export.js';
import { consoleApiRoutes, consoleSocketRoutes } from './terminal/routes.js';
import { consoleContainer } from './docker/console.js';
import { ConsoleService, type ConsoleOptions } from './terminal/service.js';
import { wallRoutes } from './wall/routes.js';
import { WallService } from './wall/service.js';
import { setTimeZone } from './timezone.js';
import { throttleRoutes } from './throttle/routes.js';
import { ThrottleService } from './throttle/service.js';
import { moduleRoutes } from './modules/routes.js';
import { appearanceRoutes } from './appearance/routes.js';
import { AppearanceService } from './appearance/service.js';
import { mediaRoutes } from './media/routes.js';
import { MediaService, type MediaFetch } from './media/service.js';
import { installModuleGate, ModuleService } from './modules/service.js';
import { BackupTargetService } from './storage/backup-target.js';
import { backupTargetRoutes } from './storage/backup-target-routes.js';
import { storageRoutes } from './storage/routes.js';
import { mapRoutes } from './map/routes.js';
import {
  DEVICE_ID_INFO,
  fritzDevicesOf,
  haEntitiesOf,
  NewDeviceService,
} from './comfort/devices.js';
import { buildProblems } from './comfort/problems.js';
import { comfortRoutes } from './comfort/routes.js';
import { backupFailures } from './comfort/sources.js';
import { TidyService } from './comfort/tidy.js';
import { NasService } from './storage/nas.js';
import { nasRoutes } from './storage/nas-routes.js';
import { createSshClient, type SshClient } from './storage/nas-ssh.js';
import { seedDemoRelay } from './demo/relay.js';
import { relayRoutes } from './relay/routes.js';
import { relayDnsFrom } from './relay/domains-dns.js';
import { RelayService } from './relay/service.js';
import { StorageService } from './storage/service.js';
import { setupOps, type OpsServices } from './ops/index.js';
import { setupDiscordBot, type DiscordBotHandle } from './discord/index.js';
import type { FetchLike as DiscordFetch } from './discord/rest.js';
import { setupVoice, type VoiceHandle } from './voice/index.js';
import { setupDoor, type DoorHandle } from './door/index.js';
import { setupCloud } from './cloud/index.js';
import type { AzureFetch } from './cloud/azure.js';
import type { CloudService } from './cloud/service.js';
import { setupAdvisor } from './advisor/index.js';
import type { AdvisorService } from './advisor/service.js';
import type { AiService } from './ai/service.js';
import type { AiFetch, AiLookup, AiProviderClient, ProviderConfig } from './ai/providers.js';
import type { ReleaseFetch } from './ai/stack-advice.js';
import { defaultLocalFetch, type LocalFetch } from './ai/local/ollama.js';
import { localAiRoutes } from './ai/local/routes.js';
import { LocalAiService } from './ai/local/service.js';

const here = dirname(fileURLToPath(import.meta.url));

/** apps/web/dist, seen from apps/core/src or apps/core/dist. */
export const defaultWebDir = resolve(here, '../../web/dist');

/** templates/games of the repo, seen from apps/core/src or apps/core/dist. */
export const defaultGameTemplatesDir = resolve(here, '../../../templates/games');

/** apps/share/dist/ui (mini UI of the share page), seen from apps/core/src or apps/core/dist. */
export const defaultShareUiDir = resolve(here, '../../share/dist/ui');

export interface AppDeps {
  /** Database. Defaults to `${dataDir}/hz.sqlite`. The app closes it on shutdown. */
  db?: DbHandle;
  /** Clock for sessions, step-up, TOTP and rate limits (tests move time). */
  now?: Clock;
  /** Capture logs (tests). Enables logging also with NODE_ENV=test. */
  logStream?: NodeJS.WritableStream;
  /** Start the scheduler on ready (default true). Tests call `hzCore.scheduler.tick()`. */
  startScheduler?: boolean;
  agentOptions?: HubOptions;
  liveOptions?: LiveOptions;
  /** Web Push transport (tests: a local mock push service). */
  pushTransport?: PushTransport;
  /** RDAP transport (tests: no network). */
  rdapFetch?: FetchLike;
  /** GitHub API transport and base URL (tests: a fake GitHub). */
  githubFetch?: GithubFetch;
  githubBaseUrl?: string;
  /** Home Assistant client timers (tests: short backoff and heartbeat). */
  haOptions?: HaClientOptions;
  consoleOptions?: ConsoleOptions;
  /** Outgoing client of the integrations (tests: short timeout, fake DNS). */
  integrationHttpOptions?: IntegrationHttpOptions;
  /** Outgoing transport of the alert channels (tests: capture Discord/Telegram/ntfy). */
  notifyTransport?: NotifyTransport;
  /** UDP sender for Wake-on-LAN from the core (tests: capture the magic packet). */
  wolUdp?: UdpSender;
  /** M12: HTTP for Discord webhooks and the Modrinth API (tests: a fake). */
  gameFetch?: FetchLike;
  /** Discord REST for the bot (tests: a fake; the gateway URL comes from it). */
  discordFetch?: DiscordFetch;
  /** M20/M21 modules: fake HTTP, short timers, template dirs (tests). */
  features?: FeatureDeps;
  /** M22: transport to Azure (tests: a fake Azure). */
  cloudFetch?: AzureFetch;
  /** M24: transport to the AI providers and DNS for *.ts.net (tests: fakes, no network). */
  aiFetch?: AiFetch;
  aiLookup?: AiLookup;
  /** M24: a fake model (tests). */
  aiProvider?: (cfg: ProviderConfig) => AiProviderClient;
  /** M24: public GitHub release notes for "Lohnt sich das Update?" (tests: a fake). */
  aiReleaseFetch?: ReleaseFetch;
  /** M36: transport to the local Ollama (tests: a fake Ollama, no network). */
  aiLocalFetch?: LocalFetch;
  /** M36: wait between install polls (tests: no real waiting). */
  aiLocalSleep?: (ms: number) => Promise<void>;
  /** M11b: transport to the Tailscale API (tests: a fake). */
  tailscaleFetch?: TailscaleFetch;
  /** M26: core IP lookup, gateway probe and poll timing of the share setup (tests). */
  shareSetupOptions?: Pick<ShareSetupDeps, 'resolveCoreIp' | 'probe' | 'sleep' | 'statusTries'>;
  /** M24: transport to the image registries (tests: a fake registry). */
  registryFetch?: FetchLike;
  /** Store pictures from Steam and dashboard-icons (tests: a fake). */
  mediaFetch?: MediaFetch;
  /** M41: SSH to the NAS (tests: a fake). */
  nasSsh?: SshClient;
  /** M27: pauses of long game jobs (modpack start check, autoscale waits); tests: none. */
  gameSleep?: (ms: number) => Promise<void>;
}

/** Core services, decorated on the app as `hzCore` (routes, tests). */
export interface CoreServices {
  scheduler: Scheduler;
  tokens: AgentTokens;
  hub: AgentHub;
  metrics: MetricsStore;
  alerts: AlertService;
  servers: ServerService;
  containers: ContainerService;
  logs: ContainerLogs;
  live: LiveHub;
  checks: CheckService;
  push: PushService;
  notifier: Notifier;
  github: GithubService;
  githubExt: GithubExt;
  games: GameService;
  gameSchedules: GameScheduleService;
  gameNotifier: GameNotifier;
  gameStats: GameStatsService;
  gameMods: GameModsService;
  whitelistRequests: WhitelistRequests;
  shares: ShareService;
  friends: FriendService;
  /** M26b: friends create own game servers. */
  friendCreate: FriendCreateService;
  /** M44: accounts, sessions and roles. */
  accounts: AccountService;
  /** M45: own servers of friends. */
  friendServers: FriendServerService;
  shareSetup: ShareSetupService;
  ha: HaService;
  consoles: ConsoleService;
  wall: WallService;
  modules: ModuleService;
  throttle: ThrottleService;
  onboarding: OnboardingService;
  ports: PortAuditService;
  relay: RelayService;
  /** Log search, vulnerability scan, fail2ban (ops/index.ts). */
  ops: OpsServices;
  /** Discord bot for friends (discord/index.ts). */
  discordBot: DiscordBotHandle;
  /** Echo Show / Alexa through Home Assistant helpers (voice/index.ts). */
  voice: VoiceHandle;
  /** M31 Tür und Gegensprechanlage over Home Assistant (door/index.ts). */
  door: DoorHandle;
  /** M22 cloud servers (cloud/index.ts). */
  cloud: CloudService;
  /** M24 Vorschläge (stage 1) and the AI module. */
  advisor: AdvisorService;
  ai: AiService;
  /** M36 Lokale KI (Ollama on an own server). */
  localAi: LocalAiService;
  integrations: Integrations;
  notify: NotifyService;
  wol: WolService;
  /** M20/M21: tasks, selfheal, speedtest, domains, apps (features.ts). */
  features: Features;
  /** M13b NAS als Backup-Ziel. */
  backupTarget: BackupTargetService;
  /** M24 stack revisions; the AI module registers "Lohnt sich das Update?" here. */
  stacks: { store: RevisionStore; setAdvisor(fn: StackUpdateAdvisor | null): void };
  /** M41 NAS-Integration. */
  nas: NasService;
  /** M40 Datei-Sammel-Links (filerequest/service.ts). */
  fileRequests: FileRequestService;
  /** M27 Gameserver Plus: modpack import, worlds, auto scaling. */
  gamePlus: GamePlus;
  db: DbHandle;
}

export interface RouteInfo {
  method: string;
  url: string;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Every route registered, collected via onRoute (used by the 401 test). */
    hzRoutes: RouteInfo[];
    hzAuth: AuthService;
    hzCore: CoreServices;
  }
}

/** Keys that must never reach the log, wherever they appear. */
const REDACT = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-share-pin"]',
  'req.headers["x-share-token"]',
  'res.headers["set-cookie"]',
  'headers.cookie',
  'headers.authorization',
  'headers["x-share-pin"]',
  'headers["x-share-token"]',
  'headers["set-cookie"]',
  ...[
    'password',
    'currentPassword',
    'newPassword',
    'code',
    'token',
    'secret',
    'setupToken',
    'agentToken',
    'privateKey',
    'subscription',
    'keys',
    'pin',
    'access_token',
    // M30 printer access code.
    'accessCode',
  ].flatMap((k) => [k, `*.${k}`, `body.${k}`, `req.body.${k}`]),
];

function isLoopbackAddress(addr: string): boolean {
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.');
}

interface LoggedRequest {
  method: string;
  url: string;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number | undefined };
}

/**
 * Like Fastify's request serializer, but share page paths (`/s/<token>`) and
 * anything that looks like a token in the URL are redacted.
 */
const serializers = {
  req: (req: LoggedRequest) => {
    const out: {
      method: string;
      url: string;
      host?: string;
      remoteAddress?: string;
      remotePort?: number;
    } = {
      method: req.method,
      url: redactShareUrl(req.url),
    };
    if (req.host !== undefined) out.host = req.host;
    if (req.ip !== undefined) out.remoteAddress = req.ip;
    if (req.socket?.remotePort !== undefined) out.remotePort = req.socket.remotePort;
    return out;
  },
};

function loggerOptions(config: Config, deps: AppDeps): NonNullable<FastifyServerOptions['logger']> {
  const level = config.env === 'development' ? 'debug' : 'info';
  if (deps.logStream) {
    return { level: 'debug', stream: deps.logStream, redact: REDACT, serializers };
  }
  if (config.env === 'test') return false;
  return { level, redact: REDACT, serializers };
}

/**
 * VAPID "sub" claim: HZ_VAPID_SUBJECT, else the https base URL (the tailnet
 * address), else a mailto placeholder. Push services use it only as contact.
 */
function vapidSubject(config: Config): string {
  if (config.vapidSubject) return config.vapidSubject;
  if (config.baseUrl?.startsWith('https://')) return config.baseUrl;
  return 'mailto:admin@homelab-zentrale.invalid';
}

/**
 * Hashed build output (Vite: `/assets/<name>-<hash>.<ext>`) never changes: cache it
 * for a year. Everything else (index.html, sw.js, manifest, icons, fonts) is
 * revalidated on every load, so a new deploy is picked up at once.
 */
export function staticCacheControl(filePath: string): string {
  const p = filePath.replaceAll('\\', '/');
  return /\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+(?:\.(?:br|gz))?$/.test(p)
    ? 'public, max-age=31536000, immutable'
    : 'no-cache';
}

export async function buildApp(config: Config, deps: AppDeps = {}): Promise<FastifyInstance> {
  // Before anything computes wall-clock times (scheduler, formatters).
  setTimeZone(config.timeZone);
  const db = deps.db ?? openDatabase(join(config.dataDir, 'hz.sqlite'));
  const now = deps.now ?? systemClock;

  const app = Fastify({
    logger: loggerOptions(config, deps),
    // `tailscale serve` connects from loopback and appends X-Forwarded-For. Only
    // then do we take the client IP from that header (the last hop). Direct
    // connections from anywhere else use the socket address, so the header
    // cannot be spoofed to dodge the rate limit.
    trustProxy: (address: string, hop: number) => hop === 0 && isLoopbackAddress(address),
    bodyLimit: 1024 * 1024,
  });
  app.addHook('onClose', async () => db.close());

  const routes: RouteInfo[] = [];
  app.decorate('hzRoutes', routes);
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) routes.push({ method, url: r.url });
  });

  app.setErrorHandler(errorHandler);

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        fontSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        manifestSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  });
  await app.register(fastifyCookie);

  // M26 (before the auth guard): the share gateway node (own Tailscale node with Funnel) may only reach the
  // gateway API; every other route answers 404 to it (filled in once setup exists).
  let shareNodeIps: () => readonly string[] = () => [];
  shareNodeFence(app, () => shareNodeIps());
  const box = createSecretBox(config.secretKey);
  // Auth first: it installs the global /api guard that every later route inherits.
  const auth = await setupAuth(app, {
    db: db.db,
    box,
    now,
    config,
  });
  app.decorate('hzAuth', auth);
  // Optional modules: routes of a switched-off module answer 404 module_disabled
  // (after the auth guard, so anonymous requests still get 401).
  const modules = new ModuleService(db.db, now);
  // The install wizard's choice counts only until the admin account exists.
  if (config.initialModules !== undefined && !auth.hasUser()) {
    modules.set(config.initialModules);
  }
  installModuleGate(app, modules);
  auth.bootstrap = () => ({ modules: modules.get(), timeZone: config.timeZone });
  // M42: look and language of the installation.
  const appearance = new AppearanceService(db.db, now, {
    language: config.defaultLanguage,
    wizard: config.setupWizard,
  });
  appearance.migrateLegacyInstall(auth.hasUser());
  auth.appearance = {
    publicPart: () => appearance.publicPart(),
    full: () => appearance.get(),
    pinDefaults: () => appearance.pinDefaults(),
  };

  await app.register(healthRoutes, { prefix: '/api' });

  // ---- M2: agents, servers, metrics, alerts, live ---------------------------
  const scheduler = new Scheduler(now, {
    onError: (job, err) =>
      app.log.error(
        { job, err: err instanceof Error ? { name: err.name, stack: err.stack } : 'error' },
        'scheduled job failed',
      ),
  });
  const metrics = new MetricsStore(db.sqlite, now);
  const alerts = new AlertService(db.db, now);
  const tokens = new AgentTokens(db.db, now);
  const servers = new ServerService({
    db: db.db,
    now,
    metrics,
    alerts,
    log: app.log.child({ mod: 'servers' }),
  });
  const hub = new AgentHub({
    tokens,
    sink: servers,
    now,
    log: app.log.child({ mod: 'agents' }),
    ...(deps.agentOptions ? { options: deps.agentOptions } : {}),
  });
  servers.setConnections(hub);
  const containers = new ContainerService({
    db: db.db,
    now,
    alerts,
    log: app.log.child({ mod: 'containers' }),
  });
  servers.setContainers(containers);
  const logs = new ContainerLogs({
    hub,
    containers,
    now,
    log: app.log.child({ mod: 'logs' }),
  });
  const live = new LiveHub({
    db: db.db,
    now,
    servers,
    alerts,
    log: app.log.child({ mod: 'live' }),
    ...(deps.liveOptions ? { options: deps.liveOptions } : {}),
  });
  live.addProvider({
    matches: (topic) => topic === 'containers',
    snapshot: () => containers.list(),
    item: (_topic, id) => containers.summary(id),
  });
  live.addProvider({
    matches: (topic) => logs.matches(topic),
    has: (topic) => logs.has(topic),
    snapshot: (topic) => logs.snapshot(topic),
    open: (topic) => logs.open(topic),
    close: (topic) => logs.close(topic),
  });
  logs.setPublisher(live);
  containers.onChange((id, deleted) => live.mark('containers', id, deleted ? 'remove' : 'upsert'));

  // ---- M4: checks, push, notifications ----------------------------------------
  const checks = new CheckService({
    db: db.db,
    now,
    scheduler,
    alerts,
    hub,
    log: app.log.child({ mod: 'checks' }),
    ...(deps.rdapFetch ? { rdapFetch: deps.rdapFetch } : {}),
  });
  live.addProvider({
    matches: (topic) => topic === 'checks',
    snapshot: () => checks.list(),
    item: (_topic, id) => checks.summary(id),
  });
  checks.onChange((id, deleted) => live.mark('checks', id, deleted ? 'remove' : 'upsert'));
  const vapid = loadVapidKeys(db.db, box, now(), config.vapid);
  app.log.info({ source: vapid.source }, 'web push keys ready');
  const push = new PushService({
    db: db.db,
    box,
    now,
    log: app.log.child({ mod: 'push' }),
    transport: deps.pushTransport ?? fetchTransport,
    vapid: vapid.keys,
    subject: vapidSubject(config),
  });
  // M14: Discord, Telegram and ntfy get the same pushes (same quiet hours and bundles).
  const notify = new NotifyService({
    db: db.db,
    box,
    now,
    log: app.log.child({ mod: 'channels' }),
    ...(deps.notifyTransport ? { transport: deps.notifyTransport } : {}),
  });
  const notifier = new Notifier({
    alerts,
    db: db.db,
    push: new ChannelFanoutSink(push, notify),
    now,
    settings: () => readNotifySettings(db.db),
    log: app.log.child({ mod: 'notify' }),
  });

  // ---- M5: GitHub and deploy --------------------------------------------------
  const github = new GithubService({
    db: db.db,
    box,
    now,
    scheduler,
    alerts,
    hub,
    log: app.log.child({ mod: 'github' }),
    ...(deps.githubFetch ? { fetch: deps.githubFetch } : {}),
    ...(deps.githubBaseUrl ? { baseUrl: deps.githubBaseUrl } : {}),
  });
  live.addProvider({
    matches: (topic) => topic === 'github',
    snapshot: () => github.list(),
    item: (_topic, id) => github.summary(id),
  });
  live.addProvider({
    matches: (topic) => github.deployer.matches(topic),
    has: (topic) => github.deployer.has(topic),
    snapshot: (topic) => github.deployer.snapshot(topic),
  });
  github.deployer.setPublisher(live);
  // M25: permission report, PRs, Actions, releases.
  const githubExt = new GithubExt({
    db: db.db,
    now,
    github,
    alerts,
    scheduler,
    log: app.log.child({ mod: 'github' }),
    box,
    hub,
  });
  github.onChange((id, deleted) => live.mark('github', id, deleted ? 'remove' : 'upsert'));
  // Targets of a deleted server are gone (cascade); the repo summaries change.
  servers.onChange((_id, deleted) => {
    if (deleted) github.emitAll();
  });

  // ---- M6: game servers ------------------------------------------------------
  const gameTemplatesDir = resolve(config.gameTemplatesDir ?? defaultGameTemplatesDir);
  const games = new GameService({
    db: db.db,
    box,
    now,
    hub,
    alerts,
    setIntent: (id, intent, ttlMs) => containers.setIntent(id, intent, ttlMs),
    scheduler,
    log: app.log.child({ mod: 'games' }),
    templates: loadTemplates(gameTemplatesDir, app.log.child({ mod: 'games' })),
  });
  live.addProvider({
    matches: (topic) => topic === 'games',
    snapshot: () => games.list(),
    item: (_topic, id) => games.summary(id),
  });
  live.addProvider({
    matches: (topic) => games.matches(topic),
    has: (topic) => games.has(topic),
    snapshot: (topic) => games.snapshot(topic),
  });
  games.setPublisher(live);
  games.onChange((id, deleted) => live.mark('games', id, deleted ? 'remove' : 'upsert'));
  containers.onChange(() => games.queueRefresh());
  servers.onChange((id, deleted) => {
    if (deleted) games.forgetServer(id);
    else games.queueRefresh();
  });
  // ---- M12: sleep mode, schedules, Discord, statistics, mods, whitelist requests --
  servers.onGameWake((serverId, e) => games.onWake(serverId, e.gameId));
  servers.onAgentConnected((serverId) => games.rearmServer(serverId));
  const gameLog = app.log.child({ mod: 'games' });
  const gameSchedules = new GameScheduleService({ db: db.db, now, games, scheduler, log: gameLog });
  const gameNotifier = new GameNotifier({
    db: db.db,
    box,
    now,
    games,
    log: gameLog,
    ...(deps.gameFetch ? { fetch: deps.gameFetch } : {}),
  });
  const gameStats = new GameStatsService({ db: db.db, now, games });
  const gameMods = new GameModsService({
    db: db.db,
    now,
    games,
    log: gameLog,
    ...(deps.gameFetch ? { fetch: deps.gameFetch } : {}),
  });
  const whitelistRequests = new WhitelistRequests({ db: db.db, now, games, alerts });
  // M24: settings form and stage-1 suggestions.
  const gameSettings = new GameSettingsService({ db: db.db, now, games, log: gameLog });
  const gameSuggestions = new GameSuggestionService({
    db: db.db,
    now,
    games,
    mods: gameMods,
    cloudEnabled: () => modules.enabled('cloud'),
  });
  scheduler.at(
    'games.statsPrune',
    (from) => nextWallClock(from, { hour: 5, minute: 10 }),
    () => void gameStats.prune(),
  );

  // ---- M10: priorities and automatic throttling ------------------------------------
  const throttle = new ThrottleService({
    db: db.db,
    now,
    hub,
    alerts,
    containers,
    games,
    log: app.log.child({ mod: 'throttle' }),
  });
  containers.setControl((row) => throttle.control(row));
  // M25 previews: the M10 RAM reserve holds there too.
  githubExt.previews.setRamControl({
    ramCheck: (serverId, needed, own) => throttle.ramCheck(serverId, needed, own),
    holdRam: (serverId, bytes) => throttle.holdRam(serverId, bytes),
  });
  games.setControl({
    throttleOf: (gameId) => throttle.throttleOf(gameId),
    ramCheck: (serverId, needed, own) => throttle.ramCheck(serverId, needed, own),
    holdRam: (serverId, bytes) => throttle.holdRam(serverId, bytes),
    reserveOf: (serverId, own) => throttle.reserveOf(serverId, own),
  });
  containers.onChange((id, deleted) => throttle.onContainerChange(id, deleted));
  games.onChange((id, deleted) => {
    if (deleted) throttle.forgetGame(id);
  });
  servers.onChange((id, deleted) => {
    if (deleted) throttle.forgetServer(id);
  });

  // ---- M24: Wunschliste (share right wish) -------------------------------------
  const wishes = new WishService({
    db: db.db,
    now,
    games,
    mods: gameMods,
    settingsOf: (row) => gameSettings.settingsOf(row),
    notify: (gameId) => gameNotifier.notifyWish(gameId),
  });
  games.onChange((id, deleted) => {
    if (deleted) wishes.forget(id);
  });

  // ---- M7: share links ----------------------------------------------------------
  const shares = new ShareService({
    db: db.db,
    now,
    games,
    logs,
    log: app.log.child({ mod: 'share' }),
    whitelist: whitelistRequests,
    hub,
    wishes,
    mods: gameMods,
  });

  // ---- M40: Datei-Sammel-Links (public upload through the share gateway) ---------
  const fileRequests = new FileRequestService({
    db: db.db,
    now,
    // Quarantine below HZ_DATA_DIR, never inside the (shared) target tree.
    files: new FileStore(
      config.fileRequestDir ?? join(config.dataDir, 'file-requests'),
      join(config.dataDir, 'file-request-quarantine'),
    ),
    scanner: config.clamav ? new ClamdScanner(config.clamav) : null,
    alerts,
    log: app.log.child({ mod: 'filerequest' }),
  });
  const startFileRequests = (): void => {
    fileRequests.start().catch((err: unknown) => {
      app.log.error({ err: { name: (err as Error).name } }, 'file request start failed');
    });
  };

  // ---- M8: Home Assistant -------------------------------------------------------
  const ha = new HaService({
    db: db.db,
    box,
    now,
    alerts,
    log: app.log.child({ mod: 'ha' }),
    ...(deps.haOptions ? { options: deps.haOptions } : {}),
  });
  // Topic `ha`: the snapshot is one HaState, every update the full new state.
  live.addProvider({
    matches: (topic) => topic === 'ha',
    snapshot: () => ha.state(),
    item: () => ha.state(),
  });
  ha.onChange(() => live.mark('ha', 'ha', 'upsert'));

  // ---- M9: web console, wall mode -----------------------------------------------
  const consoles = new ConsoleService({
    db: db.db,
    now,
    hub,
    sessions: auth.sessions,
    terminalAllowed: (id) => servers.terminalAllowed(id),
    container: (id) => consoleContainer(containers.row(id)),
    log: app.log.child({ mod: 'console' }),
    ...(deps.consoleOptions ? { options: deps.consoleOptions } : {}),
  });
  const closedConsoles = consoles.recover();
  if (closedConsoles > 0) app.log.warn({ n: closedConsoles }, 'closed console sessions left open');
  // M35: briefing on the overview; `updates` is wired below (called only after ready).
  const briefing = new BriefingService({
    db: db.db,
    now,
    modules,
    servers: () => servers.list(),
    updates: () => updates.response(),
  });
  const wall = new WallService({
    db: db.db,
    now,
    sources: {
      modules: () => modules.get(),
      servers: () => servers.list(),
      games: () => games.list(),
      ha: () => ha.state(),
      briefing: () => briefing.wall(),
      language: () => appearance.get().language,
    },
    // Only the error class: a message could carry data.
    onError: (err) =>
      app.log.warn({ err: err instanceof Error ? err.name : 'unknown' }, 'wall briefing failed'),
  });
  auth.wallDevices = (token) => wall.resolve(token);

  // ---- M11: onboarding, port audit ----------------------------------------------
  const onboarding = new OnboardingService({ db: db.db, now, tokens, config });
  const tailscale = new TailscaleJoin({
    db: db.db,
    box,
    now,
    base: tailscaleApiBase(config),
    ...(deps.tailscaleFetch ? { fetch: deps.tailscaleFetch } : {}),
  });
  // ---- M26: friends, share gateway setup (Weg A) ---------------------------------
  const friends = new FriendService({
    db: db.db,
    now,
    games,
    shares,
    whitelist: whitelistRequests,
  });
  const friendCreate = new FriendCreateService({
    db: db.db,
    now,
    games,
    friends,
    shares,
    throttle,
    alerts,
    log: app.log.child({ mod: 'friend-create' }),
  });
  games.onChange((id, deleted) => {
    if (deleted) friendCreate.forgetGame(id);
  });
  // M44: accounts (login, sessions, roles). The invitations are wired later (print).
  let invitesRef: InviteService | null = null;
  let friendServersRef: FriendServerService | null = null;
  const accounts = new AccountService({
    db: db.db,
    now,
    friends,
    shares,
    checkRoleCreate: (rc) => {
      friendCreate.checkRoleCreate(rc);
    },
    createCleared: (id) => {
      friendCreate.cleared(id);
    },
    printCleared: (id) => {
      invitesRef?.printCleared(id);
    },
    serversCleared: (id) => {
      friendServersRef?.friendDisabled(id);
    },
  });
  friendCreate.setRoleCreate((f) => accounts.roleCreate(f));
  // M45: own servers of friends (tailnet tag, owner in settings, kept apart from the admin's).
  const friendServers = new FriendServerService({
    db: db.db,
    now,
    friends,
    allowed: (f) => accounts.ownServers(f),
    onboarding,
    tailscale,
    servers,
    removeServer: (id) => {
      tokens.revoke(id);
      hub.disconnect(id, 'deleted');
      hub.forget(id);
      alerts.resolveAllForServer(id);
      servers.delete(id);
    },
    takenOver: (id) => {
      tokens.revoke(id);
      hub.disconnect(id, 'deleted');
    },
    coreHost: () =>
      config.baseUrl?.startsWith('https://') ? new URL(config.baseUrl).hostname : null,
    ...(deps.shareSetupOptions?.resolveCoreIp
      ? { resolveCoreIp: deps.shareSetupOptions.resolveCoreIp }
      : {}),
  });
  friendServersRef = friendServers;
  // Bind a finished command to its server at once (isolation must not wait for a read).
  servers.onAgentConnected((id) => {
    friendServers.connected(id);
  });
  friends.onEnded((id) => {
    friendServers.friendRemoved(id);
  });
  // Expired friends lose their own servers like a revoke; queued stops are retried.
  scheduler.every('friends.createSweep', 60_000, () => {
    friendCreate.sweep();
  });
  const shareSetup = new ShareSetupService({
    db: db.db,
    now,
    log: app.log.child({ mod: 'share-setup' }),
    tailscale,
    hub,
    servers: () => servers.list().map((s) => ({ id: s.id, name: s.name })),
    shares,
    alerts,
    ...(deps.shareSetupOptions ?? {}),
  });
  shareNodeIps = () => shareSetup.gatewayNodeIps();

  const ports = new PortAuditService({
    db: db.db,
    now,
    alerts,
    log: app.log.child({ mod: 'ports' }),
  });
  games.setPortAudit(ports);
  servers.onInventoryStored((id, inv) => {
    try {
      ports.onInventory(id, inv.listeningPorts);
    } catch (err) {
      app.log.error(
        {
          serverId: id,
          err: err instanceof Error ? { name: err.name, stack: err.stack } : 'error',
        },
        'port audit failed',
      );
    }
  });
  // ---- M15: game relay (ingresses, fixed addresses, DNS) ------------------------
  // DNS names go through the domains module (wired below, after setupFeatures).
  const relay = new RelayService({
    db: db.db,
    now,
    hub,
    servers,
    games,
    log: app.log.child({ mod: 'relay' }),
  });
  games.setRelay(relay);
  // Ports, a move, a deleted game: the routes of the ingresses follow (sent only on change).
  games.onChange(() => relay.queueAll());
  servers.onAgentConnected((id) => relay.onAgentConnected(id));
  servers.onInventoryStored((id) => relay.onInventory(id));
  servers.onChange((id, deleted) => {
    if (deleted) relay.onServerDeleted(id);
  });
  // ---- M13: NAS und Speicher -------------------------------------------------
  const storage = new StorageService({
    db: db.db,
    now,
    alerts,
    log: app.log.child({ mod: 'storage' }),
  });
  storage.setEnabled(modules.enabled('storage'));
  // ---- M13b: NAS als Backup-Ziel (module storage) ------------------------------
  const backupTarget = new BackupTargetService({
    db: db.db,
    sqlite: db.sqlite,
    hub,
    alerts,
    now,
    dataDir: config.dataDir,
    log: app.log.child({ mod: 'backup-target' }),
  });
  backupTarget.setEnabled(modules.enabled('storage'));
  // ---- M41: NAS-Integration (module storage) -----------------------------------
  const nas = new NasService({
    db: db.db,
    hub,
    alerts,
    box,
    now,
    ssh: deps.nasSsh ?? createSshClient(),
    log: app.log.child({ mod: 'nas' }),
  });
  nas.setEnabled(modules.enabled('storage'));
  backupTarget.setNasLookup((name) => nas.serverOf(name));
  servers.onInventoryStored((id, inv) => {
    try {
      storage.onInventory(id, inv.storage);
    } catch (err) {
      app.log.error(
        {
          serverId: id,
          err: err instanceof Error ? { name: err.name, stack: err.stack } : 'error',
        },
        'storage update failed',
      );
    }
  });
  // ---- Operations: log search, vulnerability scan, fail2ban ----------------------
  const ops = await setupOps(app, {
    db: db.db,
    now,
    hub,
    alerts,
    scheduler,
    modules,
    servers,
    containers,
    log: app.log.child({ mod: 'ops' }),
  });
  // ---- Discord bot and voice control (Echo Show / Alexa via Home Assistant) --------
  const discordBot = await setupDiscordBot(app, {
    db: db.db,
    box,
    now,
    log: app.log.child({ mod: 'discord' }),
    shares,
    games,
    ...(deps.discordFetch ? { fetch: deps.discordFetch } : {}),
  });
  const voice = await setupVoice(app, {
    db: db.db,
    now,
    log: app.log.child({ mod: 'voice' }),
    ha,
    games,
  });
  // ---- M31: door and intercom (module door, over Home Assistant) ------------------
  const door = await setupDoor(app, {
    db: db.db,
    now,
    log: app.log.child({ mod: 'door' }),
    dataDir: config.dataDir,
    ha,
    push,
    channels: notify,
    notifySettings: () => readNotifySettings(db.db),
    wallDevice: (id) => wall.get(id),
    consumeTotp: (code) => auth.consumeAdminTotp(code),
    onWallRelink: (fn) => wall.onRelink(fn),
    modules,
    scheduler,
  });

  // ---- M22: cloud servers (Azure) -------------------------------------------------
  const cloud = await setupCloud(app, {
    db: db.db,
    box,
    now,
    log: app.log.child({ mod: 'cloud' }),
    config,
    alerts,
    hub,
    tokens,
    onboarding,
    servers,
    games,
    modules,
    scheduler,
    ...(deps.cloudFetch ? { fetch: deps.cloudFetch } : {}),
  });

  // ---- M24: Vorschläge (rules) and the optional AI module --------------------------
  const stackRevisions = new RevisionStore(db.db, now);
  const { advisor, ai, gameCache } = await setupAdvisor(app, {
    db: db.db,
    sqlite: db.sqlite,
    box,
    now,
    log: app.log.child({ mod: 'advisor' }),
    servers,
    containers,
    games,
    gameSuggestions,
    gameSetting: (gameId, key) => {
      const row = games.row(gameId);
      const def = row ? gameSettings.settingsOf(row).find((x) => x.key === key) : undefined;
      return def ? { label: def.label, stepUp: def.stepUp === true } : null;
    },
    modules,
    ops,
    scheduler,
    stackRevisions,
    ...(deps.aiFetch ? { aiFetch: deps.aiFetch } : {}),
    ...(deps.aiLookup ? { aiLookup: deps.aiLookup } : {}),
    ...(deps.aiProvider ? { aiProvider: deps.aiProvider } : {}),
    ...(deps.aiReleaseFetch ? { aiReleaseFetch: deps.aiReleaseFetch } : {}),
    alerts,
    metrics,
    explainLogs: (row, lines) => logs.tail(row.id, lines),
    wishes: () => wishes.open(),
  });
  advisor.addFindingSource(() => (modules.enabled('games') ? wishes.findings() : []));

  // ---- M14: integrations (Proxmox, DNS filter, FRITZ!Box, Uptime Kuma) ------------
  const integrations = new Integrations({
    db: db.db,
    box,
    now,
    alerts,
    checks,
    log: app.log.child({ mod: 'integrations' }),
    ...(deps.integrationHttpOptions ? { httpOptions: deps.integrationHttpOptions } : {}),
  });

  // ---- M14: Wake-on-LAN ------------------------------------------------------------
  const wol = new WolService({
    db: db.db,
    now,
    servers,
    hub,
    log: app.log.child({ mod: 'wol' }),
    ...(deps.wolUdp ? { udp: deps.wolUdp } : {}),
  });
  servers.onChange((id, deleted) => {
    if (deleted) removeWolConfig(db.db, id, now());
  });
  // ---- M20/M21: tasks, selfheal, speedtest, domains, apps (features.ts) -------------
  const features = setupFeatures(
    {
      config,
      db: db.db,
      box,
      now,
      log: app.log,
      scheduler,
      hub,
      alerts,
      servers,
      containers,
      checks,
      games,
      throttle,
      ports,
      modules,
      integrations,
      ha,
      push,
    },
    deps.features,
  );
  // SwitchBot: a guest door link may also unlock the lock the admin picked (step-up).
  door.service.setGuestLock(() => features.switchbot.service.guestLock());
  // SwitchBot Bot as door opener (old intercoms without an API). The SwitchBot page
  // cannot press that Bot; only the door can (step-up, wall rules, guest link).
  features.switchbot.service.setDoorBot(() => door.service.settings().openerBot);
  door.service.setOpenerBot({
    get: (id) => features.switchbot.service.doorBot(id),
    known: (id) => features.switchbot.service.isCloudBot(id),
  });
  // M15 relay DNS through the domains module: immediately when it is switched on
  // (its own listener in setupDomains ran first), else every minute (relay/service.ts).
  relay.setDns(relayDnsFrom(features.domains.service));

  // ---- M36: Lokale KI (Ollama through the App-Store install path) -----------------
  const localAi = new LocalAiService({
    db: db.db,
    now,
    log: app.log.child({ mod: 'ai.local' }),
    servers,
    throttle,
    apps: features.apps.service,
    fetch: deps.aiLocalFetch ?? defaultLocalFetch,
    cloudReady: () => ai.cloudReady(),
    cloudHost: () => ai.cloudHost(),
    enabled: () => modules.enabled('ai'),
    ...(deps.aiLocalSleep ? { sleep: deps.aiLocalSleep } : {}),
  });
  ai.setLocal(localAi);
  await app.register(localAiRoutes, { prefix: '/api', now, local: localAi });
  // M28: a project deploy waits for green CI while the GitHub module is on (M5 CI state).
  if (!deps.features?.projects?.ci) {
    features.projects.service.setCi(async (repoUrl, sha) => {
      const fullName = githubFullName(repoUrl);
      if (!fullName || !github.isEnabled() || !github.hasToken()) return null;
      return github.client.ciForSha(fullName, sha);
    });
  }
  modules.onChange((id, on) => {
    if (id === 'domains' && on) relay.queueDns();
  });

  // "Lohnt sich das Update?": the AI module (404 while it is off or has no key).
  let stackAdvisor: StackUpdateAdvisor | null = (input) =>
    ai.stackAdvice({ image: input.image, tag: input.tag });
  servers.onChange((id, deleted) => {
    if (deleted) stackRevisions.forgetServer(id);
  });
  const stacks = {
    store: stackRevisions,
    setAdvisor: (fn: StackUpdateAdvisor | null) => {
      stackAdvisor = fn;
    },
  };

  // ---- M27: Gameserver Plus -----------------------------------------------------
  let migrationService: MigrationService | null = null;
  const gamePlus = setupGamePlus({
    db: db.db,
    now,
    box,
    log: app.log.child({ mod: 'games' }),
    hub,
    games,
    servers,
    cloud,
    modules,
    ai,
    shares,
    scheduler,
    gameNotifier,
    gameSchedules,
    gameSettings,
    migration: () => migrationService,
    ...(deps.gameFetch ? { fetch: deps.gameFetch } : {}),
    ...(deps.gameSleep ? { sleep: deps.gameSleep } : {}),
  });

  app.decorate('hzCore', {
    fileRequests,
    gamePlus,
    backupTarget,
    stacks,
    nas,
    scheduler,
    tokens,
    hub,
    metrics,
    alerts,
    servers,
    containers,
    logs,
    live,
    checks,
    push,
    notifier,
    github,
    githubExt,
    games,
    gameSchedules,
    gameNotifier,
    gameStats,
    gameMods,
    whitelistRequests,
    shares,
    friends,
    friendCreate,
    accounts,
    friendServers,
    shareSetup,
    ha,
    consoles,
    wall,
    modules,
    throttle,
    onboarding,
    ports,
    relay,
    ops,
    discordBot,
    voice,
    door,
    cloud,
    advisor,
    ai,
    localAi,
    integrations,
    notify,
    wol,
    features,
    db,
  });

  scheduler.every('servers.status', 5_000, () => servers.refreshAll());
  scheduler.every('live.sessions', 5_000, () => live.checkSessions());
  scheduler.every('console.limits', 5_000, () => consoles.check());
  scheduler.every('agents.heartbeat', 30_000, () => hub.heartbeat());
  scheduler.every('backupTarget.tick', 60_000, () => backupTarget.tick());
  scheduler.every('nas.tick', 60_000, () => nas.tick());
  scheduler.every('metrics.rollup5m', 5 * 60_000, () => void metrics.rollup5m(), { align: true });
  scheduler.every('metrics.rollup1h', HOUR, () => void metrics.rollup1h(), { align: true });
  scheduler.every('metrics.prune', HOUR, () => void metrics.prune());
  scheduler.every('alerts.prune', HOUR, () => {
    alerts.prune();
    shares.prune();
  });
  scheduler.every('onboarding.prune', HOUR, () => void onboarding.prune());
  scheduler.every('logs.leases', 30_000, () => logs.expireLeases());
  scheduler.every('relay.dns', 60_000, () => relay.syncDns(), { align: true });
  // Rule set of M10 on the metrics interval (agents send metrics every 10 s).
  scheduler.every('throttle.tick', 10_000, () => throttle.tick());
  // Module switches: stop/start pollers, connections and jobs without restart.
  const topicModule = (topic: string): ModuleId | null => {
    if (topic === 'github' || github.deployer.matches(topic)) return 'github';
    if (topic === 'games' || games.matches(topic)) return 'games';
    if (topic === 'ha') return 'homeassistant';
    return null;
  };
  live.setTopicFilter((topic) => {
    const m = topicModule(topic);
    return m === null || modules.enabled(m);
  });
  github.setEnabled(modules.enabled('github'));
  games.setEnabled(modules.enabled('games'));
  ha.setEnabled(modules.enabled('homeassistant'));
  for (const s of integrations.all()) s.setEnabled(modules.enabled(s.id));
  modules.onChange((m, on) => {
    if (m === 'github') github.setEnabled(on);
    else if (m === 'games') games.setEnabled(on);
    else if (m === 'homeassistant') ha.setEnabled(on);
    else if (m === 'storage') {
      storage.setEnabled(on);
      backupTarget.setEnabled(on);
      nas.setEnabled(on);
    } else if (m === 'discordbot') discordBot.setEnabled(on);
    else if (m === 'voice') voice.setEnabled(on);
    // M14 integrations; M20/M21/M43 modules (features.ts), cloud and door switch themselves.
    else if (m !== 'cloud' && m !== 'door') integrations.setModule(m, on);
    app.log.info({ module: m, on }, 'module switched');
  });
  checks.start();
  github.start();
  githubExt.start();
  games.start();
  gameSchedules.start();
  scheduler.every('ha.tick', 1_000, () => ha.tick());
  // Polls run in the background (not awaited), so a slow host never holds up other jobs.
  scheduler.every('integrations.tick', 1_000, () => integrations.tick());
  scheduler.every('push.warnBundle', 60_000, () => {
    notifier.flush();
    notifier.flushDigest();
  });
  scheduler.at('report.weekly', nextWeeklyReport, () => {
    if (!readNotifySettings(db.db).weeklyReport) return;
    const list = servers.list();
    const { title, body } = weeklyReportText({
      openAlerts: alerts.activeCount(),
      checks: checks.uptimes(7 * DAY),
      serversOffline: list.filter((s) => s.reasons.some((r) => r.code === 'offline')).length,
      serversTotal: list.length,
      deploys: modules.enabled('github') ? github.deployStats(7 * DAY) : null,
    });
    alerts.log('report:weekly', 'info', title, body, null, 'system');
  });
  let demoIds: string[] = [];
  if (config.demo) {
    demoIds = seedDemo({ db: db.db, now, servers, metrics, scheduler, logs });
    const demoGame = seedDemoGames({
      db: db.db,
      now,
      serverIds: demoIds,
      templates: games.templates,
      box,
    });
    seedDemoRelay({ db: db.db, now, serverIds: demoIds, gameId: demoGame });
    app.log.warn('HZ_DEMO=1: demo servers with simulated metrics');
  }

  app.addHook('onReady', async () => {
    // Catch up after downtime: raw data lives 48 h, 5-min means 30 days.
    metrics.rollup5m(48 * HOUR);
    metrics.rollup1h(30 * DAY);
    if (deps.startScheduler !== false) scheduler.start();
    ha.start();
    discordBot.setEnabled(modules.enabled('discordbot'));
    voice.setEnabled(modules.enabled('voice'));
    await removeStaleExports(config.dataDir);
    if (modules.enabled('filerequest')) startFileRequests();
  });
  modules.onChange((m, on) => {
    if (m === 'filerequest' && on) startFileRequests();
  });
  app.addHook('preClose', async () => {
    scheduler.stop();
    relay.stop();
    // Let running checks and pushes finish before the database closes (bounded).
    await Promise.race([
      Promise.all([
        checks.idle(),
        push.idle(),
        github.idle(),
        githubExt.idle(),
        games.idle(),
        gameNotifier.idle(),
        friendCreate.idle(),
        relay.idle(),
        discordBot.idle(),
        voice.idle(),
        door.idle(),
        integrations.idle(),
        notify.idle(),
        featuresIdle(features),
        fileRequests.idle(),
        localAi.idle(),
      ]),
      new Promise((r) => setTimeout(r, 3_000).unref()),
    ]);
    ha.stop();
    fileRequests.stop();
    discordBot.shutdown();
    voice.shutdown();
    door.shutdown();
    stopFeatures(features);
    github.deployer.shutdown();
    consoles.closeAll();
    hub.shutdown();
    live.closeAll();
    logs.closeAll();
  });

  await app.register(fastifyWebsocket, {
    options: { maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false },
  });
  await app.register(agentRoutes, { hub });
  await app.register(liveRoutes, { auth, live, baseUrl: config.baseUrl });
  await app.register(consoleSocketRoutes, { auth, consoles, baseUrl: config.baseUrl });
  await app.register(consoleApiRoutes, { prefix: '/api', consoles });
  await app.register(wallRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    wall,
    baseUrl: config.baseUrl,
    port: config.port,
  });
  await app.register(exportRoutes, {
    prefix: '/api',
    db: db.db,
    sqlite: db.sqlite,
    now,
    dataDir: config.dataDir,
    log: app.log.child({ mod: 'export' }),
  });
  await app.register(serverRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    config,
    servers,
    hub,
    tokens,
    metrics,
    alerts,
    ownedByCloud: (id) => cloud.ownsServer(id),
  });
  // ---- M16 server admin, M17 auto-update ---------------------------------------
  await app.register(serverAdminRoutes, { prefix: '/api', db: db.db, now, servers, hub });
  const updates = await setupUpdates(app, {
    db: db.db,
    now,
    hub,
    servers,
    alerts,
    live,
    scheduler,
  });
  if (config.demo) seedDemoUpdates({ db: db.db, now, updates, serverIds: demoIds });
  await app.register(onboardingRoutes, { prefix: '/api', db: db.db, now, onboarding, tailscale });
  await app.register(installScriptRoutes, { onboarding });
  await app.register(portRoutes, { prefix: '/api', db: db.db, now, servers, ports });
  await app.register(moduleRoutes, { prefix: '/api', db: db.db, now, modules });
  await app.register(appearanceRoutes, { prefix: '/api', db: db.db, now, appearance });
  // Store pictures: off in tests (no outside requests), on by default otherwise.
  const media = new MediaService(db.db, now, {
    defaultOnline: config.env !== 'test',
    ...(deps.mediaFetch ? { fetch: deps.mediaFetch } : {}),
  });
  await app.register(mediaRoutes, { prefix: '/api', db: db.db, now, media });
  await app.register(briefingRoutes, { prefix: '/api', briefing });
  await app.register(storageRoutes, { prefix: '/api', storage });
  await registerFeatureRoutes(app, features);
  await app.register(backupTargetRoutes, { prefix: '/api', backupTarget, now });
  await app.register(nasRoutes, { prefix: '/api', nas, now });
  await app.register(alertRoutes, { prefix: '/api', db: db.db, now, alerts });
  await app.register(containerRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    containers,
    servers,
    hub,
    gameIdOf: (row) => throttle.control(row).gameId,
  });
  await app.register(dockerRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    containers,
    servers,
    hub,
    gameIdOf: (row) => throttle.control(row).gameId,
    // M24: every compose up of a stack (update) is stored as a revision.
    onStackUp: (serverId, project) =>
      recordFromAgent(hub, stackRevisions, serverId, project, 'update'),
  });
  // M24 Docker schnell wechseln: versions, image switch with health gate, template.
  await app.register(revisionRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    containers,
    servers,
    hub,
    alerts,
    store: stackRevisions,
    gameIdOf: (row) => throttle.control(row).gameId,
    advisor: () => stackAdvisor,
    ...(deps.registryFetch ? { registryFetch: deps.registryFetch } : {}),
  });
  await app.register(throttleRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    throttle,
    containers,
    servers,
  });
  await app.register(checkRoutes, { prefix: '/api', db: db.db, now, checks });
  await app.register(pushRoutes, { prefix: '/api', db: db.db, now, push });
  await app.register(githubRoutes, { prefix: '/api', db: db.db, now, github, ext: githubExt });
  await app.register(githubExtRoutes, { prefix: '/api', db: db.db, now, github, ext: githubExt });
  await app.register(gameRoutes, { prefix: '/api', db: db.db, now, games });
  await app.register(gameFeatureRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    games,
    schedules: gameSchedules,
    notifier: gameNotifier,
    stats: gameStats,
    mods: gameMods,
    whitelist: whitelistRequests,
  });
  await app.register(gameSettingsRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    games,
    settings: gameSettings,
    advisor,
    ...(gameCache ? { gameCache } : {}),
  });
  await app.register(wishRoutes, { prefix: '/api', wishes, advisor });
  // M24: Server-Rezept (export, preview, import step by step through the routes).
  await app.register(recipeRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    root: app,
    recipes: new RecipeService({
      db: db.db,
      now,
      servers,
      containers,
      games,
      mods: gameMods,
      apps: features.apps.service,
      tasks: features.tasks.service,
      selfheal: features.selfheal.service,
      throttle,
      modules,
    }),
  });
  await app.register(modpackRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    modpacks: new ModpackService({ games, mods: gameMods, ai }),
    games,
    root: app,
  });
  await app.register(migrateRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    hub,
    games,
    scheduler,
    log: app.log.child({ mod: 'migrate' }),
    onMoved: (id) => throttle.forgetGame(id),
    onService: (s) => {
      migrationService = s;
    },
  });
  // M27: catalog, presets, modpack import, worlds, console blocks, auto scaling.
  await app.register(plusRoutes, { prefix: '/api', ...gamePlus.routeOptions });
  await app.register(shareRoutes, {
    prefix: '/api',
    db: db.db,
    now,
    games,
    shares,
    baseUrl: config.baseUrl,
  });
  await app.register(relayRoutes, { prefix: '/api', db: db.db, now, games, relay });
  await app.register(haRoutes, { prefix: '/api', db: db.db, now, ha });
  await app.register(integrationRoutes, { prefix: '/api', db: db.db, now, integrations });
  await app.register(notifyRoutes, { prefix: '/api', db: db.db, now, notify });
  await app.register(wolRoutes, { prefix: '/api', db: db.db, now, wol });
  await app.register(friendRoutes, {
    prefix: '/api',
    now,
    friends,
    friendCreate,
    shares,
    baseUrl: config.baseUrl,
  });
  await app.register(shareSetupRoutes, {
    prefix: '/api',
    now,
    setup: shareSetup,
    baseUrl: config.baseUrl,
  });
  // ---- M38: Freunde-Portal (one page per friend) ---------------------------------------
  // M39 Teil 2: invitation links for a game, printing, a project or the door.
  // M40 -> M30: a released .3mf/.gcode of a file request link with print queue on waits
  // in the print queue (the admin approves it, it never starts by itself). The hook is
  // set only while module printer is on.
  const queueJobs = features.printer.jobs;
  const syncPrintHook = (): void => {
    fileRequests.setPrintHook(
      queueJobs && modules.enabled('printer')
        ? async (file) => {
            await queueJobs.queueFile(file);
          }
        : null,
    );
  };
  syncPrintHook();
  modules.onChange((id) => {
    if (id === 'printer') syncPrintHook();
  });
  const invites = new InviteService({
    db: db.db,
    now,
    friends,
    shares,
    games,
    modules,
    printJobs: features.printer.jobs,
    projects: () => features.projects.service,
    door: door.service,
  });
  invites.setAccounts(accounts, (f) => accounts.print(f));
  invitesRef = invites;
  await app.register(accountRoutes, {
    prefix: '/api',
    now,
    accounts,
    shares,
    baseUrl: config.baseUrl,
    friendServers,
  });
  // M26c: friend servers reach players through an ingress or the router.
  friendCreate.setConnect({
    relay,
    modules,
    portForward: () => features.portforward.service,
  });
  const friendPortal = new FriendPortalService({
    friends,
    quota: (f) => friendCreate.quotaSummary(f),
    account: (f) => accounts.portalAccount(f),
    printJobs: features.printer.jobs,
    extras: () => invites,
  });
  await app.register(inviteRoutes, {
    prefix: '/api',
    now,
    invites,
    shares,
    baseUrl: config.baseUrl,
  });
  await app.register(shareGatewayRoutes, {
    prefix: '/api/share-gateway',
    shares,
    friends,
    now,
    printJobs: features.printer.jobs,
    portal: friendPortal,
    invites,
    friendCreate,
    accounts,
    friendServers,
  });
  // ---- M37: live map (read only, built from the data above) ------------------------
  await app.register(mapRoutes, {
    prefix: '/api',
    now,
    sources: () => {
      const gamesOn = modules.enabled('games');
      const storageOn = modules.enabled('storage');
      return {
        servers: servers.list(),
        containers: containers.list(),
        gamesOn,
        games: gamesOn ? games.list() : [],
        ingresses: gamesOn ? relay.ingresses() : [],
        storage: storageOn ? storage.list() : [],
        backupTarget: storageOn ? backupTarget.view() : null,
        integrations: integrations
          .all()
          .filter((i) => modules.enabled(i.id))
          .map((i) => ({ id: i.id, label: i.label, status: i.status() })),
        ha: modules.enabled('homeassistant') ? ha.state().status : null,
        checks: checks.list(),
      };
    },
  });
  // ---- M39: Komfort ("Was ist kaputt?", neue Geräte, Aufräumen) ---------------------
  await app.register(comfortRoutes, {
    prefix: '/api',
    now,
    problems: (serverId) => {
      const gamesOn = modules.enabled('games');
      return buildProblems({
        now: now(),
        servers: servers.list(),
        containers: containers.list(),
        checks: checks.list(),
        alerts: alerts.list({ state: 'active', limit: 500 }),
        backupFailures: gamesOn ? backupFailures(db.db, now(), games.list()) : [],
        ai: modules.enabled('ai'),
        moduleOn: (id) => modules.enabled(id),
        serverId,
      });
    },
    devices: new NewDeviceService({
      db: db.db,
      now,
      idKey: deriveSubkey(config.secretKey, DEVICE_ID_INFO),
      // A source that never answered or is failing is unavailable (null), so the
      // first-seen baseline is never taken from an empty list.
      fritz: async () => {
        if (!modules.enabled('fritzbox') || integrations.fritzbox.ready() === null) return null;
        return fritzDevicesOf(await integrations.fritzbox.fritzStatus());
      },
      ha: () =>
        modules.enabled('homeassistant') && ha.ready ? haEntitiesOf(ha.available()) : null,
      serverNames: () => servers.list().map((s) => s.name),
    }),
    tidy: new TidyService({
      db: db.db,
      now,
      hub,
      servers,
      containers,
      gameIdOf: (row) => throttle.control(row).gameId,
    }),
  });
  // M40: static paths of these routes win over the wildcards of the M26 share routes.
  await app.register(fileRequestRoutes, {
    prefix: '/api',
    now,
    files: fileRequests,
    // The public way exists only with the gateway (module games) set up.
    publicBase: () => (modules.enabled('games') ? shares.publicBase() : null),
    baseUrl: config.baseUrl,
  });
  await app.register(fileRequestGatewayRoutes, {
    prefix: '/api/share-gateway/file-request',
    files: fileRequests,
    shares,
    now,
    enabled: () => modules.enabled('filerequest'),
  });
  await app.register(fileRequestTailnetRoutes, {
    prefix: '/s',
    files: fileRequests,
    now,
    baseUrl: config.baseUrl,
    uiDir: resolve(config.shareUiDir ?? defaultShareUiDir),
  });
  await app.register(shareTailnetRoutes, {
    prefix: '/s',
    shares,
    friends,
    now,
    baseUrl: config.baseUrl,
    uiDir: resolve(config.shareUiDir ?? defaultShareUiDir),
    printJobs: features.printer.jobs,
    portal: friendPortal,
    invites,
    friendCreate,
    accounts,
    friendServers,
  });

  const webDir = resolve(config.webDir ?? defaultWebDir);
  const hasWeb = existsSync(resolve(webDir, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root: webDir,
      wildcard: false,
      // Serves index.js.br / .gz next to the file when the web build wrote them.
      preCompressed: true,
      cacheControl: false,
      setHeaders: (reply, path) => {
        void reply.header('cache-control', staticCacheControl(path));
      },
    });
  }

  app.setNotFoundHandler((request, reply) => {
    if (hasWeb && request.method === 'GET' && !isApiPath(requestPath(request.url))) {
      return reply.type('text/html').sendFile('index.html');
    }
    return sendError(reply, 404, 'not_found');
  });

  return app;
}

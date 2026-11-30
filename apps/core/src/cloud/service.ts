import { and, eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import {
  CLOUD_BILLED_WHILE_OFF,
  CLOUD_EXTRA_PROVIDERS,
  CLOUD_PROVIDER_LABELS,
  CLOUD_PROVIDER_MODULE,
  CLOUD_PROVIDERS,
  CLOUD_REGIONS,
  cloudFixedEurPerMonth,
  cloudProviderSchema,
  cloudRegionInfo,
  CLOUD_PRICE_TABLE_DATE,
  estimateCloudCost,
  isCloudRegion,
  OCI_BOOT_GB_DEFAULT,
  type CloudBudgetUpdateRequest,
  type CloudExtraProvider,
  type CloudMachineUpdateRequest,
  type CloudProvider,
  type CloudProviderPricesResponse,
  type CloudProviderSettings,
  type CloudProviderSettingsRequest,
  type ProviderMachineCreateRequest,
  type AzureMachineCreateRequest,
  AZURE_DISK_EUR_PER_MONTH,
  AZURE_PUBLIC_IP_EUR_PER_HOUR,
  AZURE_VM_SIZES,
  azureDiskTypeSchema,
  azureVmSize,
  CLOUD_BUDGET_WARN_PERCENT,
  CLOUD_GAME_TEXT,
  CLOUD_INSTALL_TIMEOUT_MINUTES,
  CLOUD_MACHINE_STATE_TEXT,
  CLOUD_MAX_MACHINES,
  CLOUD_OS_RAM_GB,
  CLOUD_PRICE_TOLERANCE_EUR,
  CLOUD_START_TIMEOUT_MINUTES,
  CLOUD_ERRORS,
  cloudMachineStateSchema,
  cloudPendingGameSchema,
  estimateAzureCost,
  HOURS_PER_MONTH,
  recommendAzureSize,
  type AzureDiskType,
  type AzurePricesResponse,
  type AzureRegion,
  type AzureSettings,
  type AzureSettingsRequest,
  type CloudBudget,
  type CloudCost,
  type CloudErrorText,
  type CloudMachine,
  type CloudMachineCreateRequest,
  type CloudMachineState,
  type CloudOverview,
  type CloudPendingGame,
} from '@hz/shared';
import type { AgentHub } from '../agents/hub.js';
import type { AgentTokens } from '../agents/tokens.js';
import type { AlertService } from '../alerts/service.js';
import { fromLocal, localTime } from '../calendar.js';
import type { Clock } from '../clock.js';
import { randomToken, type SecretBox } from '../crypto.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { cloudMachines, cloudUsage, serverState, type CloudMachineRow } from '../db/schema.js';
import { HttpError } from '../http/errors.js';
import type { GameCloudHost, GameService } from '../games/service.js';
import { OnboardingError, type OnboardingService } from '../servers/onboarding.js';
import type { ServerService } from '../servers/service.js';
import type { ModuleService } from '../modules/service.js';
import { nsgRules, type AzureClient } from './azure.js';
import { AzureDriver } from './azure-driver.js';
import { renderCloudInit } from './cloud-init.js';
import type { CloudDriver, MachineRef } from './driver.js';
import { CloudError } from './errors.js';
import { BudgetStore, MachineMetaStore, type MachineMeta } from './extras.js';
import type { ProviderDriver } from './providers/base.js';
import { KeyError, type ProviderCredentials } from './providers/store.js';
import { AzureAccountStore, UNREADABLE } from './store.js';

export const CLOUD_TICK_MS = 5_000;
const INSTALL_TIMEOUT_MS = CLOUD_INSTALL_TIMEOUT_MINUTES * 60_000;
const START_TIMEOUT_MS = CLOUD_START_TIMEOUT_MINUTES * 60_000;
const GIB = 1024 ** 3;
/** The machine is off on purpose: its server is OFF, not offline. */
const ASLEEP: ReadonlySet<CloudMachineState> = new Set(['deallocated', 'stopping', 'starting']);
const BUDGET_ALERT = 'cloud:budget';
const CREDENTIALS_ALERT = 'cloud:credentials';
const OFF_REFUSAL = 'Erst alle Cloud-Server schlafen legen oder löschen';

/** Alert/state text of a failure, by the state the machine failed in. */
const FAIL_TEXT: Record<CloudMachineState, string> = {
  creating: 'Bestellung fehlgeschlagen',
  installing: 'Einrichtung fehlgeschlagen',
  running: 'Betrieb gestört',
  stopping: 'Schlafen legen fehlgeschlagen',
  deallocated: 'Fehler',
  starting: 'Start fehlgeschlagen',
  deleting: 'Löschen fehlgeschlagen',
  failed: 'Fehler',
};

/** de-AT digits with '.' as group separator (same as the web). */
function grouped(v: number, minDigits: number, maxDigits: number): string {
  return new Intl.NumberFormat('de-AT', {
    minimumFractionDigits: minDigits,
    maximumFractionDigits: maxDigits,
    useGrouping: true,
  })
    .formatToParts(v)
    .map((p) => (p.type === 'group' ? '.' : p.value))
    .join('');
}

/** "0,10 €", "1.234,50 €". */
export function formatEur(v: number): string {
  return `${grouped(v, 2, 2)} €`;
}

/** "0,0961 €/Std" below 0,10 €, else two digits ("0,19 €/Std"). */
export function formatEurHour(v: number): string {
  return `${grouped(v, 2, v > 0 && v < 0.1 ? 4 : 2)} €/Std`;
}
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** YYYY-MM of an instant in HZ_TIMEZONE. */
export function monthKey(ms: number): string {
  const w = localTime(ms);
  return `${w.year}-${String(w.month).padStart(2, '0')}`;
}

export function monthStart(ms: number): number {
  const w = localTime(ms);
  return fromLocal(w.year, w.month, 1, 0, 0);
}

export function nextMonthStart(ms: number): number {
  const w = localTime(ms);
  return fromLocal(w.year, w.month + 1, 1, 0, 0);
}

/** Seconds of [from, to) per month (integer seconds, no drift over many ticks). */
export function splitByMonth(from: number, to: number): { month: string; seconds: number }[] {
  const out: { month: string; seconds: number }[] = [];
  let t = from;
  while (t < to) {
    const end = Math.min(to, nextMonthStart(t));
    const seconds = Math.floor(end / 1000) - Math.floor(t / 1000);
    if (seconds > 0) out.push({ month: monthKey(t), seconds });
    t = end;
  }
  return out;
}

function guardError(v: string | null): CloudErrorText | null {
  return CLOUD_ERRORS.find((e) => e === v) ?? null;
}

export interface CloudServiceDeps {
  db: Db;
  box: SecretBox;
  now: Clock;
  log: FastifyBaseLogger;
  alerts: AlertService;
  hub: Pick<AgentHub, 'isConnected' | 'disconnect' | 'forget' | 'disconnectedAt'>;
  tokens: Pick<AgentTokens, 'nameTaken' | 'revoke'>;
  onboarding: OnboardingService;
  servers: ServerService;
  games: GameService;
  azure: AzureClient;
  /** M33: drivers of the extra providers. */
  extra: Record<CloudExtraProvider, ProviderDriver>;
  /** M33: provider modules. */
  modules: Pick<ModuleService, 'enabled'>;
}

/** Fallback text when a provider answered something the core cannot read. */
function unexpectedText(p: CloudProvider): CloudErrorText {
  return p === 'azure' ? 'Unerwartete Antwort von Azure' : 'Unerwartete Antwort des Anbieters';
}

function isExtra(p: CloudProvider): p is CloudExtraProvider {
  return (CLOUD_EXTRA_PROVIDERS as readonly string[]).includes(p);
}

/** ISO weekday (1 = Monday) of a calendar weekday (0 = Sunday). */
function isoWeekday(d: number): number {
  return d === 0 ? 7 : d;
}

/** Auto-off fires within this window after its time (the core may have been down). */
const AUTO_OFF_WINDOW_MS = 60 * 60_000;

interface PriceEntry {
  at: number;
  prices: Map<string, number> | null;
}

interface Waiter {
  fn: (ok: boolean) => void;
  at: number;
}

/**
 * M22 cloud machines: settings, prices, orders, the state machine driven by the
 * tick (creating -> installing -> running <-> stopping/deallocated/starting,
 * deleting), idle deallocation, usage, budget, NSG = game ports. Azure calls run
 * only in the tick (one at a time), never while a request waits.
 */
export class CloudService implements GameCloudHost {
  readonly store: AzureAccountStore;
  /** M33: total budget over all clouds and per-machine extras (settings). */
  readonly budgetStore: BudgetStore;
  readonly meta: MachineMetaStore;
  private readonly azureDriver: AzureDriver;
  private active = false;
  private ticking: Promise<void> | null = null;
  private again = false;
  private readonly background = new Set<Promise<unknown>>();
  private readonly prices = new Map<AzureRegion, PriceEntry>();
  private readonly waiters = new Map<string, Waiter[]>();
  /** Start requested at (machine id): the agent must report metrics after it. */
  private readonly startRequestedAt = new Map<string, number>();
  /** The start POST was sent (machine id), cleared when running/failed. */
  private readonly startIssued = new Set<string>();
  /** A start was requested while the VM was being deallocated. */
  private readonly wantStart = new Set<string>();
  /** Background stop jobs (games are stopped before the VM is deallocated). */
  private readonly stopJobs = new Set<string>();
  /** NSG rules last applied per machine (JSON). */
  private readonly appliedNsg = new Map<string, string>();
  /** Since when the agent of a running machine is offline (machine id). */
  private readonly offlineSince = new Map<string, number>();

  constructor(private readonly deps: CloudServiceDeps) {
    this.store = new AzureAccountStore(deps.db, deps.box, deps.now);
    this.budgetStore = new BudgetStore(deps.db, deps.now);
    this.meta = new MachineMetaStore(deps.db, deps.now);
    this.azureDriver = new AzureDriver(deps.azure, this.store);
  }

  // ---- providers (M33) ----------------------------------------------------------

  private providerOf(r: CloudMachineRow): CloudProvider {
    const p = cloudProviderSchema.safeParse(r.provider);
    return p.success ? p.data : 'azure';
  }

  private driver(p: CloudProvider): CloudDriver {
    return (isExtra(p) ? this.deps.extra[p] : this.azureDriver) as CloudDriver;
  }

  private driverOf(r: CloudMachineRow): CloudDriver {
    return this.driver(this.providerOf(r));
  }

  extraDriver(p: CloudExtraProvider): ProviderDriver {
    return this.deps.extra[p];
  }

  providerEnabled(p: CloudExtraProvider): boolean {
    return this.deps.modules.enabled(CLOUD_PROVIDER_MODULE[p]);
  }

  /** The machine as its driver sees it; saveRefs also updates `refs` in place. */
  private ref(r: CloudMachineRow): MachineRef {
    const refs: Record<string, string> = { ...this.meta.get(r.id).refs };
    const meta = this.meta;
    return {
      id: r.id,
      name: r.name,
      region: r.region,
      size: r.size,
      diskType: r.diskType,
      diskGb: r.diskGb,
      publicIp: r.publicIpEnabled,
      refs,
      saveRefs(patch) {
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) Reflect.deleteProperty(refs, k);
          else refs[k] = v;
        }
        meta.saveRefs(r.id, patch);
      },
    };
  }

  get enabled(): boolean {
    return this.active;
  }

  /** Module switch: off = no ticks, no Azure calls; machines stay as they are. */
  setEnabled(on: boolean): void {
    this.active = on;
    if (on) this.kick();
    else for (const id of [...this.waiters.keys()]) this.resolveWaiters(id, false);
  }

  // ---- rows -------------------------------------------------------------------

  private rows(): CloudMachineRow[] {
    return this.deps.db.select().from(cloudMachines).all();
  }

  private row(id: string): CloudMachineRow | undefined {
    return this.deps.db.select().from(cloudMachines).where(eq(cloudMachines.id, id)).get();
  }

  private byServer(serverId: string): CloudMachineRow | undefined {
    return this.deps.db
      .select()
      .from(cloudMachines)
      .where(eq(cloudMachines.serverId, serverId))
      .get();
  }

  private requireRow(id: string): CloudMachineRow {
    const r = this.row(id);
    if (!r) throw new HttpError(404, 'not_found');
    return r;
  }

  private stateOf(r: CloudMachineRow): CloudMachineState {
    const p = cloudMachineStateSchema.safeParse(r.state);
    return p.success ? p.data : 'failed';
  }

  private diskTypeOf(r: CloudMachineRow): AzureDiskType {
    return azureDiskTypeSchema.parse(r.diskType);
  }

  /**
   * Adds the running time since the last accounting (restart-safe via updated_at).
   * Billed is the VM, not the state: from the VM PUT or start until Azure reports it
   * deallocated or gone (also while failed or deleting).
   */
  private account(r: CloudMachineRow, now: number): void {
    if (!r.vmPowered || now <= r.updatedAt) return;
    for (const { month, seconds } of splitByMonth(r.updatedAt, now)) {
      this.deps.db
        .insert(cloudUsage)
        .values({ machineId: r.id, month, runningSeconds: seconds })
        .onConflictDoUpdate({
          target: [cloudUsage.machineId, cloudUsage.month],
          set: { runningSeconds: sql`${cloudUsage.runningSeconds} + ${seconds}` },
        })
        .run();
    }
  }

  /**
   * Every write of a machine row goes through here (usage first). With `expect`
   * it is a compare-and-set: written only while the machine is still in that state
   * (a step that awaited Azure must not overwrite a stop or delete from meanwhile).
   * Returns the new row, or undefined if nothing was written.
   */
  private patch(
    id: string,
    set: Partial<CloudMachineRow>,
    expect?: CloudMachineState,
  ): CloudMachineRow | undefined {
    const r = this.row(id);
    if (!r || (expect !== undefined && r.state !== expect)) return undefined;
    const now = this.deps.now();
    this.account(r, now);
    const next: Partial<CloudMachineRow> = { ...set, updatedAt: Math.max(now, r.updatedAt) };
    if (set.state !== undefined && set.state !== r.state) next.stateChangedAt = now;
    const res = this.deps.db
      .update(cloudMachines)
      .set(next)
      .where(and(eq(cloudMachines.id, id), eq(cloudMachines.state, r.state)))
      .run();
    return res.changes > 0 ? this.row(id) : undefined;
  }

  private setState(
    id: string,
    state: CloudMachineState,
    extra: Partial<CloudMachineRow> = {},
    expect?: CloudMachineState,
  ): CloudMachineRow | undefined {
    return this.patch(
      id,
      {
        state,
        stateText: CLOUD_MACHINE_STATE_TEXT[state],
        ...(state === 'failed' ? {} : { error: null }),
        ...extra,
      },
      expect,
    );
  }

  /** The row, if the machine is still in this state (re-read after every await). */
  private still(id: string, state: CloudMachineState): CloudMachineRow | undefined {
    const r = this.row(id);
    return r && this.stateOf(r) === state ? r : undefined;
  }

  private pendingOf(r: CloudMachineRow): CloudPendingGame | null {
    if (r.pendingGameJson === null) return null;
    try {
      const p = cloudPendingGameSchema.safeParse(
        JSON.parse(this.deps.box.decrypt(r.pendingGameJson, `cloud_machines.pending_game:${r.id}`)),
      );
      return p.success ? p.data : null;
    } catch {
      return null;
    }
  }

  // ---- views ------------------------------------------------------------------

  private monthSeconds(machineId: string, month: string): number {
    const u = this.deps.db
      .select({ s: cloudUsage.runningSeconds })
      .from(cloudUsage)
      .where(sql`${cloudUsage.machineId} = ${machineId} AND ${cloudUsage.month} = ${month}`)
      .get();
    return u?.s ?? 0;
  }

  private costOf(r: CloudMachineRow, meta: MachineMeta = this.meta.get(r.id)): CloudCost {
    const p = this.providerOf(r);
    if (isExtra(p)) {
      return estimateCloudCost({
        provider: p,
        computeEurPerHour: r.computeEurPerHour,
        monthCapEur: meta.monthCapEur,
        fixedEurPerMonth: cloudFixedEurPerMonth(p, {
          diskGb: r.diskGb,
          publicIp: r.publicIpEnabled,
          freeTier: meta.freeTier,
        }),
        source: r.priceSource === 'live' ? 'live' : 'estimate',
      });
    }
    return estimateAzureCost({
      computeEurPerHour: r.computeEurPerHour,
      diskType: this.diskTypeOf(r),
      diskGb: r.diskGb,
      publicIp: r.publicIpEnabled,
      source: r.priceSource === 'live' ? 'live' : 'estimate',
    });
  }

  /** Disk + IP per hour (billed also while deallocated). */
  private fixedPerHour(r: CloudMachineRow, meta: MachineMeta): number {
    const p = this.providerOf(r);
    if (isExtra(p)) {
      return (
        cloudFixedEurPerMonth(p, {
          diskGb: r.diskGb,
          publicIp: r.publicIpEnabled,
          freeTier: meta.freeTier,
        }) / HOURS_PER_MONTH
      );
    }
    const disk = AZURE_DISK_EUR_PER_MONTH[this.diskTypeOf(r)][r.diskGb] ?? 0;
    return disk / HOURS_PER_MONTH + (r.publicIpEnabled ? AZURE_PUBLIC_IP_EUR_PER_HOUR : 0);
  }

  /**
   * Cost of the month so far, if everything stays as it is (projected), and the
   * forecast from the running share so far (M33). Hetzner, DigitalOcean and Vultr bill
   * the whole time the machine exists; a monthly cap of the size limits the compute part.
   */
  private usageOf(
    r: CloudMachineRow,
    now: number,
    meta: MachineMeta = this.meta.get(r.id),
  ): { hours: number; eur: number; projected: number; forecast: number } {
    const month = monthKey(now);
    let seconds = this.monthSeconds(r.id, month);
    const billable = r.vmPowered;
    if (billable && now > r.updatedAt) {
      const since = Math.max(r.updatedAt, monthStart(now));
      seconds += Math.max(0, Math.floor(now / 1000) - Math.floor(since / 1000));
    }
    const hours = seconds / 3600;
    const existedHours = Math.max(0, now - Math.max(monthStart(now), r.createdAt)) / 3_600_000;
    const fixed = this.fixedPerHour(r, meta);
    const billedOff = CLOUD_BILLED_WHILE_OFF[this.providerOf(r)];
    const computeHours = billedOff ? existedHours : hours;
    const cap = meta.monthCapEur;
    const compute = (h: number): number => {
      const v = h * r.computeEurPerHour;
      return cap === null ? v : Math.min(cap, v);
    };
    const eur = compute(computeHours) + existedHours * fixed;
    const left = Math.max(0, nextMonthStart(now) - now) / 3_600_000;
    const projected =
      compute(computeHours + (billable || billedOff ? left : 0)) + (existedHours + left) * fixed;
    const share = billedOff
      ? 1
      : existedHours > 0
        ? Math.min(1, hours / existedHours)
        : billable
          ? 1
          : 0;
    const forecast = compute(computeHours + left * share) + (existedHours + left) * fixed;
    return { hours, eur, projected, forecast };
  }

  machineView(r: CloudMachineRow): CloudMachine {
    const now = this.deps.now();
    const provider = this.providerOf(r);
    const meta = this.meta.get(r.id);
    const size =
      provider === 'azure' ? azureVmSize(r.size) : { vcpus: meta.vcpus, ramGb: meta.ramGb };
    const u = this.usageOf(r, now, meta);
    const pending = this.pendingOf(r);
    return {
      id: r.id,
      provider,
      name: r.name,
      size: r.size,
      vcpus: Math.round(size?.vcpus ?? 0),
      ramGb: size?.ramGb ?? 0,
      region: r.region,
      diskType: r.diskType,
      diskGb: r.diskGb,
      publicIp: r.publicIp,
      serverId: r.serverId,
      state: this.stateOf(r),
      stateText: r.stateText ?? CLOUD_MACHINE_STATE_TEXT[this.stateOf(r)],
      error: guardError(r.error),
      idleMinutes: r.idleMinutes,
      pendingGameName: pending?.name ?? null,
      gameIds: r.serverId ? this.deps.games.gameIdsOn(r.serverId) : [],
      cost: this.costOf(r, meta),
      monthHours: Math.round(u.hours * 100) / 100,
      monthEur: round2(u.eur),
      createdAt: new Date(r.createdAt).toISOString(),
      protected: meta.protected,
      autoOff: { offAt: meta.offAt, offDays: meta.offDays },
      budgetExempt: meta.budgetExemptMonth === monthKey(now),
      billedWhileOff: CLOUD_BILLED_WHILE_OFF[provider],
    };
  }

  machine(id: string): CloudMachine {
    return this.machineView(this.requireRow(id));
  }

  /** Total budget over all clouds (M33: one limit, hard stop, forecast, per provider). */
  budget(): CloudBudget {
    const now = this.deps.now();
    let month = 0;
    let projected = 0;
    let forecast = 0;
    const per = new Map<
      CloudProvider,
      { machines: number; monthEur: number; forecastEur: number }
    >();
    for (const r of this.rows()) {
      const u = this.usageOf(r, now);
      month += u.eur;
      projected += u.projected;
      forecast += u.forecast;
      const p = this.providerOf(r);
      const e = per.get(p) ?? { machines: 0, monthEur: 0, forecastEur: 0 };
      e.machines += 1;
      e.monthEur += u.eur;
      e.forecastEur += u.forecast;
      per.set(p, e);
    }
    // Machines deleted this month still count (their month cost was frozen on delete).
    for (const [p, eur] of Object.entries(this.budgetStore.spent(monthKey(now)))) {
      if (!(CLOUD_PROVIDERS as readonly string[]).includes(p)) continue;
      month += eur;
      projected += eur;
      forecast += eur;
      const key = p as CloudProvider;
      const e = per.get(key) ?? { machines: 0, monthEur: 0, forecastEur: 0 };
      e.monthEur += eur;
      e.forecastEur += eur;
      per.set(key, e);
    }
    const { limitEur: limit, hardStop } = this.budgetStore.get();
    const percent = limit > 0 ? (month / limit) * 100 : 0;
    const state: CloudBudget['state'] =
      percent >= 100 ? 'over' : percent >= CLOUD_BUDGET_WARN_PERCENT ? 'warn' : 'ok';
    return {
      limitEur: limit,
      monthEur: round2(month),
      projectedEur: round2(projected),
      percent: Math.round(percent * 10) / 10,
      state,
      hardStop,
      forecastEur: round2(forecast),
      byProvider: CLOUD_PROVIDERS.flatMap((p) => {
        const e = per.get(p);
        return e
          ? [
              {
                provider: p,
                machines: e.machines,
                monthEur: round2(e.monthEur),
                forecastEur: round2(e.forecastEur),
              },
            ]
          : [];
      }),
    };
  }

  private overBudget(): boolean {
    return this.budget().state === 'over';
  }

  overview(): CloudOverview {
    return {
      azure: this.settings(),
      machines: this.rows()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((r) => this.machineView(r)),
      budget: this.budget(),
      providers: CLOUD_EXTRA_PROVIDERS.filter((p) => this.providerEnabled(p)).map((p) =>
        this.deps.extra[p].store.view(),
      ),
    };
  }

  // ---- settings ---------------------------------------------------------------

  settings(): AzureSettings {
    // M33: the budget is the total over all clouds (cloud.budget).
    return { ...this.store.view(), budgetEurPerMonth: this.budgetStore.get().limitEur };
  }

  updateSettings(req: AzureSettingsRequest): AzureSettings {
    const ch = this.store.changes(req);
    // The machines need these credentials to be put to sleep and deleted (a changed
    // app or account would also drop the stored secret).
    if ((ch.tenant || ch.client || ch.subscription || ch.group) && this.rows().length > 0) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Erst alle Cloud-Server löschen, dann Konto, App oder Ressourcengruppe wechseln',
      );
    }
    const res = this.store.update(req);
    if (req.budgetEurPerMonth !== undefined) {
      this.budgetStore.set({ limitEur: req.budgetEurPerMonth });
    }
    if (res.accessChanged) this.deps.azure.dropToken();
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_updated',
      target: 'azure',
      details: { fields: res.fields, secretDropped: res.secretDropped },
    });
    return this.settings();
  }

  async test(): Promise<AzureSettings> {
    const creds = this.store.credentials();
    if (creds.kind === 'missing') {
      throw new HttpError(409, 'conflict', undefined, 'Azure-Zugang ist unvollständig');
    }
    if (creds.kind === 'unreadable') return this.settings();
    try {
      this.deps.azure.dropToken();
      await this.deps.azure.testAccess(creds.value);
      this.store.markOk();
    } catch (err) {
      this.store.markError(err instanceof CloudError ? err.text : 'Unerwartete Antwort von Azure');
    }
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_tested',
      target: 'azure',
      details: { status: this.store.view().status },
    });
    return this.settings();
  }

  clearSettings(): void {
    if (this.rows().some((r) => this.providerOf(r) === 'azure')) {
      throw new HttpError(409, 'conflict', undefined, 'Erst alle Cloud-Server löschen');
    }
    // M33: the Tailscale key also serves the other providers.
    this.store.clear(CLOUD_EXTRA_PROVIDERS.some((p) => this.deps.extra[p].store.secretSet()));
    this.deps.azure.dropToken();
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_deleted',
      target: 'azure',
    });
  }

  // ---- prices -----------------------------------------------------------------

  /** Live compute prices of a region (cached 24 h; after a failure 10 min the estimate). */
  private async regionPrices(
    region: AzureRegion,
  ): Promise<{ prices: Map<string, number> | null; at: number | null }> {
    const now = this.deps.now();
    const c = this.prices.get(region);
    if (c && (c.prices ? now - c.at < 24 * 60 * 60_000 : now - c.at < 10 * 60_000)) {
      return { prices: c.prices, at: c.prices ? c.at : null };
    }
    try {
      const prices = await this.deps.azure.retailPrices(region);
      const entry = { at: now, prices: prices.size > 0 ? prices : null };
      this.prices.set(region, entry);
      return { prices: entry.prices, at: entry.prices ? now : null };
    } catch (err) {
      this.deps.log.info(
        { err: err instanceof CloudError ? err.text : 'error' },
        'azure prices failed',
      );
      this.prices.set(region, { at: now, prices: null });
      return { prices: null, at: null };
    }
  }

  private static compute(
    size: string,
    prices: Map<string, number> | null,
  ): { eurPerHour: number; source: CloudCost['source'] } {
    const live = prices?.get(size);
    if (live !== undefined) return { eurPerHour: live, source: 'live' };
    return { eurPerHour: azureVmSize(size)?.eurPerHour ?? 0, source: 'estimate' };
  }

  async priceList(q: {
    region?: AzureRegion | undefined;
    diskType: AzureDiskType;
    diskGb: number;
    publicIp: boolean;
  }): Promise<AzurePricesResponse> {
    const region = q.region ?? this.store.region();
    const { prices, at } = await this.regionPrices(region);
    return {
      region,
      fetchedAt: at === null ? null : new Date(at).toISOString(),
      sizes: AZURE_VM_SIZES.map((s) => {
        const c = CloudService.compute(s.size, prices);
        return {
          size: s.size,
          vcpus: s.vcpus,
          ramGb: s.ramGb,
          freeTier: s.freeTier,
          burstable: s.burstable,
          cost: estimateAzureCost({
            computeEurPerHour: c.eurPerHour,
            diskType: q.diskType,
            diskGb: q.diskGb,
            publicIp: q.publicIp,
            source: c.source,
          }),
        };
      }),
    };
  }

  // ---- extra providers (M33) -------------------------------------------------------

  providerSettings(p: CloudExtraProvider): CloudProviderSettings {
    return this.deps.extra[p].store.view();
  }

  /**
   * Region and sizes freely; identity and secret with step-up (route). While machines
   * of the provider exist the identity cannot change, and a new key must see every one
   * of them (else they could not be put to sleep or deleted any more).
   */
  async updateProviderSettings(
    p: CloudExtraProvider,
    req: CloudProviderSettingsRequest,
  ): Promise<CloudProviderSettings> {
    const d = this.deps.extra[p];
    const mine = this.rows().filter((r) => this.providerOf(r) === p);
    let preview;
    try {
      preview = d.store.preview(req);
    } catch (err) {
      if (err instanceof KeyError)
        throw new HttpError(400, 'invalid_input', undefined, err.userMessage);
      throw err;
    }
    if (mine.length > 0 && d.store.identityChanges(req)) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Erst alle Cloud-Server dieses Anbieters löschen, dann Konto oder Region wechseln',
      );
    }
    if (mine.length > 0 && preview.secret !== null) {
      const cur = d.store.credentials();
      const probe: ProviderCredentials = {
        ...(cur.kind === 'ok'
          ? cur.value
          : {
              provider: p,
              region: preview.next.region,
              tenancyId: preview.next.tenancyId,
              userId: preview.next.userId,
              compartmentId: preview.next.compartmentId,
              fingerprint: preview.next.fingerprint,
            }),
        secret: preview.secret,
        fingerprint: preview.next.fingerprint,
      };
      for (const r of mine) {
        let seen: boolean;
        try {
          seen = (await d.power(probe, this.ref(r))) !== null || this.stateOf(r) === 'creating';
        } catch {
          seen = false;
        }
        if (!seen) {
          throw new HttpError(
            409,
            'conflict',
            undefined,
            'Der neue Schlüssel sieht die bestehenden Cloud-Server nicht',
          );
        }
      }
    }
    const res = d.store.update(req);
    if (res.accessChanged) d.dropToken();
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_updated',
      target: p,
      details: { fields: res.fields },
    });
    return d.store.view();
  }

  async testProvider(p: CloudExtraProvider): Promise<CloudProviderSettings> {
    const d = this.deps.extra[p];
    const creds = d.store.credentials();
    if (creds.kind === 'missing') {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        `Zugang zu ${CLOUD_PROVIDER_LABELS[p]} ist unvollständig`,
      );
    }
    if (creds.kind === 'unreadable') return d.store.view();
    try {
      d.dropToken();
      await d.test(creds.value);
      d.store.markOk();
    } catch (err) {
      d.store.markError(err instanceof CloudError ? err.text : unexpectedText(p));
    }
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_tested',
      target: p,
      details: { status: d.store.view().status },
    });
    return d.store.view();
  }

  clearProvider(p: CloudExtraProvider): void {
    if (this.rows().some((r) => this.providerOf(r) === p)) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Erst alle Cloud-Server dieses Anbieters löschen',
      );
    }
    this.deps.extra[p].store.clear();
    this.deps.extra[p].dropToken();
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_deleted',
      target: p,
    });
  }

  /** M33: the Tailscale key for every provider (also settable in the Azure form). */
  setTailscaleKey(key: string): AzureSettings {
    this.store.setTailscaleKey(key);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.settings_updated',
      target: 'tailscale',
      details: { fields: ['tailscaleAuthKey'] },
    });
    return this.settings();
  }

  private async offers(p: CloudExtraProvider, region: string) {
    const d = this.deps.extra[p];
    const creds = d.store.credentials();
    const cat = await d.catalog(creds.kind === 'ok' ? creds.value : null, region);
    const allowed = d.store.stored().allowedSizes;
    return { ...cat, allowed: (size: string) => allowed.length === 0 || allowed.includes(size) };
  }

  async providerPrices(
    p: CloudExtraProvider,
    q: { region?: string | undefined; diskGb?: number | undefined; publicIp: boolean },
  ): Promise<CloudProviderPricesResponse> {
    const d = this.deps.extra[p];
    const region = q.region ?? d.store.stored().region;
    if (!isCloudRegion(p, region))
      throw new HttpError(400, 'invalid_input', undefined, 'Unbekannte Region');
    const diskGb = p === 'oracle' ? (q.diskGb ?? OCI_BOOT_GB_DEFAULT) : 0;
    const { sizes, fetchedAt, allowed } = await this.offers(p, region);
    return {
      provider: p,
      region,
      regions: cloudRegionInfo(p),
      fetchedAt: fetchedAt === null ? null : new Date(fetchedAt).toISOString(),
      priceDate: CLOUD_PRICE_TABLE_DATE,
      billedWhileOff: CLOUD_BILLED_WHILE_OFF[p],
      sizes: sizes.map((o) => ({
        size: o.size,
        vcpus: o.vcpus,
        ramGb: o.ramGb,
        freeTier: o.freeTier,
        shared: o.shared,
        allowed: allowed(o.size),
        cost: estimateCloudCost({
          provider: p,
          computeEurPerHour: o.computeEurPerHour,
          monthCapEur: o.monthCapEur,
          fixedEurPerMonth: cloudFixedEurPerMonth(p, {
            diskGb,
            publicIp: q.publicIp,
            freeTier: o.freeTier,
          }),
          source: o.source,
        }),
      })),
    };
  }

  // ---- order ------------------------------------------------------------------

  async create(req: CloudMachineCreateRequest): Promise<CloudMachine> {
    if (req.provider !== 'azure') return this.createExtra(req);
    return this.createAzure(req);
  }

  /** Free name and slot (checked before and after the price await). */
  private slot(name: string): void {
    const rows = this.rows();
    if (rows.length >= CLOUD_MAX_MACHINES) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        `Höchstens ${CLOUD_MAX_MACHINES} Cloud-Server`,
      );
    }
    if (
      rows.some((r) => r.name === name) ||
      this.deps.tokens.nameTaken(name) ||
      this.deps.onboarding.nameBusy(name)
    ) {
      throw new HttpError(409, 'conflict', undefined, 'Name ist schon vergeben');
    }
  }

  /** Over budget: refused without override; with it (step-up in the route) exempt this month. */
  private budgetGate(overBudget: boolean): boolean {
    if (!this.overBudget()) return false;
    if (!overBudget) throw new HttpError(409, 'over_budget', undefined, CLOUD_GAME_TEXT.overBudget);
    return true;
  }

  private async createExtra(req: ProviderMachineCreateRequest): Promise<CloudMachine> {
    const refuse = (message: string): never => {
      throw new HttpError(409, 'conflict', undefined, message);
    };
    const p = req.provider;
    const label = CLOUD_PROVIDER_LABELS[p];
    if (!this.providerEnabled(p)) refuse(`${label} ist unter Module ausgeschaltet`);
    const d = this.deps.extra[p];
    const creds = d.store.credentials();
    if (creds.kind === 'unreadable') refuse(UNREADABLE);
    if (creds.kind !== 'ok') refuse(`Zugang zu ${label} ist unvollständig`);
    if (this.store.tailscaleKey().kind !== 'ok') refuse('Tailscale-Auth-Key fehlt');
    if (!this.deps.onboarding.hub()) {
      refuse(
        'Ohne https-Adresse der Zentrale (HZ_BASE_URL) kann kein Cloud-Server eingerichtet werden',
      );
    }
    this.slot(req.name);
    const region = req.region ?? d.store.stored().region;
    if (!CLOUD_REGIONS[p].includes(region))
      throw new HttpError(400, 'invalid_input', undefined, 'Unbekannte Region');
    const { sizes, allowed } = await this.offers(p, region);
    const offer = sizes.find((o) => o.size === req.size);
    if (!offer) refuse('Größe in der Region nicht verfügbar');
    const o = offer as NonNullable<typeof offer>;
    if (!allowed(o.size)) refuse('Diese Größe ist in den Einstellungen nicht freigegeben');
    if (req.game) {
      const { ramBytes } = this.deps.games.validatePending(req.game);
      const needGb = (ramBytes ?? 0) / GIB + CLOUD_OS_RAM_GB;
      if (needGb > o.ramGb) {
        const rec = [...sizes]
          .filter((x) => allowed(x.size) && x.ramGb >= needGb)
          .sort((a, b) => a.computeEurPerHour - b.computeEurPerHour)[0];
        refuse(
          rec ? `Zu wenig RAM für das Spiel, empfohlen: ${rec.size}` : 'Zu wenig RAM für das Spiel',
        );
      }
    }
    this.slot(req.name);
    const diskGb = p === 'oracle' ? (req.diskGb ?? OCI_BOOT_GB_DEFAULT) : 0;
    const cost = estimateCloudCost({
      provider: p,
      computeEurPerHour: o.computeEurPerHour,
      monthCapEur: o.monthCapEur,
      fixedEurPerMonth: cloudFixedEurPerMonth(p, {
        diskGb,
        publicIp: req.publicIp,
        freeTier: o.freeTier,
      }),
      source: o.source,
    });
    if (Math.abs(req.confirmEurPerHour - cost.runningEurPerHour) > CLOUD_PRICE_TOLERANCE_EUR) {
      throw new HttpError(
        409,
        'price_changed',
        undefined,
        `Der Preis hat sich geändert: jetzt ${formatEurHour(cost.runningEurPerHour)}`,
        undefined,
        cost.runningEurPerHour,
      );
    }
    const exempt = this.budgetGate(req.overBudget);
    const id = randomToken(12);
    const now = this.deps.now();
    this.insertRow(id, now, {
      provider: p,
      name: req.name,
      size: o.size,
      region,
      diskType: p === 'oracle' ? 'boot' : 'included',
      diskGb,
      publicIp: req.publicIp,
      idleMinutes: req.idleMinutes,
      game: req.game,
      computeEurPerHour: o.computeEurPerHour,
      priceSource: o.source,
    });
    this.meta.patch(id, {
      protected: req.protected,
      offAt: req.offAt,
      offDays: req.offDays,
      monthCapEur: o.monthCapEur,
      freeTier: o.freeTier,
      vcpus: o.vcpus,
      ramGb: o.ramGb,
      budgetExemptMonth: exempt ? monthKey(now) : null,
    });
    this.auditOrder(id, now, req, o.size, region, diskGb, cost.runningEurPerHour);
    this.kick();
    return this.machine(id);
  }

  private insertRow(
    id: string,
    now: number,
    v: {
      provider: CloudProvider;
      name: string;
      size: string;
      region: string;
      diskType: string;
      diskGb: number;
      publicIp: boolean;
      idleMinutes: number;
      game: CloudPendingGame | undefined;
      computeEurPerHour: number;
      priceSource: CloudCost['source'];
    },
  ): void {
    try {
      this.deps.db
        .insert(cloudMachines)
        .values({
          id,
          provider: v.provider,
          name: v.name,
          size: v.size,
          region: v.region,
          diskType: v.diskType,
          diskGb: v.diskGb,
          publicIpEnabled: v.publicIp,
          publicIp: null,
          serverId: null,
          onboardingId: null,
          state: 'creating',
          stateText: CLOUD_MACHINE_STATE_TEXT.creating,
          error: null,
          idleMinutes: v.idleMinutes,
          idleSince: null,
          pendingGameJson: v.game
            ? this.deps.box.encrypt(JSON.stringify(v.game), `cloud_machines.pending_game:${id}`)
            : null,
          computeEurPerHour: v.computeEurPerHour,
          priceSource: v.priceSource,
          stateChangedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    } catch {
      throw new HttpError(409, 'conflict', undefined, 'Name ist schon vergeben');
    }
  }

  private auditOrder(
    id: string,
    now: number,
    req: CloudMachineCreateRequest,
    size: string,
    region: string,
    diskGb: number,
    eurPerHour: number,
  ): void {
    writeAudit(this.deps.db, now, {
      actor: 'admin',
      action: 'cloud.machine_ordered',
      target: id,
      details: {
        name: req.name,
        provider: req.provider,
        size,
        region,
        ...(req.provider === 'azure' ? { diskType: req.diskType } : {}),
        diskGb,
        publicIp: req.publicIp,
        eurPerHour,
        overBudget: req.overBudget,
        protected: req.protected,
        offAt: req.offAt,
        ...(req.game ? { game: { name: req.game.name, templateId: req.game.templateId } } : {}),
      },
    });
  }

  private async createAzure(req: AzureMachineCreateRequest): Promise<CloudMachine> {
    const refuse = (message: string): never => {
      throw new HttpError(409, 'conflict', undefined, message);
    };
    const creds = this.store.credentials();
    if (creds.kind === 'unreadable') refuse(UNREADABLE);
    if (creds.kind !== 'ok') refuse('Azure-Zugang ist unvollständig');
    if (this.store.tailscaleKey().kind !== 'ok') refuse('Tailscale-Auth-Key fehlt');
    if (!this.deps.onboarding.hub()) {
      refuse(
        'Ohne https-Adresse der Zentrale (HZ_BASE_URL) kann kein Cloud-Server eingerichtet werden',
      );
    }
    const slot = (): void => this.slot(req.name);
    slot();
    const size = azureVmSize(req.size);
    if (!size) throw new HttpError(400, 'invalid_input');
    if (req.game) {
      const { ramBytes } = this.deps.games.validatePending(req.game);
      const needGb = (ramBytes ?? 0) / GIB + CLOUD_OS_RAM_GB;
      if (needGb > size.ramGb) {
        const rec = recommendAzureSize((ramBytes ?? 0) / GIB);
        refuse(
          rec ? `Zu wenig RAM für das Spiel, empfohlen: ${rec.size}` : 'Zu wenig RAM für das Spiel',
        );
      }
    }
    const region = req.region ?? this.store.region();
    const { prices } = await this.regionPrices(region);
    // A second order may have taken the name or the last slot during the await.
    slot();
    const compute = CloudService.compute(size.size, prices);
    const cost = estimateAzureCost({
      computeEurPerHour: compute.eurPerHour,
      diskType: req.diskType,
      diskGb: req.diskGb,
      publicIp: req.publicIp,
      source: compute.source,
    });
    if (Math.abs(req.confirmEurPerHour - cost.runningEurPerHour) > CLOUD_PRICE_TOLERANCE_EUR) {
      throw new HttpError(
        409,
        'price_changed',
        undefined,
        `Der Preis hat sich geändert: jetzt ${formatEurHour(cost.runningEurPerHour)}`,
        undefined,
        cost.runningEurPerHour,
      );
    }
    const exempt = this.budgetGate(req.overBudget);
    const id = randomToken(12);
    const now = this.deps.now();
    this.insertRow(id, now, {
      provider: 'azure',
      name: req.name,
      size: size.size,
      region,
      diskType: req.diskType,
      diskGb: req.diskGb,
      publicIp: req.publicIp,
      idleMinutes: req.idleMinutes,
      game: req.game,
      computeEurPerHour: compute.eurPerHour,
      priceSource: compute.source,
    });
    this.meta.patch(id, {
      protected: req.protected,
      offAt: req.offAt,
      offDays: req.offDays,
      budgetExemptMonth: exempt ? monthKey(now) : null,
    });
    this.auditOrder(id, now, req, size.size, region, req.diskGb, cost.runningEurPerHour);
    this.kick();
    return this.machine(id);
  }

  // ---- start / stop / update / delete -----------------------------------------

  /** Admin start (cloud page). Over budget only with overBudget. */
  start(id: string, overBudget: boolean): CloudMachine {
    const r = this.requireRow(id);
    const st = this.stateOf(r);
    if (st === 'running' || st === 'starting') return this.machineView(r);
    if (!this.canStart(r)) throw new HttpError(409, 'busy');
    // Over budget: only with override (step-up in the route); the hard stop then skips it.
    if (this.budgetGate(overBudget)) {
      this.meta.patch(id, { budgetExemptMonth: monthKey(this.deps.now()) });
    }
    this.requestStart(r, 'admin');
    return this.machine(id);
  }

  private canStart(r: CloudMachineRow): boolean {
    const st = this.stateOf(r);
    return st === 'deallocated' || st === 'stopping' || (st === 'failed' && r.serverId !== null);
  }

  private requestStart(r: CloudMachineRow, actor: string): void {
    const st = this.stateOf(r);
    if (st === 'running' || st === 'starting') return;
    this.startRequestedAt.set(r.id, this.deps.now());
    if (st === 'stopping') {
      this.wantStart.add(r.id);
    } else {
      this.startIssued.delete(r.id);
      this.setState(r.id, 'starting', { idleSince: null });
    }
    writeAudit(this.deps.db, this.deps.now(), {
      actor,
      action: 'cloud.machine_start',
      target: r.id,
      details: { name: r.name },
    });
    this.kick();
  }

  /** Admin: put the VM to sleep (games are stopped first, then deallocate). */
  stop(id: string): CloudMachine {
    const r = this.requireRow(id);
    const st = this.stateOf(r);
    if (st === 'stopping' || st === 'deallocated') return this.machineView(r);
    if (st !== 'running' && st !== 'starting' && !(st === 'failed' && r.serverId !== null)) {
      throw new HttpError(409, 'busy');
    }
    // A game in setup, backup, restore or move would be cut off by the deallocate.
    if (
      r.serverId !== null &&
      this.deps.games.gameIdsOn(r.serverId).some((g) => this.deps.games.isBusy(g))
    ) {
      throw new HttpError(409, 'busy', undefined, 'Ein Gameserver ist gerade beschäftigt');
    }
    this.wantStart.delete(id);
    this.setState(id, 'stopping', { idleSince: null });
    this.resolveWaiters(id, false);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.machine_stop',
      target: id,
      details: { name: r.name },
    });
    if (r.serverId) {
      const serverId = r.serverId;
      this.stopJobs.add(id);
      this.track(
        this.stopGames(serverId).finally(() => {
          this.stopJobs.delete(id);
          this.kick();
        }),
      );
    } else this.kick();
    return this.machine(id);
  }

  /** compose down of every running game on the server (best effort, before deallocate). */
  private async stopGames(serverId: string): Promise<void> {
    if (!this.deps.hub.isConnected(serverId)) return;
    for (const gid of this.deps.games.gameIdsOn(serverId)) {
      if (!this.deps.games.isRunning(gid)) continue;
      try {
        await this.deps.games.action(gid, 'stop', 'system');
      } catch (err) {
        this.deps.log.warn(
          { gameId: gid, err: err instanceof Error ? err.name : 'error' },
          'game stop before deallocate failed',
        );
      }
    }
  }

  isProtected(id: string): boolean {
    return this.meta.get(this.requireRow(id).id).protected;
  }

  /** Idle time, auto-off and deletion protection (switching it off: step-up in the route). */
  update(id: string, body: CloudMachineUpdateRequest): CloudMachine {
    const r = this.requireRow(id);
    if (body.idleMinutes !== undefined) {
      this.patch(id, { idleMinutes: body.idleMinutes, idleSince: null });
    }
    const metaPatch: Partial<MachineMeta> = {};
    if (body.offAt !== undefined) metaPatch.offAt = body.offAt;
    if (body.offDays !== undefined) metaPatch.offDays = body.offDays;
    if (body.protected !== undefined) metaPatch.protected = body.protected;
    if (Object.keys(metaPatch).length > 0) this.meta.patch(id, metaPatch);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.machine_updated',
      target: id,
      details: { name: r.name, ...body },
    });
    return this.machine(id);
  }

  /** Step-up and name checked by the route. Refused while games live on it. */
  remove(id: string, confirmName: string): CloudMachine {
    const r = this.requireRow(id);
    if (confirmName !== r.name) throw new HttpError(400, 'confirm_mismatch');
    if (this.stateOf(r) === 'deleting') return this.machineView(r);
    if (this.meta.get(id).protected) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Löschschutz ist an: erst in den Einstellungen des Cloud-Servers ausschalten',
      );
    }
    if (r.serverId && this.deps.games.gameIdsOn(r.serverId).length > 0) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Erst die Gameserver auf diesem Cloud-Server löschen oder umziehen',
      );
    }
    if (r.onboardingId) this.deps.onboarding.cancel(r.onboardingId);
    this.wantStart.delete(id);
    // A new delete starts its give-up counter and the leftover sweep afresh.
    this.meta.saveRefs(id, { delTries: null, swept: null });
    this.setState(id, 'deleting', { idleSince: null, pendingGameJson: null });
    this.resolveWaiters(id, false);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.machine_delete',
      target: id,
      details: { name: r.name },
    });
    this.kick();
    return this.machine(id);
  }

  /** The server belongs to a cloud machine (also while it is still being set up). */
  ownsServer(serverId: string): boolean {
    return this.rows().some(
      (r) =>
        r.serverId === serverId ||
        (r.onboardingId !== null &&
          this.deps.onboarding.status(r.onboardingId)?.serverId === serverId),
    );
  }

  /**
   * Module switch-off guard: without ticks a running VM would cost unnoticed. Off
   * only while every machine is deallocated, or failed without a powered VM.
   */
  offRefusal(): string | null {
    const busy = this.rows().some((r) => {
      const st = this.stateOf(r);
      return r.vmPowered || (st !== 'deallocated' && st !== 'failed');
    });
    return busy ? OFF_REFUSAL : null;
  }

  /**
   * M33: a provider module stays on while its machines need care. Hetzner, DigitalOcean
   * and Vultr bill a sleeping machine too: off only once none is left.
   */
  providerOffRefusal(p: CloudExtraProvider): string | null {
    const mine = this.rows().filter((r) => this.providerOf(r) === p);
    const busy = CLOUD_BILLED_WHILE_OFF[p]
      ? mine.length > 0
      : mine.some((r) => {
          const st = this.stateOf(r);
          return r.vmPowered || (st !== 'deallocated' && st !== 'failed');
        });
    if (!busy) return null;
    return CLOUD_BILLED_WHILE_OFF[p]
      ? `Erst alle Cloud-Server bei ${CLOUD_PROVIDER_LABELS[p]} löschen`
      : `Erst alle Cloud-Server bei ${CLOUD_PROVIDER_LABELS[p]} schlafen legen oder löschen`;
  }

  // ---- GameCloudHost -------------------------------------------------------------

  startGate(serverId: string): 'ready' | 'wake' | 'over_budget' {
    if (!this.active) return 'ready';
    const r = this.byServer(serverId);
    if (!r) return 'ready';
    const st = this.stateOf(r);
    if (st === 'starting') return 'wake';
    if (this.canStart(r)) return this.overBudget() && !this.exempt(r) ? 'over_budget' : 'wake';
    return 'ready';
  }

  /** Started (or ordered) over budget with step-up this month: the budget lets it run. */
  private exempt(r: CloudMachineRow): boolean {
    return this.meta.get(r.id).budgetExemptMonth === monthKey(this.deps.now());
  }

  ensureRunning(serverId: string, actor: string): Promise<boolean> {
    const r = this.byServer(serverId);
    if (!r) return Promise.resolve(true);
    if (this.stateOf(r) === 'running' && this.ready(r)) return Promise.resolve(true);
    if (!this.active) return Promise.resolve(false);
    if (this.canStart(r)) this.requestStart(r, actor);
    return new Promise<boolean>((resolve) => {
      const list = this.waiters.get(r.id) ?? [];
      list.push({ fn: resolve, at: this.deps.now() });
      this.waiters.set(r.id, list);
      this.kick();
    });
  }

  statusText(serverId: string): string | null {
    const r = this.byServer(serverId);
    if (!r) return null;
    const st = this.stateOf(r);
    if (st === 'deallocated' || st === 'stopping') return CLOUD_GAME_TEXT.deallocated;
    if (st === 'starting') return CLOUD_GAME_TEXT.starting;
    return null;
  }

  /** For the server status: a deallocated VM is OFF, not offline. */
  isAsleep(serverId: string): boolean {
    const r = this.byServer(serverId);
    return r !== undefined && ASLEEP.has(this.stateOf(r));
  }

  /**
   * Game relay (upcoming): a friend connects to a game on a sleeping cloud VM.
   * Automatic start: refused over budget.
   */
  async wakeForGame(
    gameId: string,
  ): Promise<'not_found' | 'not_cloud' | 'running' | 'starting' | 'over_budget' | 'failed'> {
    const row = this.deps.games.row(gameId);
    if (!row) return 'not_found';
    if (!this.byServer(row.serverId)) return 'not_cloud';
    const gate = this.startGate(row.serverId);
    if (gate === 'over_budget') return 'over_budget';
    if (gate === 'ready' && this.deps.games.isRunning(gameId)) return 'running';
    try {
      await this.deps.games.action(gameId, 'start', 'system');
    } catch {
      return 'failed';
    }
    return gate === 'wake' ? 'starting' : 'running';
  }

  /** The agent is back and has sent metrics after the start request. */
  private ready(r: CloudMachineRow): boolean {
    if (!r.serverId || !this.deps.hub.isConnected(r.serverId)) return false;
    const since = this.startRequestedAt.get(r.id);
    if (since === undefined) return true;
    const st = this.deps.db
      .select({ at: serverState.metricsAt })
      .from(serverState)
      .where(eq(serverState.serverId, r.serverId))
      .get();
    return st?.at !== null && st?.at !== undefined && st.at >= since;
  }

  private resolveWaiters(id: string, ok: boolean): void {
    const list = this.waiters.get(id);
    if (!list) return;
    this.waiters.delete(id);
    for (const w of list) w.fn(ok);
  }

  /** Waiters whose VM did not come back in CLOUD_START_TIMEOUT_MINUTES give up. */
  private expireWaiters(now: number): void {
    for (const [id, list] of [...this.waiters]) {
      const keep = list.filter((w) => now - w.at <= START_TIMEOUT_MS);
      for (const w of list) if (!keep.includes(w)) w.fn(false);
      if (keep.length > 0) this.waiters.set(id, keep);
      else this.waiters.delete(id);
    }
  }

  // ---- tick -------------------------------------------------------------------------

  /** Scheduler job: runs the state machine in the background (never overlaps). */
  tick(): void {
    if (!this.active) return;
    this.kick();
  }

  private kick(): void {
    if (!this.active) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    const run = async (): Promise<void> => {
      // `ticking` is set before the first step runs: a kick from inside a step's
      // synchronous part (a listener) must not start a second tick next to this one.
      await Promise.resolve();
      do {
        this.again = false;
        await this.runTick();
      } while (this.again && this.active);
    };
    this.ticking = run().finally(() => {
      this.ticking = null;
    });
    this.track(this.ticking);
  }

  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  private track<T>(p: Promise<T>): void {
    const tracked = p.catch((err: unknown) => {
      this.deps.log.error(
        { err: err instanceof Error ? { name: err.name } : 'error' },
        'cloud task failed',
      );
    });
    this.background.add(tracked);
    void tracked.finally(() => this.background.delete(tracked));
  }

  private async runTick(): Promise<void> {
    // Credentials once per tick and provider (decrypting is not free).
    const creds = new Map<CloudProvider, unknown>();
    const credsFor = (p: CloudProvider): unknown => {
      if (!creds.has(p)) {
        const c = this.driver(p).credentials();
        creds.set(p, c.kind === 'ok' ? c.value : null);
      }
      return creds.get(p) ?? null;
    };
    for (const { id } of this.rows()) {
      if (!this.active) return;
      // Fresh row: an earlier step awaited, a request may have changed this one.
      const r = this.row(id);
      if (!r) continue;
      const st = this.stateOf(r);
      try {
        await this.step(r, credsFor(this.providerOf(r)));
      } catch (err) {
        this.onStepError(id, st, err);
      }
    }
    // Usage up to now, also without state changes.
    const now = this.deps.now();
    for (const r of this.rows()) {
      if (r.vmPowered && now - r.updatedAt >= 60_000) this.patch(r.id, {});
    }
    for (const p of CLOUD_PROVIDERS) this.credentialsAlert(p, credsFor(p) === null);
    this.expireWaiters(now);
    this.budgetAlerts();
    this.enforce(now);
  }

  /** Without readable credentials no VM can be put to sleep or deleted: say so. */
  private credentialsAlert(p: CloudProvider, missing: boolean): void {
    const key = p === 'azure' ? CREDENTIALS_ALERT : `${CREDENTIALS_ALERT}:${p}`;
    const stuck =
      missing &&
      this.rows().some(
        (r) => this.providerOf(r) === p && (r.vmPowered || this.stateOf(r) === 'deleting'),
      );
    const active = this.deps.alerts.active(key) !== null;
    if (!stuck) {
      if (active) this.deps.alerts.resolve(key);
      return;
    }
    if (active) return;
    const title =
      p === 'azure'
        ? 'Azure-Zugang nicht lesbar'
        : `Zugang zu ${CLOUD_PROVIDER_LABELS[p]} nicht lesbar`;
    this.deps.alerts.raise(
      key,
      'crit',
      title,
      `${UNREADABLE}. Bis dahin kann die Zentrale Cloud-Server weder schlafen legen noch löschen, laufende VMs kosten weiter.`,
      null,
      'system',
    );
  }

  /** `st`: the state the failed step started in. */
  private onStepError(id: string, st: CloudMachineState, err: unknown): void {
    const r = this.row(id);
    if (!r) return;
    const p = this.providerOf(r);
    const text: CloudErrorText = err instanceof CloudError ? err.text : unexpectedText(p);
    const transient = err instanceof CloudError ? err.transient : false;
    if (
      text === 'Zugangsdaten ungültig' ||
      text === 'Keine Berechtigung in der Ressourcengruppe' ||
      text === 'Keine Berechtigung beim Anbieter'
    ) {
      this.driver(p).markError(text);
    }
    this.deps.log.info({ machineId: id, state: st, error: text }, 'cloud step failed');
    // A stop or delete from meanwhile wins; a failed machine keeps its first error.
    if (this.stateOf(r) !== st || st === 'failed') return;
    if (transient) {
      this.patch(id, { stateText: `${CLOUD_MACHINE_STATE_TEXT[st]} (${text})` }, st);
      return;
    }
    if (st === 'creating') this.fail(r, text);
    else if (st === 'deleting' && text === 'Löschen beim Anbieter hängt fest') {
      // Gave up after many tries: crit alert, the admin checks the console and deletes again.
      this.fail(r, text);
    } else if (st === 'starting') {
      // The start POST was refused (4xx): the VM stays off. A failure after it: the VM
      // may run, so it is put to sleep again.
      const started = this.startIssued.has(id);
      const next = started ? 'stopping' : 'deallocated';
      const done = this.setState(
        id,
        next,
        {
          error: text,
          stateText: `${CLOUD_MACHINE_STATE_TEXT[next]} (${text})`,
          ...(started ? {} : { vmPowered: false }),
        },
        'starting',
      );
      if (!done) return;
      this.startIssued.delete(id);
      this.resolveWaiters(id, false);
    } else {
      this.patch(id, { error: text, stateText: `${CLOUD_MACHINE_STATE_TEXT[st]} (${text})` }, st);
    }
  }

  /** Compare-and-set to failed (from the state of `r`); false if it changed meanwhile. */
  private fail(r: CloudMachineRow, text: CloudErrorText): boolean {
    const st = this.stateOf(r);
    const done = this.setState(
      r.id,
      'failed',
      { error: text, idleSince: null, stateText: FAIL_TEXT[st] },
      st,
    );
    if (!done) return false;
    this.startIssued.delete(r.id);
    this.wantStart.delete(r.id);
    this.offlineSince.delete(r.id);
    this.resolveWaiters(r.id, false);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'cloud.machine_failed',
      target: r.id,
      details: { name: r.name, state: st, error: text },
    });
    const next = r.serverId
      ? 'Auf der Seite Cloud neu starten oder löschen'
      : 'Auf der Seite Cloud löschen und neu bestellen';
    this.deps.alerts.raise(
      `cloud:${r.id}:failed`,
      'crit',
      `Cloud-Server ${r.name}: ${text}`,
      `${FAIL_TEXT[st]}. ${next}.`,
      r.serverId,
      'system',
    );
    return true;
  }

  /** `r` is fresh: read right before the step, nothing awaited yet. */
  private async step(r: CloudMachineRow, creds: unknown): Promise<void> {
    const st = this.stateOf(r);
    const now = this.deps.now();
    const d = this.driverOf(r);
    switch (st) {
      case 'creating':
        if (now - r.stateChangedAt > INSTALL_TIMEOUT_MS) {
          this.fail(r, 'Zeitüberschreitung');
          return;
        }
        if (creds === null) {
          this.fail(r, UNREADABLE);
          return;
        }
        return this.provision(r, creds, d);
      case 'installing':
        return this.install(r, creds, d);
      case 'running':
        return this.running(r, creds, d);
      case 'stopping':
        if (this.stopJobs.has(r.id)) return;
        if (creds === null) return this.waitForCredentials(r);
        return this.stopping(r, creds, d);
      case 'starting':
        if (now - r.stateChangedAt > START_TIMEOUT_MS) {
          if (this.fail(r, 'Agent hat sich nicht gemeldet') && creds !== null) {
            await d.stop(creds, this.ref(r)).catch(() => undefined);
          }
          return;
        }
        if (creds === null) {
          this.fail(r, UNREADABLE);
          return;
        }
        return this.starting(r, creds, d);
      case 'deleting':
        if (creds === null) return this.waitForCredentials(r);
        return this.deleting(r, creds, d);
      case 'deallocated': {
        if (creds === null) return;
        if (r.vmPowered) await this.powerOff(r, creds, d);
        const fresh = this.still(r.id, 'deallocated');
        if (fresh?.serverId) await this.syncNsg(fresh, creds, d);
        return;
      }
      case 'failed':
        if (!r.vmPowered) return;
        if (creds === null) return this.waitForCredentials(r);
        return this.powerOff(r, creds, d);
    }
  }

  /** Stopping/deleting wait for readable credentials (the credentials alert says so). */
  private waitForCredentials(r: CloudMachineRow): void {
    const st = this.stateOf(r);
    if (st === 'failed') return; // keeps its error text
    const stateText = `${CLOUD_MACHINE_STATE_TEXT[st]} (${UNREADABLE})`;
    if (r.stateText !== stateText) this.patch(r.id, { stateText }, st);
  }

  /**
   * The machine is off (deallocated/failed) but its VM may still be powered: ask the
   * provider, and stop again until it reports off (or gone).
   */
  private async powerOff(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const st = this.stateOf(r);
    const m = this.ref(r);
    const ps = await d.power(creds, m);
    if (ps === 'off' || ps === null) {
      this.patch(r.id, { vmPowered: false });
      return;
    }
    if (ps === 'stopping' || !this.still(r.id, st)) return;
    await d.stop(creds, m);
  }

  private async provision(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const step = await d.provision(creds, this.ref(r));
    const fresh = this.still(r.id, 'creating');
    if (!fresh) return;
    switch (step.kind) {
      case 'failed':
        this.fail(fresh, unexpectedText(d.provider));
        return;
      case 'wait':
        return;
      case 'run':
        if (this.patch(r.id, { stateText: step.text }, 'creating')) await step.run();
        return;
      case 'create':
        return this.putVm(fresh, creds, d);
      case 'ready': {
        // The VM exists and runs (also if its create answered with a transient error).
        const done = this.setState(
          r.id,
          'installing',
          {
            publicIp: step.publicIp,
            vmPowered: true,
            stateText: 'Docker, Tailscale und Agent werden installiert',
          },
          'creating',
        );
        if (done) this.appliedNsg.set(r.id, '[]');
        return;
      }
    }
  }

  private async putVm(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const key = this.store.tailscaleKey();
    if (key.kind === 'unreadable') {
      this.fail(r, UNREADABLE);
      return;
    }
    if (key.kind === 'missing') {
      this.patch(r.id, { stateText: 'Wartet auf den Tailscale-Auth-Key' }, 'creating');
      return;
    }
    const hub = this.deps.onboarding.hub();
    if (!hub) {
      this.patch(r.id, { stateText: 'Wartet auf HZ_BASE_URL' }, 'creating');
      return;
    }
    if (r.onboardingId) this.deps.onboarding.cancel(r.onboardingId);
    let code: string;
    let onboardingId: string;
    try {
      const o = this.deps.onboarding.create(r.name, `${d.label} ${r.region}`, {
        ttlMs: INSTALL_TIMEOUT_MS,
      });
      code = o.code;
      onboardingId = o.id;
    } catch (err) {
      if (err instanceof OnboardingError) {
        this.patch(
          r.id,
          { onboardingId: null, stateText: 'Wartet auf einen freien Einrichtungscode' },
          'creating',
        );
        return;
      }
      throw err;
    }
    // From the create on the VM may run: billed until the provider reports it off or gone.
    const set = this.patch(
      r.id,
      { onboardingId, vmPowered: true, stateText: 'Server wird bestellt' },
      'creating',
    );
    if (!set) {
      this.deps.onboarding.cancel(onboardingId);
      return;
    }
    const userData = renderCloudInit({
      name: r.name,
      tailscaleAuthKey: key.value,
      hubOrigin: hub.origin,
      code,
      blockMetadata: d.provider !== 'azure',
    });
    try {
      await d.createVm(creds, this.ref(set), { userData });
    } catch (err) {
      // Timeout, network, 5xx: the VM may exist; the code stays and the next tick
      // asks the provider. A definite refusal (4xx) created nothing: the code goes.
      if (!(err instanceof CloudError && err.transient)) {
        this.deps.onboarding.cancel(onboardingId);
        this.patch(r.id, { onboardingId: null, vmPowered: false });
      }
      throw err;
    }
  }

  private async install(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const now = this.deps.now();
    const status = r.onboardingId ? this.deps.onboarding.status(r.onboardingId) : null;
    if (
      status?.state === 'connected' &&
      status.serverId &&
      this.deps.hub.isConnected(status.serverId)
    ) {
      const serverId = status.serverId;
      const next = this.setState(
        r.id,
        'running',
        { serverId, onboardingId: null, idleSince: null },
        'installing',
      );
      if (!next) return;
      this.deps.servers.update(serverId, { network: 'cloud' });
      writeAudit(this.deps.db, now, {
        actor: 'system',
        action: 'cloud.machine_ready',
        target: r.id,
        details: { name: r.name, serverId },
      });
      this.deps.alerts.resolve(`cloud:${r.id}:failed`);
      await this.running(next, creds, d);
      return;
    }
    if (!status || status.state === 'expired' || now - r.stateChangedAt > INSTALL_TIMEOUT_MS) {
      // A VM without agent only costs money (retried while failed).
      if (this.fail(r, 'Agent hat sich nicht gemeldet') && creds !== null) {
        await d.stop(creds, this.ref(r)).catch(() => undefined);
      }
    }
  }

  private async running(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    if (!r.serverId) return;
    if (this.deps.hub.isConnected(r.serverId)) {
      this.offlineSince.delete(r.id);
      if (r.pendingGameJson !== null) this.createPendingGame(r, r.serverId);
    } else if (await this.agentGone(r, r.serverId, creds, d)) return;
    if (creds !== null) await this.syncNsg(r, creds, d);
    const fresh = this.still(r.id, 'running');
    if (!fresh) return;
    if (this.ready(fresh)) {
      this.startRequestedAt.delete(fresh.id);
      this.resolveWaiters(fresh.id, true);
    }
    if (creds !== null) await this.idleCheck(fresh, creds, d);
  }

  /**
   * The agent of a running VM is gone (crash, Tailscale down): after
   * CLOUD_START_TIMEOUT_MINUTES the VM is put to sleep anyway, nobody can use it.
   * True if the machine was put to sleep.
   */
  private async agentGone(
    r: CloudMachineRow,
    serverId: string,
    creds: unknown,
    d: CloudDriver,
  ): Promise<boolean> {
    const now = this.deps.now();
    let since = this.offlineSince.get(r.id);
    if (since === undefined) {
      since = this.deps.hub.disconnectedAt(serverId) ?? now;
      this.offlineSince.set(r.id, since);
    }
    if (now - since <= START_TIMEOUT_MS || creds === null) return false;
    if (!this.setState(r.id, 'stopping', { idleSince: null }, 'running')) return true;
    this.offlineSince.delete(r.id);
    writeAudit(this.deps.db, now, {
      actor: 'system',
      action: 'cloud.machine_agent_lost',
      target: r.id,
      details: { name: r.name, minutes: CLOUD_START_TIMEOUT_MINUTES },
    });
    this.deps.alerts.raise(
      `cloud:${r.id}:agent`,
      'warn',
      `Cloud-Server ${r.name} ohne Agent schlafen gelegt`,
      `Der Agent hat sich seit ${CLOUD_START_TIMEOUT_MINUTES} Min nicht gemeldet. Die VM wird freigegeben, damit sie nichts kostet; auf der Seite Cloud neu starten.`,
      serverId,
      'system',
    );
    await d.stop(creds, this.ref(r));
    return true;
  }

  private createPendingGame(r: CloudMachineRow, serverId: string): void {
    const pending = this.pendingOf(r);
    if (!pending) {
      this.patch(r.id, { pendingGameJson: null });
      return;
    }
    try {
      const game = this.deps.games.create({
        ...pending,
        serverId,
        externalAddress: pending.externalAddress || (r.publicIp ?? ''),
      });
      writeAudit(this.deps.db, this.deps.now(), {
        actor: 'system',
        action: 'game.created',
        target: game.id,
        details: {
          name: game.name,
          templateId: game.templateId,
          serverId,
          ports: game.ports,
          keys: Object.keys(pending.values).sort(),
          via: 'cloud',
        },
      });
      this.patch(r.id, { pendingGameJson: null });
    } catch (err) {
      const e = err instanceof HttpError ? err : null;
      if (e && (e.code === 'agent_offline' || e.code === 'busy')) return;
      this.patch(r.id, { pendingGameJson: null });
      this.deps.alerts.raise(
        `cloud:${r.id}:game`,
        'warn',
        `Gameserver ${pending.name} konnte auf ${r.name} nicht angelegt werden`,
        `${e?.userMessage ?? 'Bitte im Gameserver-Formular neu anlegen'}.`,
        serverId,
        'game',
      );
    }
  }

  /**
   * Firewall = exactly the public game ports of the games on the server. M33: at the
   * extra providers (which always have an address) "no public IP" keeps it closed.
   */
  private async syncNsg(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    if (!r.serverId) return;
    const closed = d.provider !== 'azure' && !r.publicIpEnabled;
    const rules = closed ? [] : nsgRules(this.deps.games.publicPortsOn(r.serverId));
    const key = JSON.stringify(rules);
    if (this.appliedNsg.get(r.id) === key) return;
    await d.firewall(creds, this.ref(r), rules);
    this.appliedNsg.set(r.id, key);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'cloud.nsg_updated',
      target: r.id,
      details: { name: r.name, ports: rules.map((p) => `${p.proto}/${p.port}`) },
    });
  }

  private idleNow(r: CloudMachineRow): boolean {
    if (!r.serverId || !this.deps.hub.isConnected(r.serverId)) return false;
    if (r.pendingGameJson !== null || this.waiters.has(r.id)) return false;
    const g = this.deps.games;
    return g.gameIdsOn(r.serverId).every((id) => {
      if (g.isBusy(id) || g.waitsForCloud(id)) return false;
      if (g.row(id)?.phase === 'failed') return true;
      return g.summary(id)?.status === 'off';
    });
  }

  private async idleCheck(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    if (r.idleMinutes <= 0 || !this.idleNow(r)) {
      if (r.idleSince !== null) this.patch(r.id, { idleSince: null }, 'running');
      return;
    }
    const now = this.deps.now();
    if (r.idleSince === null) {
      this.patch(r.id, { idleSince: now }, 'running');
      return;
    }
    if (now - r.idleSince < r.idleMinutes * 60_000) return;
    if (!this.setState(r.id, 'stopping', { idleSince: null }, 'running')) return;
    writeAudit(this.deps.db, now, {
      actor: 'system',
      action: 'cloud.machine_idle_stop',
      target: r.id,
      details: { name: r.name, idleMinutes: r.idleMinutes },
    });
    const costNote = CLOUD_BILLED_WHILE_OFF[d.provider]
      ? `${d.label} berechnet ihn auch ausgeschaltet weiter; nur Löschen spart Geld.`
      : 'Es fallen nur Speicherkosten an;';
    this.deps.alerts.log(
      `cloud:${r.id}:sleep`,
      'info',
      `Cloud-Server ${r.name} schläft`,
      CLOUD_BILLED_WHILE_OFF[d.provider]
        ? `Seit ${r.idleMinutes} Min spielt niemand. ${costNote} Ein Start eines Spiels weckt ihn.`
        : `Seit ${r.idleMinutes} Min spielt niemand. ${costNote} ein Start eines Spiels weckt ihn.`,
      r.serverId,
      'system',
    );
    await d.stop(creds, this.ref(r));
  }

  private async stopping(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const m = this.ref(r);
    const ps = await d.power(creds, m);
    if (ps === 'off' || ps === null) {
      this.patch(r.id, { vmPowered: false });
      const fresh = this.still(r.id, 'stopping');
      if (!fresh) return;
      this.startIssued.delete(r.id);
      if (this.wantStart.has(r.id)) {
        if (this.setState(r.id, 'starting', {}, 'stopping')) this.wantStart.delete(r.id);
        return;
      }
      if (this.setState(r.id, 'deallocated', {}, 'stopping')) await this.syncNsg(fresh, creds, d);
      return;
    }
    if (ps === 'stopping' || !this.still(r.id, 'stopping')) return;
    await d.stop(creds, m);
  }

  private async starting(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const now = this.deps.now();
    const m = this.ref(r);
    if (!this.startIssued.has(r.id)) {
      this.startRequestedAt.set(r.id, this.startRequestedAt.get(r.id) ?? now);
      // Billed from the start request on (a timed-out POST may have started it).
      if (!this.patch(r.id, { vmPowered: true, stateText: 'VM startet' }, 'starting')) return;
      await d.start(creds, m);
      if (this.still(r.id, 'starting')) this.startIssued.add(r.id);
      return;
    }
    const ps = await d.power(creds, m);
    const fresh = this.still(r.id, 'starting');
    if (!fresh || ps !== 'running') return;
    if (!fresh.serverId || !this.deps.hub.isConnected(fresh.serverId)) {
      if (fresh.stateText !== 'Wartet auf den Agent') {
        this.patch(r.id, { stateText: 'Wartet auf den Agent' }, 'starting');
      }
      return;
    }
    if (!this.ready(fresh)) return;
    if (!this.setState(r.id, 'running', { idleSince: null }, 'starting')) return;
    this.startIssued.delete(r.id);
    this.startRequestedAt.delete(r.id);
    this.offlineSince.delete(r.id);
    this.deps.alerts.resolve(`cloud:${r.id}:failed`);
    this.deps.alerts.resolve(`cloud:${r.id}:agent`);
    this.resolveWaiters(r.id, true);
  }

  private async deleting(r: CloudMachineRow, creds: unknown, d: CloudDriver): Promise<void> {
    const step = await d.deleteStep(creds, this.ref(r));
    if (step.kind === 'gone') {
      this.patch(r.id, { vmPowered: false });
      const fresh = this.still(r.id, 'deleting');
      if (fresh) this.finishDelete(fresh);
      return;
    }
    // The VM is gone: nothing runs any more.
    if (step.vmGone) this.patch(r.id, { vmPowered: false });
    const stateText = `${CLOUD_MACHINE_STATE_TEXT.deleting}: ${step.text}`;
    if (!this.patch(r.id, { stateText }, 'deleting')) return;
    if (step.kind === 'run') await step.run();
  }

  private finishDelete(r: CloudMachineRow): void {
    const serverId = r.serverId;
    if (serverId) {
      // Same as DELETE /api/servers/:id: token revoked, connection closed, row removed.
      this.deps.tokens.revoke(serverId);
      this.deps.hub.disconnect(serverId, 'deleted');
      this.deps.hub.forget(serverId);
      this.deps.alerts.resolveAllForServer(serverId);
      this.deps.servers.delete(serverId);
    }
    this.deps.alerts.resolveAllWithPrefix(`cloud:${r.id}:`);
    // The budget keeps this month's cost of the machine after the row is gone.
    const now = this.deps.now();
    this.budgetStore.addSpent(monthKey(now), this.providerOf(r), this.usageOf(r, now).eur);
    this.deps.db.delete(cloudMachines).where(eq(cloudMachines.id, r.id)).run();
    this.meta.remove(r.id);
    this.appliedNsg.delete(r.id);
    this.offlineSince.delete(r.id);
    this.startIssued.delete(r.id);
    this.startRequestedAt.delete(r.id);
    this.resolveWaiters(r.id, false);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'cloud.machine_deleted',
      target: r.id,
      details: { name: r.name, serverId },
    });
  }

  // ---- M33: hard stop and auto-off -------------------------------------------------

  /**
   * Puts a running machine to sleep from the tick (games first, then the provider stop),
   * like the admin stop. A game in setup, backup or move: next tick.
   */
  private systemStop(
    r: CloudMachineRow,
    action: string,
    details: Record<string, unknown>,
  ): boolean {
    if (
      r.serverId !== null &&
      this.deps.games.gameIdsOn(r.serverId).some((g) => this.deps.games.isBusy(g))
    ) {
      return false;
    }
    if (!this.setState(r.id, 'stopping', { idleSince: null }, 'running')) return false;
    this.wantStart.delete(r.id);
    this.resolveWaiters(r.id, false);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action,
      target: r.id,
      details: { name: r.name, ...details },
    });
    if (r.serverId) {
      const serverId = r.serverId;
      this.stopJobs.add(r.id);
      this.track(
        this.stopGames(serverId).finally(() => {
          this.stopJobs.delete(r.id);
          this.kick();
        }),
      );
    }
    return true;
  }

  private enforce(now: number): void {
    const budget = this.budget();
    const month = monthKey(now);
    const w = localTime(now);
    const day = `${w.year}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
    for (const r of this.rows()) {
      const st = this.stateOf(r);
      const meta = this.meta.get(r.id);
      const p = this.providerOf(r);
      // Hard stop at 100 %: sleep, never delete. Started with override: left alone.
      // Machines still creating/installing are stopped once they reach running (an
      // order over budget needed the override anyway, so these are exempt or older).
      if (
        budget.state === 'over' &&
        budget.hardStop &&
        st === 'running' &&
        meta.budgetExemptMonth !== month
      ) {
        if (
          this.systemStop(r, 'cloud.machine_budget_stop', {
            monthEur: budget.monthEur,
            limitEur: budget.limitEur,
          })
        ) {
          this.deps.alerts.log(
            `cloud:${r.id}:budget`,
            'info',
            `Cloud-Server ${r.name} wegen Budget schlafen gelegt`,
            CLOUD_BILLED_WHILE_OFF[p]
              ? `Das Cloud-Budget von ${formatEur(budget.limitEur)} ist aufgebraucht. Achtung: ${CLOUD_PROVIDER_LABELS[p]} berechnet ihn auch ausgeschaltet weiter, nur Löschen spart Geld. Starten nur mit Bestätigung auf der Seite Cloud.`
              : `Das Cloud-Budget von ${formatEur(budget.limitEur)} ist aufgebraucht. Er wird nicht gelöscht; starten nur mit Bestätigung auf der Seite Cloud.`,
            r.serverId,
            'system',
          );
        }
        continue;
      }
      // Daily auto-off (HZ_TIMEZONE), once per day; a later start that day stays on.
      if (meta.offAt === null || meta.lastAutoOffDay === day) continue;
      if (meta.offDays.length > 0 && !meta.offDays.includes(isoWeekday(w.weekday))) continue;
      const [hh, mm] = meta.offAt.split(':').map(Number);
      const at = fromLocal(w.year, w.month, w.day, hh ?? 0, mm ?? 0);
      if (now < at) continue;
      if (now - at > AUTO_OFF_WINDOW_MS || st !== 'running') {
        this.meta.patch(r.id, { lastAutoOffDay: day });
        continue;
      }
      if (this.systemStop(r, 'cloud.machine_auto_off', { offAt: meta.offAt })) {
        this.meta.patch(r.id, { lastAutoOffDay: day });
        this.deps.alerts.log(
          `cloud:${r.id}:sleep`,
          'info',
          `Cloud-Server ${r.name} schläft (Zeitplan)`,
          `Automatisch ausgeschaltet um ${meta.offAt}. Ein Start eines Spiels weckt ihn.`,
          r.serverId,
          'system',
        );
      }
    }
  }

  private budgetAlerts(): void {
    if (this.rows().length === 0 && !this.deps.alerts.active(BUDGET_ALERT)) return;
    const b = this.budget();
    const month = monthKey(this.deps.now());
    const body = `${formatEur(b.monthEur)} von ${formatEur(b.limitEur)} im Monat ${month} (Schätzung).`;
    if (b.state === 'over') {
      this.deps.alerts.raise(
        BUDGET_ALERT,
        'crit',
        'Cloud-Budget aufgebraucht',
        b.hardStop
          ? `${body} Keine neuen Bestellungen, laufende Cloud-Server werden schlafen gelegt (nicht gelöscht). Starten nur mit Bestätigung.`
          : `${body} Automatische Starts sind gesperrt.`,
        null,
        'system',
      );
    } else if (b.state === 'warn') {
      this.deps.alerts.raise(
        BUDGET_ALERT,
        'warn',
        `Cloud-Budget zu ${CLOUD_BUDGET_WARN_PERCENT} % verbraucht`,
        body,
        null,
        'system',
      );
    } else if (this.deps.alerts.active(BUDGET_ALERT)) {
      this.deps.alerts.resolve(BUDGET_ALERT, { title: 'Cloud-Budget wieder im Rahmen', body });
    }
  }

  /** M33: total budget; lifting a reached limit needs step-up (route: liftsLimit). */
  updateBudget(req: CloudBudgetUpdateRequest): CloudBudget {
    this.budgetStore.set({
      ...(req.limitEur !== undefined ? { limitEur: req.limitEur } : {}),
      ...(req.hardStop !== undefined ? { hardStop: req.hardStop } : {}),
    });
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action: 'cloud.budget_updated',
      target: 'budget',
      details: { ...req },
    });
    this.budgetAlerts();
    return this.budget();
  }

  /** Whether a budget change lifts a reached limit (raising it, or switching the stop off). */
  liftsLimit(req: { limitEur?: number | undefined; hardStop?: boolean | undefined }): boolean {
    const b = this.budget();
    if (b.state !== 'over') return false;
    return (req.limitEur !== undefined && req.limitEur > b.limitEur) || req.hardStop === false;
  }
}

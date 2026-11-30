import {
  CLOUD_MAX_EUR_PER_HOUR,
  CLOUD_MAX_RAM_GB,
  CLOUD_MAX_VCPUS,
  CLOUD_PROVIDER_HOSTS,
  CLOUD_PROVIDER_LABELS,
  CLOUD_STATIC_SIZES,
  cloudSizeIdSchema,
  type CloudErrorText,
  type CloudExtraProvider,
} from '@hz/shared';
import type { Clock } from '../../clock.js';
import type { AzureFetch, NsgRule } from '../azure.js';
import type {
  CloudDriver,
  CreateSpec,
  DeleteStep,
  MachineRef,
  Power,
  ProvisionStep,
  Readable,
  SizeOffer,
} from '../driver.js';
import { CloudError } from '../errors.js';
import { ProviderHttp, UNEXPECTED, type ErrorMapper, type RawResponse } from '../http.js';
import type { ProviderAccountStore, ProviderCredentials } from './store.js';

export const CATALOG_CACHE_MS = 24 * 60 * 60_000;
export const CATALOG_RETRY_MS = 10 * 60_000;
/** A graceful shutdown that did not finish after this long gets a hard power-off. */
export const SOFT_STOP_MS = 2 * 60_000;

export interface Catalog {
  sizes: SizeOffer[];
  /** When the live list was fetched (null: static table). */
  fetchedAt: number | null;
}

export interface ProviderDriverDeps {
  store: ProviderAccountStore;
  fetch: AzureFetch;
  now: Clock;
  timeoutMs?: number;
}

/** Resource names at the provider (from the validated machine name only). */
export function resName(m: MachineRef): string {
  if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(m.name)) throw new CloudError(UNEXPECTED);
  return `hz-${m.name}`;
}

/**
 * Per-machine tag/label set at create time on every resource (M33 review). Resources are
 * only ever adopted or deleted when they carry it: a foreign resource with the same name
 * is never touched. Value: `hz-m-<machine id>-0` (letters, digits, '-' and '_'; starts
 * and ends with a letter or digit, as Hetzner label values must).
 */
export const MACHINE_LABEL = 'hz-machine';
export function machineTag(m: Pick<MachineRef, 'id'>): string {
  if (!/^[A-Za-z0-9_-]{8,48}$/.test(m.id)) throw new CloudError(UNEXPECTED);
  return `hz-m-${m.id}-0`;
}

/** Keeps a size from a live list only if it is sane (no giant from a typo or a bad answer). */
export function saneOffer(o: SizeOffer): boolean {
  return (
    cloudSizeIdSchema.safeParse(o.size).success &&
    Number.isFinite(o.computeEurPerHour) &&
    o.computeEurPerHour >= 0 &&
    o.computeEurPerHour <= CLOUD_MAX_EUR_PER_HOUR &&
    o.vcpus >= 1 &&
    o.vcpus <= CLOUD_MAX_VCPUS &&
    o.ramGb >= 1 &&
    o.ramGb <= CLOUD_MAX_RAM_GB
  );
}

export function staticOffers(provider: CloudExtraProvider): SizeOffer[] {
  return CLOUD_STATIC_SIZES[provider].map((s) => ({
    size: s.size,
    vcpus: s.vcpus,
    ramGb: s.ramGb,
    freeTier: s.freeTier,
    shared: s.shared,
    computeEurPerHour: s.eurPerHour,
    monthCapEur: s.monthCapEur,
    source: 'estimate' as const,
  }));
}

/** Common parts of the extra providers: store, HTTP with the host list, catalog cache. */
export abstract class ProviderDriver implements CloudDriver<ProviderCredentials> {
  abstract readonly provider: CloudExtraProvider;
  protected readonly http: ProviderHttp;
  private readonly catalogs = new Map<string, { at: number; live: SizeOffer[] | null }>();
  /** Graceful stop sent at (machine id). */
  protected readonly softStopAt = new Map<string, number>();

  constructor(protected readonly deps: ProviderDriverDeps) {
    this.http = new ProviderHttp({
      fetch: deps.fetch,
      hosts: CLOUD_PROVIDER_HOSTS[deps.store.provider],
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    });
  }

  get label(): string {
    return CLOUD_PROVIDER_LABELS[this.provider];
  }

  get store(): ProviderAccountStore {
    return this.deps.store;
  }

  credentials(): Readable<ProviderCredentials> {
    return this.deps.store.credentials();
  }

  dropToken(): void {
    this.catalogs.clear();
  }

  markOk(): void {
    this.deps.store.markOk();
  }

  markError(text: CloudErrorText): void {
    this.deps.store.markError(text);
  }

  /** Account check: a cheap authenticated read. */
  abstract test(c: ProviderCredentials): Promise<void>;
  /** Live size list of a region, or null when the provider has no price API. */
  protected abstract liveSizes(
    c: ProviderCredentials | null,
    region: string,
  ): Promise<SizeOffer[] | null>;
  /** Errors of this provider's API. */
  protected abstract readonly mapError: ErrorMapper;

  abstract provision(c: ProviderCredentials, m: MachineRef): Promise<ProvisionStep>;
  abstract createVm(c: ProviderCredentials, m: MachineRef, spec: CreateSpec): Promise<void>;
  abstract power(c: ProviderCredentials, m: MachineRef): Promise<Power>;
  abstract start(c: ProviderCredentials, m: MachineRef): Promise<void>;
  abstract stop(c: ProviderCredentials, m: MachineRef): Promise<void>;
  abstract firewall(
    c: ProviderCredentials,
    m: MachineRef,
    rules: readonly NsgRule[],
  ): Promise<void>;
  abstract deleteStep(c: ProviderCredentials, m: MachineRef): Promise<DeleteStep>;

  /** Sizes of a region: live (cached 24 h, after a failure 10 min static), else static. */
  async catalog(c: ProviderCredentials | null, region: string): Promise<Catalog> {
    const now = this.deps.now();
    const hit = this.catalogs.get(region);
    if (hit && (hit.live ? now - hit.at < CATALOG_CACHE_MS : now - hit.at < CATALOG_RETRY_MS)) {
      return hit.live
        ? { sizes: hit.live, fetchedAt: hit.at }
        : { sizes: staticOffers(this.provider), fetchedAt: null };
    }
    let live: SizeOffer[] | null;
    try {
      live = await this.liveSizes(c, region);
      if (live)
        live = live.filter(saneOffer).sort((a, b) => a.computeEurPerHour - b.computeEurPerHour);
      if (live && live.length === 0) live = null;
    } catch {
      live = null;
    }
    this.catalogs.set(region, { at: now, live });
    return live
      ? { sizes: live, fetchedAt: now }
      : { sizes: staticOffers(this.provider), fetchedAt: null };
  }

  protected ok(res: RawResponse, allowed: number[] = [200, 201, 202, 204]): RawResponse {
    if (allowed.includes(res.status)) return res;
    throw this.mapError(res.status, res.body);
  }

  /**
   * Graceful stop first; still running after SOFT_STOP_MS: `hard`. While a graceful
   * stop is pending nothing is sent again (the service asks every 5 s).
   */
  protected async stopWith(
    m: MachineRef,
    soft: () => Promise<void>,
    hard: () => Promise<void>,
  ): Promise<void> {
    const now = this.deps.now();
    const at = this.softStopAt.get(m.id);
    if (at === undefined) {
      this.softStopAt.set(m.id, now);
      await soft();
      return;
    }
    if (now - at < SOFT_STOP_MS) return;
    this.softStopAt.delete(m.id);
    await hard();
  }

  /** A stopped or started machine: the next stop starts graceful again. */
  protected settled(m: MachineRef): void {
    this.softStopAt.delete(m.id);
  }
}

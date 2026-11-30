import type { CloudCost, CloudErrorText, CloudProvider } from '@hz/shared';
import type { NsgRule } from './azure.js';

/**
 * M33: what the cloud state machine (service.ts) needs from a provider. Azure (M22) and
 * every extra provider implement it; the service never talks HTTP itself. Long-running
 * operations are never awaited: the service polls from its tick.
 */

export type Readable<T> = { kind: 'ok'; value: T } | { kind: 'missing' } | { kind: 'unreadable' };

/** A machine as a driver sees it (validated row fields plus the provider's ids). */
export interface MachineRef {
  id: string;
  name: string;
  region: string;
  size: string;
  diskType: string;
  diskGb: number;
  publicIp: boolean;
  /** Provider ids saved earlier (server id, firewall id ...). */
  refs: Readonly<Record<string, string>>;
  /** Saves provider ids (merged into the machine's meta). */
  saveRefs(patch: Record<string, string | null>): void;
}

export type ProvisionStep =
  /** One resource is missing: the service shows `text`, then awaits `run`. */
  | { kind: 'run'; text: string; run: () => Promise<void> }
  /** Something is being created: ask again next tick. */
  | { kind: 'wait' }
  /** Everything around the VM exists, the VM does not: the service creates it. */
  | { kind: 'create' }
  /** The VM exists and runs. */
  | { kind: 'ready'; publicIp: string | null }
  | { kind: 'failed' };

export type DeleteStep =
  | { kind: 'run'; text: string; vmGone: boolean; run: () => Promise<void> }
  | { kind: 'wait'; text: string; vmGone: boolean }
  | { kind: 'gone' };

/**
 * running; starting / stopping (a transition the provider reports); off (stopped,
 * deallocated); other (e.g. Azure "stopped" that still bills: stop again); null = gone.
 */
export type Power = 'running' | 'starting' | 'stopping' | 'off' | 'other' | null;

export interface SizeOffer {
  size: string;
  vcpus: number;
  ramGb: number;
  freeTier: boolean;
  shared: boolean;
  computeEurPerHour: number;
  monthCapEur: number | null;
  source: CloudCost['source'];
}

export interface CreateSpec {
  /** The #cloud-config document (plain text, contains the Tailscale key: never log). */
  userData: string;
}

export interface CloudDriver<C = unknown> {
  readonly provider: CloudProvider;
  /** "Azure", "Hetzner Cloud": onboarding label and alert texts. */
  readonly label: string;
  credentials(): Readable<C>;
  /** Forget cached tokens (settings changed). */
  dropToken(): void;
  provision(c: C, m: MachineRef): Promise<ProvisionStep>;
  createVm(c: C, m: MachineRef, spec: CreateSpec): Promise<void>;
  power(c: C, m: MachineRef): Promise<Power>;
  start(c: C, m: MachineRef): Promise<void>;
  stop(c: C, m: MachineRef): Promise<void>;
  /** Inbound rules = exactly these game ports (never 22). */
  firewall(c: C, m: MachineRef, rules: readonly NsgRule[]): Promise<void>;
  deleteStep(c: C, m: MachineRef): Promise<DeleteStep>;
  /** Mark the account check as ok / failed (credentials errors from a step). */
  markOk(): void;
  markError(text: CloudErrorText): void;
}

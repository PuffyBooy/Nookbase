import type { RpcAction, RpcErrorCode, RpcParams } from '@hz/shared';
import type { HostExecMode, RunOptions, RunResult, Spawner } from '../exec.js';
import type { HostContext } from '../host.js';
import type { Logger } from '../log.js';
import type { StreamManager } from '../streams.js';
import type { WakeManager } from './game-wake.js';
import type { PtyManager } from './pty.js';
import type { TaskManager } from './task-exec.js';
import type { UpdateService } from '../update/service.js';
import type { WaitOptions } from '../update/replace.js';
import type { RelayManager } from './relay.js';
import type { PrinterManager } from '../printer/manager.js';

/** Thrown by actions; becomes rpc.result {ok:false, error:{code, message}}. */
export class ActionError extends Error {
  constructor(
    public readonly code: RpcErrorCode,
    message: string,
    /** false: a normal refusal (e.g. compose container on container.update), no `denied` event. */
    public readonly audit = true,
  ) {
    super(message);
    this.name = 'ActionError';
  }
}

export interface ActionContext {
  /** HZ_AGENT_NAME; system.reboot must be confirmed with exactly this name. */
  name: string;
  allowTerminal: boolean;
  homelabRoot: string;
  host: HostContext;
  /** HZ_AGENT_HOST_EXEC (stack.op on the host refuses 'none' up front). Missing = unknown. */
  hostExec?: HostExecMode;
  log: Logger;
  /** Schedules work after the rpc.result was sent (e.g. the reboot itself). */
  later: (fn: () => void, ms: number) => void;
  /** Output of streaming actions (rpc id = stream id). */
  streams: StreamManager;
  /** Runs a program inside the agent container (exec.ts runFile; injected for tests). */
  run: (file: string, args: readonly string[], opts?: RunOptions) => Promise<RunResult>;
  /** Docker socket path, for the docker CLI (DOCKER_HOST). */
  dockerSocket: string;
  /** Starts a program with streamed output (exec.ts spawnFile; injected for tests). */
  spawn: Spawner;
  /** HZ_AGENT_DATA (agent state, deploy keys). */
  dataDir: string;
  /** Pinned Trivy image for image.scan (config HZ_AGENT_TRIVY_IMAGE); default TRIVY_IMAGE_DEFAULT. */
  trivyImage?: string;
  /** Web console sessions (actions/pty.ts); only set when HZ_AGENT_ALLOW_TERMINAL=1. */
  pty?: PtyManager;
  /** HZ_AGENT_ALLOW_TASKS=1: task.exec may run host commands. Missing = off. */
  allowTasks?: boolean;
  /** Scheduled commands (actions/task-exec.ts); only set when HZ_AGENT_ALLOW_TASKS=1. */
  tasks?: TaskManager;
  /** Wake listeners of sleeping games (game.wake.*); set by index.ts. */
  wake?: WakeManager;
  /** M16: systemd units system.service may control (HZ_AGENT_SERVICES, already filtered). */
  services?: readonly string[];
  /** M17: image updates (update.*); set by index.ts when Docker is available. */
  updates?: UpdateService;
  /** M24 stack.apply health gate (tests only; default: M17's 3 min / 30 s). */
  stackGate?: WaitOptions;
  /** Game relay routes (relay.set); only set when HZ_AGENT_ALLOW_RELAY=1. */
  relay?: RelayManager;
  /** M30 printer sessions (printer.*); set by index.ts. */
  printers?: PrinterManager;
  /** M26: HZ_AGENT_ALLOW_SHARE=1, share.* may install the gateway node. Missing = off. */
  allowShare?: boolean;
  /**
   * 2026-11-30: switches the share capability from the Zentrale (share.allow). Missing in
   * tests and old setups: share.allow answers `fixed`.
   */
  setShareAllowed?: (allow: boolean) => Promise<{ share: boolean; fixed: boolean }>;
  /** M26: tag of this agent's image build (HZ_AGENT_IMAGE_VERSION), pins the gateway image. */
  imageVersion?: string;
  /** M28 HZ_AGENT_ALLOW_PUBLIC_PROXY=1: proxy.set may serve public routes. Missing = off. */
  allowPublicProxy?: boolean;
}

export type ActionHandler<A extends RpcAction> = (
  params: RpcParams<A>,
  ctx: ActionContext,
  rpcId: string,
) => Promise<unknown>;

export type ActionHandlers = { [A in RpcAction]: ActionHandler<A> };

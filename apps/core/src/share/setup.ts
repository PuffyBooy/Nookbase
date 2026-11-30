import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  SHARE_NODE_TAG,
  shareAllowDataSchema,
  type ShareAllowResponse,
  shareCoreUrlSchema,
  shareSetupErrorSchema,
  shareSetupStepIdSchema,
  shareSetupViewSchema,
  shareStatusDataSchema,
  tailnetIpSchema,
  type ShareSetupError,
  type ShareSetupState,
  type ShareSetupStepId,
  type ShareSetupView,
  type ShareStatusData,
} from '@hz/shared';
import type { AgentHub } from '../agents/hub.js';
import type { AlertService } from '../alerts/service.js';
import { RpcError } from '../agents/hub.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import type { TailscaleJoin } from '../servers/tailscale.js';
import { aclWarnings, mergeShareAcl, shareAclSnippet } from './acl.js';
import type { ShareService } from './service.js';

/**
 * M26 "Freunde-Zugang einrichten", Weg A (packages/shared/src/api/share-setup.ts): a
 * state machine with visible steps that sets up the share gateway as its own Tailscale
 * node with Funnel on one server, checks it and switches the gateway on. It resumes at
 * the failed step. Secrets (auth key, gateway token) are only held in memory for the one
 * call that needs them and never stored, logged or returned.
 */

const KEY = 'share.setup';
const STEPS = shareSetupStepIdSchema.options;
const INSTALL_TIMEOUT_MS = 11 * 60_000;
const KEY_EXPIRY_S = 15 * 60;
const PROBE_TRIES = 6;

const E = {
  oauth: 'Tailscale-Anbindung fehlt. Erst unter Einstellungen → Tailscale eintragen.',
  key: 'Tailscale hat den Auth-Key abgelehnt. Darf der OAuth-Client Keys für tag:homelab-share erzeugen?',
  tsDown: 'Tailscale nicht erreichbar',
  acl: 'Die ACL konnte nicht geändert werden. Bitte den Ausschnitt von Hand eintragen.',
  coreIp: 'Tailnet-Adresse der Zentrale nicht gefunden',
  offline: 'Server nicht verbunden',
  noShare: 'Der Agent erlaubt das Gateway nicht. Agent mit --share neu installieren.',
  install: 'Gateway-Container ließ sich nicht starten',
  hostFunnel: 'Funnel ist auf dem Server selbst an. Dort „tailscale funnel reset“ ausführen.',
  nodeOffline: 'Der Gateway-Knoten ist nicht online. Stimmt die ACL (tagOwners)?',
  funnel: 'Funnel ist für den Gateway-Knoten nicht an. Stimmt die ACL (nodeAttrs funnel)?',
  probe: 'Das Gateway antwortet nicht',
  interrupted: 'Unterbrochen (Neustart der Zentrale)',
  aclOpen:
    'Die Tailnet-Policy ist zu offen (src "*" oder Funnel für andere Geräte). Erst einschränken, dann weiter.',
} as const satisfies Record<string, ShareSetupError>;

const stepSchema = z.object({
  status: z.enum(['todo', 'running', 'done', 'waiting', 'failed']),
  error: shareSetupErrorSchema.nullable().catch(null),
});
const storedSchema = z.object({
  state: z.enum(['off', 'running', 'waiting', 'failed', 'active', 'removing']),
  serverId: z.string().nullable(),
  acl: z.enum(['auto', 'manual']).nullable(),
  coreUrl: z.string().nullable(),
  coreIp: z.string().nullable(),
  publicUrl: z.string().nullable(),
  /**
   * Tailnet IPs of the gateway node (kept away from every route but the gateway API).
   * Recorded as soon as the node exists and kept until the agent removed the stack.
   */
  nodeIps: z.array(z.string()).max(8),
  /** Last share.status hostFunnel (null: unknown). */
  hostFunnel: z.boolean().nullable().catch(null),
  /** Manual ACL: the admin said it is entered (resume), the acl step then checks the policy. */
  aclConfirmed: z.boolean().catch(false),
  steps: z.record(z.string(), stepSchema),
  updatedAt: z.number().nullable(),
});
type Stored = z.infer<typeof storedSchema>;

const fresh = (): Stored => ({
  state: 'off',
  serverId: null,
  acl: null,
  coreUrl: null,
  coreIp: null,
  publicUrl: null,
  nodeIps: [],
  hostFunnel: null,
  aclConfirmed: false,
  steps: Object.fromEntries(STEPS.map((s) => [s, { status: 'todo', error: null }])),
  updatedAt: null,
});

class StepFailed extends Error {
  constructor(readonly text: ShareSetupError) {
    super(text);
    this.name = 'StepFailed';
  }
}
/** The step waits for the admin (manual ACL). */
class StepWaiting extends Error {}

export interface ShareSetupDeps {
  db: Db;
  now: Clock;
  log: FastifyBaseLogger;
  tailscale: Pick<TailscaleJoin, 'configured' | 'mintTagged' | 'changePolicy' | 'readPolicy'> &
    Partial<Pick<TailscaleJoin, 'clientTag'>>;
  hub: Pick<AgentHub, 'call' | 'isConnected' | 'capabilities'> &
    Partial<Pick<AgentHub, 'setShareCapability'>>;
  servers: () => { id: string; name: string }[];
  shares: Pick<ShareService, 'newGatewayToken' | 'setGateway'>;
  /** Push and alert log for "Freunde-Zugang freigegeben/entzogen" (2026-11-30). */
  alerts?: Pick<AlertService, 'log'>;
  /** Tailnet IP of the core node (default: DNS of the core URL's host). */
  resolveCoreIp?: (host: string) => Promise<string | null>;
  /** Checks that the gateway answers at its public address (default: fetch). */
  probe?: (publicUrl: string) => Promise<boolean>;
  /** Waits between share.status polls (tests: no wait). */
  sleep?: (ms: number) => Promise<void>;
  statusTries?: number;
}

async function defaultCoreIp(host: string): Promise<string | null> {
  try {
    const r = await lookup(host, { family: 4 });
    return tailnetIpSchema.safeParse(r.address).success ? r.address : null;
  } catch {
    return null;
  }
}

/** The gateway answers an unknown path under /s/api with its own 404 JSON. */
async function defaultProbe(publicUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${publicUrl}/s/api/status`, {
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    return res.status === 404 && body?.error === 'not_found';
  } catch {
    return false;
  }
}

export class ShareSetupService {
  private running: Promise<void> | null = null;
  /** Minted for the next install, never stored. */
  private authKey: string | null = null;

  constructor(private readonly deps: ShareSetupDeps) {
    const s = this.stored();
    if (s.state === 'running' || s.state === 'removing') {
      for (const id of STEPS) {
        const st = s.steps[id];
        if (st?.status === 'running') s.steps[id] = { status: 'failed', error: E.interrupted };
      }
      s.state = 'failed';
      this.write(s);
    }
  }

  private stored(): Stored {
    const p = storedSchema.safeParse(readSetting(this.deps.db, KEY) ?? {});
    return p.success ? p.data : fresh();
  }

  private write(s: Stored): void {
    s.updatedAt = this.deps.now();
    writeSetting(this.deps.db, KEY, s, this.deps.now());
  }

  private audit(action: string, details?: Record<string, unknown>): void {
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'admin',
      action,
      target: null,
      ...(details ? { details } : {}),
    });
  }

  view(): ShareSetupView {
    const s = this.stored();
    const servers = this.deps.servers();
    const candidates = servers.map((sv) => {
      const connected = this.deps.hub.isConnected(sv.id);
      const share = this.deps.hub.capabilities(sv.id)?.share === true;
      return {
        serverId: sv.id,
        name: sv.name,
        ok: connected && share,
        reason: !connected ? ('offline' as const) : share ? null : ('no_share' as const),
      };
    });
    return shareSetupViewSchema.parse({
      mode: 'funnel',
      state: s.state,
      serverId: s.serverId,
      serverName: servers.find((x) => x.id === s.serverId)?.name ?? null,
      publicUrl: s.publicUrl,
      steps: STEPS.map((id) => ({
        id,
        status: s.steps[id]?.status ?? 'todo',
        error: s.steps[id]?.error ?? null,
      })),
      acl: s.acl,
      oauth: this.deps.tailscale.configured(),
      hostFunnel: s.hostFunnel,
      candidates,
      updatedAt: s.updatedAt === null ? null : new Date(s.updatedAt).toISOString(),
    });
  }

  /**
   * Tailnet IPs of the gateway node, in every state: from the first share.status after the
   * install until the agent removed the stack. The fence (fence.ts) blocks them.
   */
  gatewayNodeIps(): readonly string[] {
    return this.stored().nodeIps;
  }

  /** Remembers the node's IPs (added, never dropped while the node may exist) and hostFunnel. */
  private recordNode(st: ShareStatusData): void {
    const next = this.stored();
    next.nodeIps = [...new Set([...next.nodeIps, ...st.ips])].slice(-8);
    next.hostFunnel = st.hostFunnel;
    this.write(next);
  }

  private async coreIp(coreUrl: string): Promise<string> {
    const host = new URL(coreUrl).hostname;
    const ip = await (this.deps.resolveCoreIp ?? defaultCoreIp)(host);
    if (ip === null || isIP(ip) === 0) throw new StepFailed(E.coreIp);
    return ip;
  }

  /** Tag of the OAuth client: it must own tag:homelab-share to mint the gateway key. */
  private ownerTag(): string | undefined {
    return this.deps.tailscale.clientTag?.();
  }

  /** The ACL snippet for the preview, plus warnings when the policy can be read. */
  async aclPreview(
    coreUrl: string,
  ): Promise<{ snippet: string; coreIp: string; warnings: string[] }> {
    let ip: string;
    try {
      ip = await this.coreIp(this.stored().coreUrl ?? coreUrl);
    } catch {
      throw new HttpError(409, 'conflict', undefined, E.coreIp);
    }
    let warnings: string[];
    try {
      warnings = aclWarnings(await this.deps.tailscale.readPolicy());
    } catch {
      warnings = [];
    }
    return { snippet: shareAclSnippet(ip, this.ownerTag()), coreIp: ip, warnings };
  }

  isBusy(): boolean {
    return this.running !== null;
  }

  /** Starts the assistant on `serverId` (step-up in the route). Runs in the background. */
  start(serverId: string, acl: 'auto' | 'manual', coreUrl: string): ShareSetupView {
    if (this.running) throw new HttpError(409, 'busy');
    const cur = this.stored();
    if (cur.state === 'active') {
      throw new HttpError(409, 'conflict', undefined, 'Freunde-Zugang ist schon eingerichtet');
    }
    if (!shareCoreUrlSchema.safeParse(coreUrl).success) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Die Zentrale muss über https://<name>.ts.net laufen',
      );
    }
    if (!this.deps.servers().some((s) => s.id === serverId)) throw new HttpError(404, 'not_found');
    const s = fresh();
    // A node left over from an earlier run (agent was offline at removal) stays fenced.
    s.nodeIps = cur.nodeIps;
    s.state = 'running';
    s.serverId = serverId;
    s.acl = acl;
    s.coreUrl = coreUrl;
    this.write(s);
    this.audit('share_setup.started', { serverId, acl });
    this.kick();
    return this.view();
  }

  /** Continues after the manual ACL or retries the failed step. */
  resume(): ShareSetupView {
    if (this.running) throw new HttpError(409, 'busy');
    const s = this.stored();
    if (s.state !== 'waiting' && s.state !== 'failed') throw new HttpError(409, 'conflict');
    for (const id of STEPS) {
      const st = s.steps[id];
      // Manual ACL: run the acl step again, now checking the policy (aclConfirmed).
      if (st?.status === 'waiting') {
        s.steps[id] = { status: 'todo', error: null };
        s.aclConfirmed = true;
      } else if (st?.status === 'failed') s.steps[id] = { status: 'todo', error: null };
    }
    s.state = 'running';
    this.write(s);
    this.audit('share_setup.resumed');
    this.kick();
    return this.view();
  }

  private kick(): void {
    this.running = this.run()
      .catch((err: unknown) => {
        this.deps.log.error({ err: { name: (err as Error).name } }, 'share setup failed');
      })
      .finally(() => {
        this.running = null;
      });
  }

  /** For tests: wait until the background run is over. */
  async settled(): Promise<void> {
    await this.running;
  }

  private setStep(
    id: ShareSetupStepId,
    status: Stored['steps'][string]['status'],
    error: ShareSetupError | null = null,
  ): void {
    const s = this.stored();
    s.steps[id] = { status, error };
    this.write(s);
  }

  private async run(): Promise<void> {
    for (const id of STEPS) {
      const s = this.stored();
      if (s.steps[id]?.status === 'done') continue;
      this.setStep(id, 'running');
      try {
        await this.step(id);
        this.setStep(id, 'done');
      } catch (err) {
        if (err instanceof StepWaiting) {
          this.setStep(id, 'waiting');
          const w = this.stored();
          w.state = 'waiting';
          this.write(w);
          return;
        }
        const text = err instanceof StepFailed ? err.text : E.install;
        this.setStep(id, 'failed', text);
        const f = this.stored();
        f.state = 'failed';
        this.write(f);
        this.audit('share_setup.failed', { step: id, error: text });
        this.authKey = null;
        return;
      }
    }
    const done = this.stored();
    done.state = 'active';
    this.write(done);
    this.audit('share_setup.active', { serverId: done.serverId, publicUrl: done.publicUrl });
  }

  private serverOk(serverId: string | null): string {
    if (serverId === null || !this.deps.hub.isConnected(serverId)) throw new StepFailed(E.offline);
    if (this.deps.hub.capabilities(serverId)?.share !== true) throw new StepFailed(E.noShare);
    return serverId;
  }

  private async mint(): Promise<void> {
    let key;
    try {
      key = await this.deps.tailscale.mintTagged('share-gateway', SHARE_NODE_TAG, KEY_EXPIRY_S);
    } catch (err) {
      const text = err instanceof Error ? err.message : '';
      throw new StepFailed(text === E.tsDown ? E.tsDown : E.key);
    }
    if (key === null) throw new StepFailed(E.oauth);
    this.authKey = key.key;
  }

  private async status(serverId: string): Promise<ShareStatusData> {
    try {
      const raw = await this.deps.hub.call(serverId, 'share.status', {}, { timeoutMs: 60_000 });
      return shareStatusDataSchema.parse(raw);
    } catch (err) {
      if (err instanceof RpcError && err.code === 'not_allowed') throw new StepFailed(E.noShare);
      throw new StepFailed(E.offline);
    }
  }

  private async step(id: ShareSetupStepId): Promise<void> {
    const s = this.stored();
    switch (id) {
      case 'oauth':
        if (!this.deps.tailscale.configured()) throw new StepFailed(E.oauth);
        return;
      case 'acl': {
        const ip = await this.coreIp(s.coreUrl ?? '');
        const next = this.stored();
        next.coreIp = ip;
        this.write(next);
        if (s.acl === 'manual') {
          if (!s.aclConfirmed) throw new StepWaiting();
          // Entered by hand: check what is there when the policy can be read.
          let policy: unknown;
          try {
            policy = await this.deps.tailscale.readPolicy();
          } catch {
            policy = null;
          }
          if (policy !== null && aclWarnings(policy).length > 0) throw new StepFailed(E.aclOpen);
          return;
        }
        let r;
        let open = false;
        try {
          r = await this.deps.tailscale.changePolicy((p) => {
            // src "*" or funnel for others: the gateway node would reach more than the core.
            if (aclWarnings(p).length > 0) {
              open = true;
              throw new Error('policy too open');
            }
            return mergeShareAcl(p, ip, this.ownerTag());
          });
        } catch {
          throw new StepFailed(open ? E.aclOpen : E.acl);
        }
        if (r === 'missing') throw new StepFailed(E.oauth);
        if (r === 'no_access') throw new StepFailed(E.acl);
        this.audit('share_setup.acl_changed', { coreIp: ip, result: r });
        return;
      }
      case 'key':
        await this.mint();
        return;
      case 'install': {
        const serverId = this.serverOk(s.serverId);
        // After a restart or a failed install the key is gone (never stored): mint again.
        if (this.authKey === null) await this.mint();
        const gatewayToken = this.deps.shares.newGatewayToken();
        try {
          await this.deps.hub.call(
            serverId,
            'share.install',
            {
              mode: 'funnel',
              ...(this.authKey ? { authKey: this.authKey } : {}),
              gatewayToken,
              coreUrl: s.coreUrl ?? '',
            },
            { timeoutMs: INSTALL_TIMEOUT_MS },
          );
        } catch (err) {
          if (err instanceof RpcError && err.code === 'not_allowed')
            throw new StepFailed(E.noShare);
          throw new StepFailed(E.install);
        } finally {
          this.authKey = null;
        }
        this.audit('share_setup.installed', { serverId });
        // Fence the node from now on, also when a later step fails.
        try {
          this.recordNode(await this.status(serverId));
        } catch {
          // verify polls again
        }
        return;
      }
      case 'verify': {
        const serverId = this.serverOk(s.serverId);
        const tries = this.deps.statusTries ?? 20;
        const sleep = this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
        let st: ShareStatusData | null = null;
        for (let i = 0; i < tries; i++) {
          st = await this.status(serverId);
          this.recordNode(st);
          // Funnel on the server's own node would make it (maybe the core) public.
          if (st.hostFunnel === true) throw new StepFailed(E.hostFunnel);
          if (st.online && st.dnsName && st.funnel) break;
          await sleep(3000);
        }
        if (!st?.running || !st.online || st.dnsName === null) throw new StepFailed(E.nodeOffline);
        if (!st.funnel) throw new StepFailed(E.funnel);
        const publicUrl = `https://${st.dnsName}`;
        const next = this.stored();
        next.publicUrl = publicUrl;
        this.write(next);
        // The first HTTPS request makes Tailscale fetch the node's certificate, and
        // public DNS for a new Funnel name needs a moment: try for about two minutes.
        const probe = this.deps.probe ?? defaultProbe;
        for (let i = 0; i < PROBE_TRIES; i++) {
          if (await probe(publicUrl)) return;
          if (i < PROBE_TRIES - 1) await sleep(10_000);
        }
        throw new StepFailed(E.probe);
      }
      case 'activate': {
        if (s.publicUrl === null) throw new StepFailed(E.probe);
        this.deps.shares.setGateway(true, s.publicUrl);
        return;
      }
    }
  }

  /**
   * Tears everything down (step-up in the route): agent share.remove (stack, node state,
   * folder), gateway off, gateway token renewed (the old one is worthless at once). Returns
   * whether the agent removed the stack (false: server offline, remove there by hand).
   */
  async remove(): Promise<{ view: ShareSetupView; agentRemoved: boolean }> {
    if (this.running) throw new HttpError(409, 'busy');
    const s = this.stored();
    s.state = 'removing';
    this.write(s);
    this.deps.shares.setGateway(false, null);
    this.deps.shares.newGatewayToken();
    this.authKey = null;
    let agentRemoved = false;
    const serverId = s.serverId;
    if (serverId !== null && this.deps.hub.isConnected(serverId)) {
      try {
        await this.deps.hub.call(serverId, 'share.remove', {}, { timeoutMs: 6 * 60_000 });
        agentRemoved = true;
      } catch {
        agentRemoved = false;
      }
    }
    const after = fresh();
    if (!agentRemoved) {
      // The node may still run: keep fencing it and remember where it is.
      after.nodeIps = s.nodeIps;
      after.serverId = serverId;
    }
    this.write(after);
    this.audit('share_setup.removed', { serverId, agentRemoved });
    return { view: this.view(), agentRemoved };
  }

  /**
   * Switches the share capability of a server from the Zentrale (step-up in the route),
   * instead of install-agent.sh --share on the server. Switching off is refused while
   * the gateway is (or may still be) on that server. Logged as an alert, so it is pushed.
   */
  async allowServer(serverId: string, allow: boolean): Promise<ShareAllowResponse> {
    const server = this.deps.servers().find((sv) => sv.id === serverId);
    if (!server) throw new HttpError(404, 'not_found');
    if (!allow && this.stored().serverId === serverId) {
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Auf diesem Server läuft der Freunde-Zugang. Erst unter Einstellungen → Freunde-Zugang abbauen.',
      );
    }
    if (!this.deps.hub.isConnected(serverId)) {
      throw new HttpError(409, 'conflict', undefined, 'Server ist offline');
    }
    let res: ShareAllowResponse;
    try {
      const raw = await this.deps.hub.call(
        serverId,
        'share.allow',
        { allow },
        { timeoutMs: 30_000 },
      );
      res = shareAllowDataSchema.parse(raw);
    } catch (err) {
      // Agents before 2026-11-30 do not know share.allow: the allowlist says not_allowed.
      if (err instanceof RpcError && err.code === 'not_allowed') {
        throw new HttpError(409, 'conflict', undefined, 'Agent zu alt, bitte zuerst aktualisieren');
      }
      throw new HttpError(502, 'agent_error', undefined, 'Der Server hat nicht geantwortet');
    }
    this.deps.hub.setShareCapability?.(serverId, res.share);
    this.audit('share.capability', { serverId, allow, share: res.share, fixed: res.fixed });
    if (!res.fixed) {
      this.deps.alerts?.log(
        `share:capability:${serverId}`,
        'info',
        res.share
          ? `Freunde-Zugang auf ${server.name} erlaubt`
          : `Freunde-Zugang auf ${server.name} entzogen`,
        res.share
          ? 'Die Zentrale darf auf diesem Server jetzt das Freunde-Gateway einrichten. Warst du das nicht, sofort wieder abschalten.'
          : 'Auf diesem Server kann kein Freunde-Gateway mehr eingerichtet werden.',
        serverId,
        'system',
      );
    }
    return res;
  }
}

export type { ShareSetupState };

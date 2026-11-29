import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import {
  PREVIEW_PORT_MAX,
  PREVIEW_PORT_MIN,
  PREVIEW_TTL_MS,
  previewProjectSchema,
  shaSchema,
  tailnetIpSchema,
  type Preview,
  type RpcParamsInput,
} from '@hz/shared';
import type { AgentHub } from '../agents/hub.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import { gigabytes } from '../format.js';
import type { RamCheckResult } from '../games/service.js';
import type { Db } from '../db/index.js';
import { servers, type GithubRepoRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { HttpError } from '../http/errors.js';
import type { Scheduler } from '../scheduler.js';
import { readRepoOptions } from './automation.js';
import { repoPath } from './client.js';
import { shortSha } from './deploys.js';
import type { GithubService } from './service.js';

/**
 * M25 preview deploys: a PR of the repo itself (never a fork) is deployed with
 * compose project `pr-<n>-<slug>` into <homelab>/previews/<project> on the
 * preview server of the repo, bound to that server's tailnet address and a
 * port from 20000-20999. Removed when the PR is closed or merged and after 7
 * days at the latest; removal runs `deploy.remove`, which only takes pr-*.
 */

const KEY = 'github.previews';
const PREVIEW_ROOT = '/opt/homelab/previews';
const DEPLOY_TIMEOUT_MS = 20 * 60_000;
const REMOVE_TIMEOUT_MS = 6 * 60_000;
const TICK_MS = 5 * 60_000;
const MAX_PREVIEWS = 20;
/** RAM a preview needs at least (M10 reserve check before it starts). */
export const PREVIEW_RAM_BYTES = 512 * 1024 * 1024;

/** M10 hooks (the throttle service is created after the GitHub module). */
export interface PreviewRamControl {
  ramCheck(serverId: string, neededBytes: number, own: readonly string[]): RamCheckResult;
  holdRam(serverId: string, bytes: number): () => void;
}

const storedSchema = z.object({
  id: z.string(),
  repoId: z.string(),
  pull: z.number().int().positive(),
  branch: z.string().max(255),
  sha: shaSchema,
  serverId: z.string(),
  project: previewProjectSchema,
  port: z.number().int().min(PREVIEW_PORT_MIN).max(PREVIEW_PORT_MAX),
  status: z.enum(['deploying', 'running', 'failed', 'removing']),
  summary: z.string().max(200).nullable(),
  createdAt: z.number(),
  expiresAt: z.number(),
});
type Stored = z.infer<typeof storedSchema>;
const listSchema = z.array(storedSchema).catch([]);

const pullSchema = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  head: z.object({
    ref: z.string().max(255),
    sha: shaSchema,
    repo: z.object({ full_name: z.string() }).nullish(),
  }),
});

/** Compose project of a preview: pr-<number>-<repo name, letters and digits only>. */
export function previewProject(repoName: string, pull: number): string {
  const slug =
    repoName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(0, 24) || 'app';
  return `pr-${pull}-${slug}`;
}

export interface PreviewDeps {
  db: Db;
  now: Clock;
  github: GithubService;
  hub: Pick<AgentHub, 'call' | 'stream' | 'isConnected'>;
  scheduler: Scheduler;
  log: FastifyBaseLogger;
  track: (p: Promise<unknown>) => void;
}

export class PreviewService {
  private ram: PreviewRamControl | null = null;

  constructor(private readonly deps: PreviewDeps) {}

  setRamControl(c: PreviewRamControl): void {
    this.ram = c;
  }

  start(): void {
    this.deps.scheduler.every('github.previews', TICK_MS, () => {
      if (this.deps.github.isEnabled()) this.deps.track(this.tick());
    });
  }

  private all(): Stored[] {
    return listSchema.parse(readSetting(this.deps.db, KEY) ?? []);
  }

  private save(list: Stored[]): void {
    writeSetting(this.deps.db, KEY, list, this.deps.now());
  }

  private patch(id: string, p: Partial<Stored>): void {
    this.save(this.all().map((s) => (s.id === id ? { ...s, ...p } : s)));
  }

  private server(serverId: string): { name: string; tailscaleIp: string | null } | undefined {
    return this.deps.db
      .select({ name: servers.name, tailscaleIp: servers.tailscaleIp })
      .from(servers)
      .where(eq(servers.id, serverId))
      .get();
  }

  private view(s: Stored): Preview {
    const srv = this.server(s.serverId);
    const ip =
      srv?.tailscaleIp && tailnetIpSchema.safeParse(srv.tailscaleIp).success
        ? srv.tailscaleIp
        : null;
    return {
      id: s.id,
      repoId: s.repoId,
      pull: s.pull,
      branch: s.branch,
      sha: s.sha,
      serverId: s.serverId,
      serverName: srv?.name ?? 'Server',
      project: s.project,
      port: s.port,
      url: ip ? `http://${ip.includes(':') ? `[${ip}]` : ip}:${s.port}` : null,
      status: s.status,
      summary: s.summary,
      createdAt: new Date(s.createdAt).toISOString(),
      expiresAt: new Date(s.expiresAt).toISOString(),
    };
  }

  list(): Preview[] {
    return this.all().map((s) => this.view(s));
  }

  private freePort(serverId: string, own: Stored | undefined): number {
    if (own) return own.port;
    const used = new Set(
      this.all()
        .filter((s) => s.serverId === serverId)
        .map((s) => s.port),
    );
    for (let p = PREVIEW_PORT_MIN; p <= PREVIEW_PORT_MAX; p++) if (!used.has(p)) return p;
    throw new HttpError(409, 'conflict', undefined, 'Kein freier Preview-Port');
  }

  /** Deploys (or redeploys) the preview of a PR. */
  async create(repoId: string, number: number): Promise<Preview> {
    const repo = this.deps.github.repoRow(repoId);
    if (!repo) throw new HttpError(404, 'not_found');
    const opts = readRepoOptions(this.deps.db, repoId);
    if (!opts.previewServerId)
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Kein Preview-Server für dieses Repo gewählt',
      );
    const serverId = opts.previewServerId;
    const srv = this.server(serverId);
    if (!srv) throw new HttpError(409, 'conflict', undefined, 'Preview-Server gibt es nicht mehr');
    const ip = srv.tailscaleIp;
    if (!ip || !tailnetIpSchema.safeParse(ip).success)
      throw new HttpError(409, 'conflict', undefined, 'Preview-Server hat keine Tailnet-Adresse');
    let pull: z.infer<typeof pullSchema>;
    try {
      pull = await this.deps.github.client.send(
        'GET',
        `${repoPath(repo.fullName)}/pulls/${number}`,
        (j) => pullSchema.parse(j),
        { etag: false },
      );
    } catch (err) {
      throw this.deps.github.httpError(err);
    }
    if (pull.state !== 'open')
      throw new HttpError(409, 'conflict', undefined, 'PR ist nicht offen');
    // Forks: foreign code never runs on a server of the homelab.
    if (pull.head.repo?.full_name.toLowerCase() !== repo.fullName.toLowerCase())
      throw new HttpError(
        403,
        'forbidden',
        undefined,
        'Previews nur für Branches im Repo selbst, nicht für Forks',
      );
    let keyName: string | undefined;
    if (repo.private) {
      keyName =
        this.deps.github.repoTargets(repoId).find((t) => t.serverId === serverId && t.keyName)
          ?.keyName ?? undefined;
      if (!keyName)
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Privates Repo: zuerst ein Deploy-Ziel mit Deploy-Key auf dem Preview-Server anlegen',
        );
    }
    const list = this.all();
    const own = list.find((s) => s.repoId === repoId && s.pull === number);
    if (own && (own.status === 'deploying' || own.status === 'removing'))
      throw new HttpError(409, 'busy');
    if (!own && list.length >= MAX_PREVIEWS)
      throw new HttpError(409, 'conflict', undefined, 'Zu viele Previews gleichzeitig');
    if (own && own.serverId !== serverId)
      throw new HttpError(
        409,
        'conflict',
        undefined,
        'Preview läuft auf einem anderen Server: zuerst entfernen',
      );
    if (!this.deps.hub.isConnected(serverId))
      throw new HttpError(409, 'conflict', undefined, 'Agent offline');
    // M10: the RAM reserve of the server holds for previews too.
    const ramCheck = this.ram?.ramCheck(serverId, PREVIEW_RAM_BYTES, []) ?? { kind: 'unknown' };
    if (ramCheck.kind === 'insufficient') {
      const left = Math.max(0, ramCheck.details.freeBytes - ramCheck.details.reserveBytes);
      throw new HttpError(
        409,
        'insufficient_ram',
        undefined,
        `Zu wenig RAM auf dem Preview-Server, ${gigabytes(left)} frei (Reserve eingerechnet)`,
        ramCheck.details,
      );
    }
    const project = previewProject(repo.fullName.split('/')[1] ?? 'app', number);
    const port = this.freePort(serverId, own);
    const now = this.deps.now();
    const entry: Stored = {
      id: own?.id ?? randomUUID(),
      repoId,
      pull: number,
      branch: pull.head.ref,
      sha: pull.head.sha,
      serverId,
      project,
      port,
      status: 'deploying',
      summary: null,
      createdAt: own?.createdAt ?? now,
      expiresAt: own?.expiresAt ?? now + PREVIEW_TTL_MS,
    };
    this.save([...list.filter((s) => s.id !== entry.id), entry]);
    const dir = `${PREVIEW_ROOT}/${project}`;
    const preview = { project, port, bindIp: ip };
    const params: RpcParamsInput<'deploy.run'> = keyName
      ? {
          dir,
          repoUrl: `git@github.com:${repo.fullName}.git`,
          sha: pull.head.sha,
          method: 'compose',
          keyName,
          preview,
        }
      : {
          dir,
          repoUrl: `https://github.com/${repo.fullName}.git`,
          sha: pull.head.sha,
          method: 'compose',
          preview,
        };
    let done: Promise<{ code: number }>;
    // Held until compose up returned, so two starts never count the same free RAM.
    const release = this.ram?.holdRam(serverId, PREVIEW_RAM_BYTES) ?? (() => undefined);
    try {
      done = this.deps.hub.stream(serverId, 'deploy.run', params, {
        timeoutMs: DEPLOY_TIMEOUT_MS,
      }).done;
    } catch {
      release();
      this.patch(entry.id, { status: 'failed', summary: 'Agent hat den Preview-Deploy abgelehnt' });
      return this.view({ ...entry, status: 'failed' });
    }
    writeAudit(this.deps.db, now, {
      actor: 'admin',
      action: 'github.preview_deploy',
      target: entry.id,
      details: { repo: repo.fullName, pull: number, sha: pull.head.sha, serverId, project, port },
    });
    this.deps.track(
      done
        .then(
          (end) => this.finished(repo, entry, end.code === 0),
          () => this.finished(repo, entry, false),
        )
        .finally(release),
    );
    return this.view(entry);
  }

  private async finished(repo: GithubRepoRow, entry: Stored, ok: boolean): Promise<void> {
    const cur = this.all().find((s) => s.id === entry.id);
    if (!cur || cur.status !== 'deploying') return;
    this.patch(entry.id, {
      status: ok ? 'running' : 'failed',
      summary: ok
        ? `Läuft (${shortSha(entry.sha)})`
        : 'Preview-Deploy fehlgeschlagen (Log in der Zentrale)',
    });
    const opts = readRepoOptions(this.deps.db, repo.id);
    if (!ok || !opts.previewComment || !this.deps.github.writeEnabled(repo.id)) return;
    // Only a fixed sentence: no server name, no address, no link (the link stays in the core).
    await this.deps.github.client.send(
      'POST',
      `${repoPath(repo.fullName)}/issues/${entry.pull}/comments`,
      () => null,
      {
        body: {
          body: `Preview von ${shortSha(entry.sha)} läuft auf ${this.targetLabel(repo.id, entry.serverId)}, Link in der Zentrale.`,
        },
        ok: [201],
      },
    );
  }

  /** "Ziel N": position of the server among the repo's target servers (new servers count on). */
  private targetLabel(repoId: string, serverId: string): string {
    const ids = [...new Set(this.deps.github.repoTargets(repoId).map((t) => t.serverId))];
    const i = ids.indexOf(serverId);
    return `Ziel ${i >= 0 ? i + 1 : ids.length + 1}`;
  }

  /** Stops and removes a preview (compose down + folder) via deploy.remove. */
  async remove(id: string, actor: 'admin' | 'system', reason: string): Promise<void> {
    const s = this.all().find((p) => p.id === id);
    if (!s) throw new HttpError(404, 'not_found');
    if (s.status === 'deploying' && actor === 'admin') throw new HttpError(409, 'busy');
    this.patch(id, { status: 'removing' });
    try {
      await this.deps.hub.call(
        s.serverId,
        'deploy.remove',
        { dir: `${PREVIEW_ROOT}/${s.project}`, project: s.project },
        { timeoutMs: REMOVE_TIMEOUT_MS },
      );
    } catch {
      // Agent offline or compose failed: stays "removing" and the next tick tries again.
      this.patch(id, { summary: 'Entfernen fehlgeschlagen, neuer Versuch folgt' });
      if (actor === 'admin')
        throw new HttpError(
          409,
          'conflict',
          undefined,
          'Entfernen fehlgeschlagen (Agent offline?)',
        );
      return;
    }
    this.save(this.all().filter((p) => p.id !== id));
    writeAudit(this.deps.db, this.deps.now(), {
      actor,
      action: 'github.preview_removed',
      target: id,
      details: { repoId: s.repoId, pull: s.pull, project: s.project, reason },
    });
  }

  /** Expired, closed/merged PRs and removed repos: the preview goes. */
  async tick(): Promise<void> {
    const now = this.deps.now();
    for (const s of this.all()) {
      if (s.status === 'deploying' && now - s.createdAt < DEPLOY_TIMEOUT_MS && s.expiresAt > now)
        continue;
      const repo = this.deps.github.repoRow(s.repoId);
      let reason: string | null = null;
      if (!repo) reason = 'repo';
      else if (s.expiresAt <= now) reason = 'expired';
      else if (s.status === 'removing') reason = 'retry';
      else {
        try {
          const pull = await this.deps.github.client.send(
            'GET',
            `${repoPath(repo.fullName)}/pulls/${s.pull}`,
            (j) => pullSchema.parse(j),
            { etag: false },
          );
          if (pull.state !== 'open') reason = 'closed';
        } catch {
          // GitHub unreachable: check again next tick.
        }
      }
      if (reason) await this.remove(s.id, 'system', reason).catch(() => undefined);
    }
  }
}

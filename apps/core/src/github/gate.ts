import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { containers } from '../db/schema.js';
import type { Scheduler } from '../scheduler.js';
import { shortSha, type DeployFinished, type DeployTrigger } from './deploys.js';
import type { GithubService } from './service.js';

/** Same limit as the M17 update health check. */
export const HEALTH_GATE_MS = 3 * 60_000;
export const HEALTH_GATE_TICK_MS = 5_000;

/** Final result of a deploy (after the health gate for releases). */
export interface DeployOutcome {
  deployId: string;
  targetId: string;
  repoId: string;
  sha: string;
  status: 'ok' | 'failed';
  trigger: DeployTrigger;
  summary: string | null;
}

interface Gate {
  f: DeployFinished;
  since: number;
}

export interface ReleaseGateDeps {
  db: Db;
  now: Clock;
  github: GithubService;
  scheduler: Scheduler;
  log: FastifyBaseLogger;
  track: (p: Promise<unknown>) => void;
}

const norm = (p: string): string => p.replace(/\/+$/, '');

/**
 * Release deploys (M25): after `compose up` the containers of the target
 * directory must be running and healthy within 3 min (fresh inventory after
 * the deploy, health `healthy` or no health check). Until then the target
 * stays locked. A failed gate or a failed release deploy brings the commit
 * that was LIVE before back, once (a rollback is never gated again).
 */
export class ReleaseGate {
  private readonly gates = new Map<string, Gate>();
  readonly outcomeListeners = new Set<(o: DeployOutcome) => void>();

  constructor(private readonly deps: ReleaseGateDeps) {
    deps.github.deployer.finishListeners.add((f) => this.finished(f));
  }

  start(): void {
    this.deps.scheduler.every('github.healthGate', HEALTH_GATE_TICK_MS, () => this.tick());
  }

  pending(targetId: string): boolean {
    for (const g of this.gates.values()) if (g.f.targetId === targetId) return true;
    return false;
  }

  private emit(o: DeployOutcome): void {
    for (const fn of this.outcomeListeners) {
      try {
        fn(o);
      } catch (err) {
        this.deps.log.error(
          { err: err instanceof Error ? { name: err.name, stack: err.stack } : 'error' },
          'deploy outcome listener failed',
        );
      }
    }
  }

  private summaryOf(deployId: string): string | null {
    return this.deps.github.deployer.row(deployId)?.summary ?? null;
  }

  private finished(f: DeployFinished): void {
    const target = this.deps.github.targetRow(f.targetId);
    if (f.trigger === 'release' && f.status === 'ok' && target?.method === 'compose') {
      // Hold the lock until the gate decides; nothing else deploys meanwhile.
      if (this.deps.github.deployer.reserve(f.targetId)) {
        this.gates.set(f.deployId, { f, since: this.deps.now() });
        return;
      }
    }
    this.emit({ ...f, summary: this.summaryOf(f.deployId) });
    if (f.trigger === 'release' && f.status === 'failed') {
      // The finish handler runs inside the deployer; start the way back on the next tick.
      this.deps.track(
        Promise.resolve().then(() => {
          if (this.deps.github.deployer.reserve(f.targetId))
            this.fallback(f, 'Deploy fehlgeschlagen');
        }),
      );
    }
  }

  /** One gate round (scheduler, fake clock in tests). */
  tick(): void {
    const now = this.deps.now();
    for (const [id, g] of [...this.gates]) {
      const verdict = this.check(g, now);
      if (verdict === 'wait') continue;
      this.gates.delete(id);
      if (verdict === 'ok') {
        this.deps.github.deployer.release(g.f.targetId);
        writeAudit(this.deps.db, now, {
          actor: 'system',
          action: 'deploy.health_gate_ok',
          target: id,
          details: { targetId: g.f.targetId, sha: g.f.sha },
        });
        this.emit({ ...g.f, summary: this.summaryOf(id) });
        continue;
      }
      const summary = `Health-Gate: ${verdict}`;
      this.deps.github.deployer.failAfterGate(id, summary, g.f.previousLive);
      this.emit({ ...g.f, status: 'failed', summary });
      // The lock is still ours: the rollback starts under it.
      this.fallback(g.f, summary);
    }
  }

  private check(g: Gate, now: number): 'ok' | 'wait' | string {
    const target = this.deps.github.targetRow(g.f.targetId);
    if (!target) return 'Ziel gelöscht';
    const rows = this.deps.db
      .select({
        name: containers.name,
        state: containers.state,
        health: containers.health,
        composeDir: containers.composeDir,
        updatedAt: containers.updatedAt,
      })
      .from(containers)
      .where(and(eq(containers.serverId, target.serverId)))
      .all()
      .filter((c) => c.composeDir !== null && norm(c.composeDir) === norm(target.path));
    const fresh = rows.filter((c) => c.updatedAt >= g.since);
    const timedOut = now - g.since >= HEALTH_GATE_MS;
    const bad = fresh.find(
      (c) => c.health === 'unhealthy' || c.state === 'exited' || c.state === 'dead',
    );
    if (bad) return `${bad.name.slice(0, 60)} läuft nicht gesund`;
    const good =
      fresh.length > 0 &&
      fresh.length === rows.length &&
      fresh.every((c) => c.state === 'running' && (c.health === 'healthy' || c.health === 'none'));
    if (good) return 'ok';
    if (timedOut) return rows.length === 0 ? 'keine Container gefunden' : 'nach 3 Min nicht gesund';
    return 'wait';
  }

  private fallback(f: DeployFinished, reason: string): void {
    const target = this.deps.github.targetRow(f.targetId);
    const repo = this.deps.github.repoRow(f.repoId);
    const back = f.previousLive;
    if (!target || !repo || back === null || back === f.sha) {
      this.deps.github.deployer.release(f.targetId);
      return;
    }
    try {
      this.deps.github.deployer.start({
        target: this.deps.github.targetRow(f.targetId) ?? target,
        repo,
        sha: back,
        trigger: 'rollback',
        actor: 'system',
        message: `Automatisch zurück auf ${shortSha(back)}`,
      });
    } catch (err) {
      this.deps.github.deployer.release(f.targetId);
      throw err;
    }
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'github.release_fallback',
      target: f.deployId,
      details: { targetId: f.targetId, from: f.sha, to: back, reason },
    });
  }
}

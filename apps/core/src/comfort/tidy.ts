import {
  cleanupDataSchema,
  cleanupPreviewDataSchema,
  dockerImagesDataSchema,
  dockerVolumesDataSchema,
  STACK_REVISIONS_MAX,
  TIDY_ITEMS_MAX,
  TIDY_SYSTEM_KINDS,
  TIDY_SYSTEM_LABEL,
  type DockerImage,
  type DockerVolume,
  type TidyOutcome,
  type TidyPreviewResponse,
  type TidyRunRequest,
  type TidyRunResponse,
  type TidySystemKind,
} from '@hz/shared';
import type { AgentHub } from '../agents/hub.js';
import { RpcError } from '../agents/hub.js';
import type { Clock } from '../clock.js';
import type { ContainerService } from '../containers/service.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import type { ContainerRow } from '../db/schema.js';
import { dockerHttpError, LIST_TIMEOUT_MS, REMOVE_TIMEOUT_MS } from '../docker/routes.js';
import { BACKUP_KEEP } from '../games/service.js';
import { HttpError } from '../http/errors.js';
import type { ServerService } from '../servers/service.js';
import { isProtected } from '../throttle/service.js';

/**
 * M39 Aufräumen (docs/M39-KOMFORT-PLAN.md). Only existing agent actions: the lists
 * (docker.images, docker.volumes, system.cleanupPreview) for the preview, and
 * image.remove, volume.remove, container.remove (never with volumes) and system.cleanup
 * for the explicit selection. Right before removing, the lists are read again from the
 * agent: an image or volume that a container uses by now is not touched (`in_use`).
 * The agent refuses it too (Docker without force answers busy).
 */

const PREVIEW_SYSTEM_TIMEOUT_MS = 60_000;
const CLEANUP_TIMEOUT_MS = 15 * 60_000;
/** Docker states in which `docker rm` (without force) refuses. */
const RUNNING_STATES = new Set(['running', 'restarting', 'paused', 'removing']);
const TIDY_SYSTEM = new Set<string>(TIDY_SYSTEM_KINDS);

export const TIDY_AUTOMATIC = [
  `Gameserver-Backups: die Zentrale behält automatisch die letzten ${BACKUP_KEEP} je Gameserver.`,
  `Stack-Versionen: höchstens ${STACK_REVISIONS_MAX} je Stack, ältere fallen automatisch weg.`,
] as const;

export interface TidyDeps {
  db: Db;
  now: Clock;
  hub: AgentHub;
  servers: ServerService;
  containers: ContainerService;
  /** The game a container belongs to, else null. */
  gameIdOf: (row: ContainerRow) => string | null;
}

/** A container that is never offered and never removed here. */
function untouchable(d: TidyDeps, row: ContainerRow): boolean {
  return isProtected(row) || row.gameLabel !== null || d.gameIdOf(row) !== null;
}

function imageLabel(i: DockerImage): string {
  return (i.tags[0] ?? '<ohne Namen>').slice(0, 300);
}

export class TidyService {
  /** Servers with a preview or a run in progress (one at a time per server: 409 busy). */
  private readonly busy = new Set<string>();

  constructor(private readonly d: TidyDeps) {}

  private async locked<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    if (this.busy.has(serverId)) throw new HttpError(409, 'busy');
    this.busy.add(serverId);
    try {
      return await fn();
    } finally {
      this.busy.delete(serverId);
    }
  }

  private connected(serverId: string): { id: string; name: string } {
    const row = this.d.servers.row(serverId);
    if (!row) throw new HttpError(404, 'not_found');
    if (!this.d.hub.isConnected(row.id)) throw new HttpError(409, 'agent_offline');
    return { id: row.id, name: row.name };
  }

  private async images(serverId: string): Promise<DockerImage[]> {
    let data: unknown;
    try {
      data = await this.d.hub.call(serverId, 'docker.images', {}, { timeoutMs: LIST_TIMEOUT_MS });
    } catch (err) {
      throw dockerHttpError(err);
    }
    const p = dockerImagesDataSchema.safeParse(data);
    if (!p.success) throw new HttpError(502, 'agent_error');
    return p.data.images;
  }

  private async volumes(serverId: string): Promise<DockerVolume[]> {
    let data: unknown;
    try {
      data = await this.d.hub.call(serverId, 'docker.volumes', {}, { timeoutMs: LIST_TIMEOUT_MS });
    } catch (err) {
      throw dockerHttpError(err);
    }
    const p = dockerVolumesDataSchema.safeParse(data);
    if (!p.success) throw new HttpError(502, 'agent_error');
    return p.data.volumes;
  }

  /** System rests; an agent without the preview gives none (never fails the page). */
  private async system(serverId: string): Promise<{ kind: TidySystemKind; bytes: number }[]> {
    try {
      const data = await this.d.hub.call(
        serverId,
        'system.cleanupPreview',
        {},
        { timeoutMs: PREVIEW_SYSTEM_TIMEOUT_MS },
      );
      const p = cleanupPreviewDataSchema.safeParse(data);
      if (!p.success) return [];
      return p.data.items
        .filter((i): i is { kind: TidySystemKind; bytes: number } => TIDY_SYSTEM.has(i.kind))
        .filter((i) => i.bytes > 0)
        .map((i) => ({ kind: i.kind, bytes: i.bytes }));
    } catch {
      return [];
    }
  }

  private stopped(serverId: string): ContainerRow[] {
    return this.d.containers
      .list(serverId)
      .filter((c) => c.status === 'off' && !RUNNING_STATES.has(c.state))
      .map((c) => this.d.containers.row(c.id))
      .filter((r): r is ContainerRow => r !== undefined && !untouchable(this.d, r));
  }

  async preview(serverId: string): Promise<TidyPreviewResponse> {
    const server = this.connected(serverId);
    return this.locked(server.id, () => this.previewOf(server));
  }

  private async previewOf(server: { id: string; name: string }): Promise<TidyPreviewResponse> {
    const [images, volumes, system] = await Promise.all([
      this.images(server.id),
      this.volumes(server.id),
      this.system(server.id),
    ]);
    const freeImages = images
      .filter((i) => i.containers === 0 && !i.protected)
      .sort((a, b) => b.sizeBytes - a.sizeBytes)
      .slice(0, TIDY_ITEMS_MAX);
    const freeVolumes = volumes
      .filter((v) => v.containers.length === 0 && !v.protected)
      .sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0))
      .slice(0, TIDY_ITEMS_MAX);
    const stopped = this.stopped(server.id).slice(0, TIDY_ITEMS_MAX);
    const sys = system.map((s) => ({ ...s, label: TIDY_SYSTEM_LABEL[s.kind] }));
    const totalBytes =
      freeImages.reduce((n, i) => n + i.sizeBytes, 0) +
      freeVolumes.reduce((n, v) => n + (v.sizeBytes ?? 0), 0) +
      sys.reduce((n, s) => n + s.bytes, 0);
    return {
      serverId: server.id,
      serverName: server.name,
      images: freeImages.map((i) => ({
        id: i.id,
        label: imageLabel(i),
        sizeBytes: i.sizeBytes,
        createdAt: i.createdAt,
      })),
      volumes: freeVolumes.map((v) => ({
        name: v.name,
        sizeBytes: v.sizeBytes,
        composeProject: v.composeProject,
      })),
      containers: stopped.map((r) => ({
        id: r.id,
        name: r.name,
        image: r.image.slice(0, 300),
      })),
      system: sys,
      totalBytes,
      automatic: [...TIDY_AUTOMATIC],
    };
  }

  private audit(action: string, target: string, details: Record<string, unknown>): void {
    writeAudit(this.d.db, this.d.now(), { actor: 'admin', action, target, details });
  }

  /** One removal: busy -> in_use, not_found -> gone, anything else failed. */
  private async remove(
    action: string,
    target: string,
    details: Record<string, unknown>,
    fn: () => Promise<unknown>,
  ): Promise<TidyOutcome> {
    this.audit(action, target, details);
    try {
      await fn();
      return 'done';
    } catch (err) {
      const code = err instanceof RpcError ? err.code : 'error';
      this.audit(`${action}_failed`, target, { ...details, error: code });
      if (code === 'busy') return 'in_use';
      if (code === 'not_found') return 'gone';
      return 'failed';
    }
  }

  async run(serverId: string, req: TidyRunRequest): Promise<TidyRunResponse> {
    const server = this.connected(serverId);
    return this.locked(server.id, () => this.runOn(server, req));
  }

  private async runOn(
    server: { id: string; name: string },
    req: TidyRunRequest,
  ): Promise<TidyRunResponse> {
    this.audit('tidy.run', server.id, {
      name: server.name,
      images: req.images.length,
      volumes: req.volumes.length,
      containers: req.containers.length,
      system: req.system,
    });
    const results: TidyRunResponse['results'] = [];
    let freed = 0;

    // Containers first: an image or volume they used is free afterwards, and the lists
    // below are read fresh after these removals.
    const eligible = new Set(this.stopped(server.id).map((r) => r.id));
    for (const id of req.containers) {
      const row = this.d.containers.row(id);
      let outcome: TidyOutcome;
      if (!row || row.serverId !== server.id) outcome = 'gone';
      else if (untouchable(this.d, row)) outcome = 'protected';
      else if (RUNNING_STATES.has(row.state)) outcome = 'running';
      // Same rule as the preview: only containers stopped cleanly (status off).
      else if (!eligible.has(row.id)) outcome = 'not_offered';
      else {
        outcome = await this.remove('tidy.container.remove', row.id, { name: row.name }, () =>
          this.d.hub.call(
            server.id,
            'container.remove',
            // Never the anonymous volumes: only what was selected goes.
            { id: row.dockerId, removeVolumes: false },
            { timeoutMs: REMOVE_TIMEOUT_MS },
          ),
        );
        if (outcome === 'done') this.d.containers.forget(row.id);
      }
      results.push({ kind: 'container', ref: id, outcome });
    }

    if (req.images.length > 0) {
      // Fresh list right before removing: what is used by now stays.
      const fresh = new Map((await this.images(server.id)).map((i) => [i.id, i]));
      for (const id of req.images) {
        const img = fresh.get(id);
        let outcome: TidyOutcome;
        if (!img) outcome = 'gone';
        else if (img.protected) outcome = 'protected';
        else if (img.containers > 0) outcome = 'in_use';
        else {
          outcome = await this.remove(
            'tidy.image.remove',
            server.id,
            { image: imageLabel(img) },
            () =>
              this.d.hub.call(server.id, 'image.remove', { id }, { timeoutMs: REMOVE_TIMEOUT_MS }),
          );
          if (outcome === 'done') freed += img.sizeBytes;
        }
        results.push({ kind: 'image', ref: id, outcome });
      }
    }

    if (req.volumes.length > 0) {
      const fresh = new Map((await this.volumes(server.id)).map((v) => [v.name, v]));
      for (const name of req.volumes) {
        const vol = fresh.get(name);
        let outcome: TidyOutcome;
        if (!vol) outcome = 'gone';
        else if (vol.protected) outcome = 'protected';
        else if (vol.containers.length > 0) outcome = 'in_use';
        else {
          outcome = await this.remove('tidy.volume.remove', server.id, { volume: name }, () =>
            this.d.hub.call(server.id, 'volume.remove', { name }, { timeoutMs: REMOVE_TIMEOUT_MS }),
          );
          if (outcome === 'done') freed += vol.sizeBytes ?? 0;
        }
        results.push({ kind: 'volume', ref: name, outcome });
      }
    }

    if (req.system.length > 0) {
      let outcome: TidyOutcome = 'done';
      this.audit('tidy.system', server.id, { items: req.system });
      try {
        const data = await this.d.hub.call(
          server.id,
          'system.cleanup',
          { items: req.system },
          { timeoutMs: CLEANUP_TIMEOUT_MS },
        );
        const p = cleanupDataSchema.safeParse(data);
        if (p.success) freed += p.data.freedBytes;
      } catch (err) {
        outcome = 'failed';
        this.audit('tidy.system_failed', server.id, {
          error: err instanceof RpcError ? err.code : 'error',
        });
      }
      for (const kind of req.system) results.push({ kind: 'system', ref: kind, outcome });
    }

    this.audit('tidy.done', server.id, {
      done: results.filter((r) => r.outcome === 'done').length,
      freedBytes: freed,
    });
    return { results, freedBytes: freed };
  }
}

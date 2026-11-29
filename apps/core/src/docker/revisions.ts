import { createHash, randomBytes } from 'node:crypto';
import {
  isSecretEnvKey,
  lineDiff,
  looksLikeSecretValue,
  redactSecretText,
  STACK_REVISIONS_MAX,
  stackRevisionSchema,
  type StackImages,
  type StackPreviewResponse,
  type StackRevision,
  type StackRevisionReason,
  type StackServiceState,
  type StackSnapshotData,
  stackSnapshotDataSchema,
} from '@hz/shared';
import type { AgentHub } from '../agents/hub.js';
import type { Db } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import { dockerHttpError } from './routes.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { settings } from '../db/schema.js';
import { inArray, like } from 'drizzle-orm';

/**
 * Stack revisions (M24), kept in the settings store under
 * `stack.revisions.<serverId>.<project>` (newest first, at most STACK_REVISIONS_MAX).
 * No new table: the history is small and only ever read per stack.
 *
 * Every snapshot from an agent is redacted again here (defense in depth): compose
 * text through redactSecretText, every .env value with a secret key or a
 * secret-looking value becomes null.
 */

/** Total compose text per revision; larger files are not stored (images still are). */
export const REVISION_FILES_MAX_BYTES = 256 * 1024;

const key = (serverId: string, project: string) => `stack.revisions.${serverId}.${project}`;

/** The snapshot with every secret removed (again). */
export function sanitizeSnapshot(s: StackSnapshotData): StackSnapshotData {
  return {
    ...s,
    files: s.files.map((f) => ({ name: f.name, text: redactSecretText(f.text) })),
    env:
      s.env?.map((e) => {
        const secret = e.secret || isSecretEnvKey(e.key) || looksLikeSecretValue(e.value ?? '');
        return { key: e.key, value: secret ? null : e.value, secret };
      }) ?? null,
  };
}

function hashOf(r: Omit<StackRevision, 'id' | 'createdAt' | 'reason' | 'status' | 'contentHash'>) {
  const services = r.services.map((s) => [s.service, s.image, s.digest]);
  return createHash('sha256')
    .update(JSON.stringify([r.files, r.filesOmitted, r.env, services, r.override]))
    .digest('hex');
}

export class RevisionStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number,
  ) {}

  list(serverId: string, project: string): StackRevision[] {
    const raw = readSetting(this.db, key(serverId, project));
    if (!Array.isArray(raw)) return [];
    const out: StackRevision[] = [];
    for (const r of raw) {
      const p = stackRevisionSchema.safeParse(r);
      if (p.success) out.push(p.data);
    }
    return out.slice(0, STACK_REVISIONS_MAX);
  }

  get(serverId: string, project: string, id: string): StackRevision | undefined {
    return this.list(serverId, project).find((r) => r.id === id);
  }

  private save(serverId: string, project: string, list: StackRevision[]): void {
    writeSetting(this.db, key(serverId, project), list.slice(0, STACK_REVISIONS_MAX), this.now());
  }

  /**
   * Stores a snapshot as the newest revision. The same state as the newest one is
   * not stored again (its status is updated instead). Returns the revision.
   */
  record(
    serverId: string,
    project: string,
    snapshot: StackSnapshotData,
    reason: StackRevisionReason,
    status: StackRevision['status'],
  ): StackRevision {
    const clean = sanitizeSnapshot(snapshot);
    const size = clean.files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
    const filesOmitted = size > REVISION_FILES_MAX_BYTES;
    const body = {
      via: clean.via,
      workingDir: clean.workingDir,
      files: filesOmitted ? [] : clean.files,
      filesOmitted,
      env: clean.env,
      services: clean.services,
      override: clean.override,
    };
    const contentHash = hashOf(body);
    const list = this.list(serverId, project);
    const newest = list[0];
    if (newest && newest.contentHash === contentHash) {
      const updated = { ...newest, status: status === 'unknown' ? newest.status : status };
      this.save(serverId, project, [updated, ...list.slice(1)]);
      return updated;
    }
    const revision = stackRevisionSchema.parse({
      id: randomBytes(8).toString('hex'),
      createdAt: this.now(),
      reason,
      status,
      ...body,
      contentHash,
    });
    this.save(serverId, project, [revision, ...list]);
    return revision;
  }

  /** Stacks whose newest revision pins a service to a digest. */
  pinned(): { serverId: string; project: string }[] {
    const out: { serverId: string; project: string }[] = [];
    const rows = this.db
      .select({ key: settings.key })
      .from(settings)
      .where(like(settings.key, 'stack.revisions.%'))
      .all();
    for (const { key: k } of rows) {
      const m = /^stack\.revisions\.([A-Za-z0-9_-]{8,64})\.([a-z0-9][a-z0-9_-]{0,62})$/.exec(k);
      if (!m) continue;
      const [serverId, project] = [m[1] as string, m[2] as string];
      const newest = this.list(serverId, project)[0];
      if (Object.values(newest?.override ?? {}).some((r) => /@sha256:[0-9a-f]{64}$/.test(r))) {
        out.push({ serverId, project });
      }
    }
    return out;
  }

  /** Server deleted: drop every revision of its stacks. */
  forgetServer(serverId: string): void {
    const prefix = `stack.revisions.${serverId}.`;
    // LIKE narrows (its `_` is a wildcard), startsWith decides.
    const keys = this.db
      .select({ key: settings.key })
      .from(settings)
      .where(like(settings.key, `${prefix}%`))
      .all()
      .map((r) => r.key)
      .filter((k) => k.startsWith(prefix));
    if (keys.length > 0) this.db.delete(settings).where(inArray(settings.key, keys)).run();
  }

  setStatus(serverId: string, project: string, id: string, status: StackRevision['status']): void {
    const list = this.list(serverId, project);
    const i = list.findIndex((r) => r.id === id);
    if (i < 0) return;
    list[i] = { ...(list[i] as StackRevision), status };
    this.save(serverId, project, list);
  }
}

// ---- images and previews ------------------------------------------------------------------

/** Reference without tag and digest ("ghcr.io/x/app"). */
export function repoOf(ref: string): string {
  const noDigest = ref.split('@')[0] ?? ref;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

/** The exact image a service ran: `<ref without digest>@<digest>`, or null for local builds. */
export function pinnedRef(s: Pick<StackServiceState, 'image' | 'digest'>): string | null {
  if (!s.digest) return null;
  const base = s.image.split('@')[0] ?? s.image;
  return `${base}@${s.digest}`;
}

/** The image each service runs now (current override wins over the container's ref). */
export function effectiveImages(services: readonly StackServiceState[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of services) out[s.service] = s.image;
  return out;
}

/** Images that bring a revision back (every service on the digest it ran). */
export function revisionImages(
  rev: StackRevision,
  currentServices: ReadonlySet<string>,
): { images: StackImages; missing: string[] } {
  const images: Record<string, string> = {};
  const missing: string[] = [];
  for (const s of rev.services) {
    if (!currentServices.has(s.service)) continue;
    const ref = pinnedRef(s) ?? rev.override?.[s.service] ?? null;
    if (ref) images[s.service] = ref;
    else missing.push(s.service);
  }
  return { images, missing };
}

export function preview(
  current: StackSnapshotData,
  next: Record<string, string>,
  warnings: string[] = [],
): StackPreviewResponse {
  const before = effectiveImages(current.services);
  const names = [...new Set([...Object.keys(before), ...Object.keys(next)])].sort();
  const after: Record<string, string> = { ...before, ...next };
  const changes = names
    .filter((n) => before[n] !== undefined && after[n] !== before[n])
    .map((n) => ({ service: n, from: before[n] as string, to: after[n] as string }));
  const line = (m: Record<string, string>) =>
    names.filter((n) => m[n] !== undefined).map((n) => `${n}: ${m[n]}`);
  return {
    changes,
    diff: lineDiff(line(before), line(after)),
    warnings: warnings.slice(0, 20),
  };
}

/** Compose files differ between a revision and now (only images can be restored). */
export function filesChanged(rev: StackRevision, now: StackSnapshotData): boolean {
  if (rev.filesOmitted) return false;
  const a = JSON.stringify(rev.files);
  const b = JSON.stringify(sanitizeSnapshot(now).files);
  return a !== b;
}

export const SNAPSHOT_TIMEOUT_MS = 60_000;

/** stack.snapshot from the agent, validated (502 otherwise); errors as in M23. */
export async function agentSnapshot(
  hub: AgentHub,
  serverId: string,
  project: string,
): Promise<StackSnapshotData> {
  let data: unknown;
  try {
    data = await hub.call(
      serverId,
      'stack.snapshot',
      { project },
      { timeoutMs: SNAPSHOT_TIMEOUT_MS },
    );
  } catch (err) {
    throw dockerHttpError(err);
  }
  const parsed = stackSnapshotDataSchema.safeParse(data);
  if (!parsed.success) throw new HttpError(502, 'agent_error');
  return parsed.data;
}

export const allRunning = (s: StackSnapshotData): boolean =>
  s.services.length > 0 && s.services.every((x) => x.state === 'running');

/** Snapshot from the agent stored as a revision (good when every container runs). */
export async function recordFromAgent(
  hub: AgentHub,
  store: RevisionStore,
  serverId: string,
  project: string,
  reason: StackRevisionReason,
): Promise<{ snap: StackSnapshotData; revision: StackRevision }> {
  const snap = await agentSnapshot(hub, serverId, project);
  const revision = store.record(
    serverId,
    project,
    snap,
    reason,
    allRunning(snap) ? 'good' : 'unknown',
  );
  return { snap, revision };
}

import { constants } from 'node:fs';
import { mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import {
  isSecretEnvKey,
  looksLikeSecretValue,
  redactSecretText,
  STACK_ENV_MAX,
  STACK_FILE_MAX_BYTES,
  stackApplyDataSchema,
  stackImagesSchema,
  stackSnapshotDataSchema,
  type RpcParams,
  type StackApplyData,
  type StackEnvEntry,
  type StackFile,
  type StackImages,
  type StackServiceState,
  type StackSnapshotData,
} from '@hz/shared';
import { resolveHomelabPath } from '../paths.js';
import { waitHealthy, type WaitOptions } from '../update/replace.js';
import { writeFileAtomic } from './compose.js';
import { withDirLock } from './dir-lock.js';
import {
  COMPOSE_SERVICE_LABEL,
  containerName,
  dockerOf,
  isProtectedListed,
  type ListedContainer,
} from './docker-common.js';
import { parseEnv } from './game-common.js';
import {
  hostOp,
  hostPathProblem,
  insideOp,
  isInside,
  listProject,
  projectLocation,
  walkHostPath,
  type StackDocker,
} from './stack.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * stack.snapshot / stack.apply (M24, packages/shared agent-stack-revisions.ts).
 *
 * The images the Zentrale sets live only in the agent's own override file
 * <homelab root>/stack-overrides/<project>.yml (JSON, valid YAML), passed as the
 * last `-f` after the project's own files. The project's files and .env are only
 * ever read (O_NOFOLLOW, regular files, size cap), never written.
 */

export const OVERRIDE_DIR = 'stack-overrides';
const OVERRIDE_MAX_BYTES = 64 * 1024;
const MAX_SERVICES = 20;

interface RevisionDocker extends StackDocker {
  getImage(id: string): { inspect(): Promise<unknown> };
}

/** Opens without following a symlink, checks size and type on the handle, reads it. */
async function readNoFollow(file: string, max: number): Promise<string | null> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ActionError('bad_path', `${path.basename(file).slice(0, 80)} cannot be read`);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new ActionError('bad_path', `${path.basename(file).slice(0, 80)} is not a file`);
    }
    if (st.size > max) {
      throw new ActionError('failed', `${path.basename(file).slice(0, 80)} is too large`, false);
    }
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}

// ---- the override file ----------------------------------------------------------------

interface OverrideTarget {
  dir: string;
  file: string;
}

async function overrideTarget(ctx: ActionContext, project: string): Promise<OverrideTarget> {
  const check = await resolveHomelabPath(path.join(ctx.homelabRoot, OVERRIDE_DIR), ctx.homelabRoot);
  if (!check.ok) throw new ActionError('bad_path', `override dir: ${check.reason}`);
  return { dir: check.path, file: path.join(check.path, `${project}.yml`) };
}

/** Is `f` an override file of the agent (as written or below the real root)? */
async function isOverrideFile(f: string, ctx: ActionContext): Promise<boolean> {
  const nominal = path.join(ctx.homelabRoot, OVERRIDE_DIR);
  const real = await realpath(ctx.homelabRoot)
    .then((r) => path.join(r, OVERRIDE_DIR))
    .catch(() => nominal);
  const dir = path.dirname(f);
  return dir === nominal || dir === real;
}

export async function readOverride(file: string): Promise<StackImages | null> {
  const text = await readNoFollow(file, OVERRIDE_MAX_BYTES).catch(() => null);
  if (text === null) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (!services || typeof services !== 'object') return null;
  const images: Record<string, unknown> = {};
  for (const [name, svc] of Object.entries(services as Record<string, unknown>)) {
    images[name] = (svc as { image?: unknown } | null)?.image;
  }
  const parsed = stackImagesSchema.safeParse(images);
  return parsed.success ? parsed.data : null;
}

/** The override text for `images`: only `services.<name>.image`. */
export function overrideText(images: StackImages): string {
  const services: Record<string, { image: string }> = {};
  for (const name of Object.keys(images).sort()) {
    services[name] = { image: images[name] as string };
  }
  return `${JSON.stringify({ services }, null, 2)}\n`;
}

async function writeOverride(
  t: OverrideTarget,
  images: StackImages,
  ctx: ActionContext,
): Promise<void> {
  if (Object.keys(images).length === 0) {
    await unlink(t.file).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw new ActionError('failed', 'removing the override failed');
    });
    return;
  }
  try {
    await mkdir(t.dir, { recursive: true, mode: 0o750 });
  } catch {
    throw new ActionError('failed', 'creating the override dir failed');
  }
  // Check again after mkdir: nothing may have been swapped in meanwhile.
  const again = await resolveHomelabPath(t.dir, ctx.homelabRoot);
  if (!again.ok || again.path !== t.dir) throw new ActionError('bad_path', 'override dir changed');
  try {
    await writeFileAtomic(t.dir, path.basename(t.file), overrideText(images), 0o640);
  } catch (err) {
    if (err instanceof ActionError) throw err;
    throw new ActionError('failed', 'writing the override failed');
  }
}

// ---- snapshot ---------------------------------------------------------------------------

async function readProjectFile(
  f: string,
  inside: boolean,
  ctx: ActionContext,
): Promise<string | null> {
  if (inside) {
    const check = await resolveHomelabPath(f, ctx.homelabRoot);
    if (!check.ok)
      throw new ActionError('bad_path', `${path.basename(f).slice(0, 80)}: ${check.reason}`);
    return readNoFollow(check.path, STACK_FILE_MAX_BYTES);
  }
  const problem = hostPathProblem(f);
  if (problem) throw new ActionError('bad_path', `compose label: ${problem}`);
  const kind = await walkHostPath(ctx.host.hostRoot, f);
  if (kind === 'missing') return null;
  if (kind !== 'file') {
    throw new ActionError('bad_path', `${path.basename(f).slice(0, 80)} is not a regular file`);
  }
  return readNoFollow(path.join(ctx.host.hostRoot, f), STACK_FILE_MAX_BYTES);
}

export function envEntries(text: string): StackEnvEntry[] {
  const out: StackEnvEntry[] = [];
  for (const [key, value] of parseEnv(text)) {
    if (out.length >= STACK_ENV_MAX) break;
    const secret = isSecretEnvKey(key) || looksLikeSecretValue(value) || value.length > 1000;
    out.push({ key, value: secret ? null : value, secret });
  }
  return out;
}

const DIGEST = /@(sha256:[0-9a-f]{64})$/;

function repoOf(ref: string): string {
  const noDigest = ref.split('@')[0] ?? ref;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

async function digestOf(docker: RevisionDocker, c: ListedContainer): Promise<string | null> {
  const own = DIGEST.exec(c.Image ?? '');
  if (own) return own[1] as string;
  if (!c.ImageID) return null;
  let info: { RepoDigests?: unknown };
  try {
    info = (await docker.getImage(c.ImageID).inspect()) as typeof info;
  } catch {
    return null;
  }
  const list = Array.isArray(info.RepoDigests)
    ? info.RepoDigests.filter((d): d is string => typeof d === 'string')
    : [];
  const repo = repoOf(c.Image ?? '');
  const pick =
    list.find((d) => d.split('@')[0] === repo || d.split('@')[0]?.endsWith(`/${repo}`)) ?? list[0];
  const m = pick ? DIGEST.exec(pick) : null;
  return m ? (m[1] as string) : null;
}

function serviceOf(c: ListedContainer): string | null {
  const s = c.Labels?.[COMPOSE_SERVICE_LABEL];
  return typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(s) ? s : null;
}

async function checkedProject(docker: RevisionDocker, project: string): Promise<ListedContainer[]> {
  const containers = await listProject(docker, project);
  if (containers.length === 0) {
    throw new ActionError('not_found', 'compose project not found', false);
  }
  if (containers.some(isProtectedListed)) {
    throw new ActionError(
      'not_allowed',
      'the project contains the agent or the core and is never touched',
    );
  }
  return containers;
}

async function snapshotOf(
  docker: RevisionDocker,
  project: string,
  ctx: ActionContext,
): Promise<StackSnapshotData> {
  const containers = await checkedProject(docker, project);
  const { dir, files } = projectLocation(containers);
  const inside = await isInside(dir, ctx.homelabRoot);
  const out: StackFile[] = [];
  for (const f of files) {
    if (await isOverrideFile(f, ctx)) continue;
    const text = await readProjectFile(f, inside, ctx);
    if (text === null) continue;
    out.push({ name: path.basename(f).slice(0, 255), text: redactSecretText(text) });
  }
  const envText = await readProjectFile(path.join(dir, '.env'), inside, ctx).catch(() => null);
  const services: StackServiceState[] = [];
  const sorted = [...containers].sort((a, b) => containerName(a).localeCompare(containerName(b)));
  for (const c of sorted) {
    const service = serviceOf(c);
    if (!service || services.length >= MAX_SERVICES) continue;
    services.push({
      service,
      container: containerName(c),
      image: (c.Image ?? '').slice(0, 300),
      imageId: (c.ImageID ?? '').slice(0, 80),
      digest: await digestOf(docker, c),
      state: (c.State ?? 'unknown').slice(0, 20),
    });
  }
  const ov = await overrideTarget(ctx, project);
  return stackSnapshotDataSchema.parse({
    via: inside ? 'inside' : 'host',
    workingDir: dir.slice(0, 1024),
    files: out,
    env: envText === null ? null : envEntries(envText),
    services,
    override: await readOverride(ov.file),
  });
}

export async function stackSnapshot(
  params: RpcParams<'stack.snapshot'>,
  ctx: ActionContext,
): Promise<StackSnapshotData> {
  const docker = dockerOf<RevisionDocker>(ctx);
  return withDirLock(`stack:${params.project}`, () => snapshotOf(docker, params.project, ctx));
}

// ---- apply with health gate ---------------------------------------------------------------

type Gate = { ok: true } | { ok: false; reason: string };

interface InspectState {
  State?: { Status?: string; Running?: boolean; ExitCode?: number };
}

/** Every container of the project healthy (M17 waitHealthy) or exited with code 0. */
export async function healthGate(
  docker: RevisionDocker,
  project: string,
  wait: WaitOptions,
): Promise<Gate> {
  const containers = await listProject(docker, project);
  if (containers.length === 0) return { ok: false, reason: 'no container of the project runs' };
  const results = await Promise.all(
    containers.map(async (c): Promise<Gate> => {
      try {
        const info = (await docker.getContainer(c.Id).inspect()) as InspectState;
        const st = info.State ?? {};
        if (!st.Running && st.Status === 'exited' && st.ExitCode === 0) return { ok: true };
      } catch {
        return { ok: false, reason: `${containerName(c)} disappeared` };
      }
      // waitHealthy only inspects; the M17 type also lists the swap methods.
      const r = await waitHealthy(
        docker as unknown as Parameters<typeof waitHealthy>[0],
        c.Id,
        wait,
      );
      return r.ok ? r : { ok: false, reason: `${containerName(c)}: ${r.reason}` };
    }),
  );
  return results.find((r) => !r.ok) ?? { ok: true };
}

export async function stackApply(
  params: RpcParams<'stack.apply'>,
  ctx: ActionContext,
): Promise<StackApplyData> {
  const docker = dockerOf<RevisionDocker>(ctx);
  const { project } = params;
  return withDirLock(`stack:${project}`, async () => {
    const containers = await checkedProject(docker, project);
    const services = new Set(containers.map(serviceOf).filter((s): s is string => s !== null));
    for (const s of [...Object.keys(params.images), ...Object.keys(params.rollback ?? {})]) {
      if (!services.has(s)) throw new ActionError('invalid_params', 'unknown service');
    }
    const { dir, files } = projectLocation(containers);
    const inside = await isInside(dir, ctx.homelabRoot);
    if (!inside && ctx.hostExec !== 'nsenter' && ctx.hostExec !== 'direct') {
      throw new ActionError('failed', 'host commands are disabled', false);
    }
    const base: string[] = [];
    for (const f of files) if (!(await isOverrideFile(f, ctx))) base.push(f);
    if (base.length === 0)
      throw new ActionError('failed', 'the project has no compose files', false);
    const ov = await overrideTarget(ctx, project);
    const previous = await readOverride(ov.file);
    const rollback = params.rollback ?? previous ?? {};
    const wait = ctx.stackGate ?? {};

    // No separate pull: `up` pulls only images that are missing locally, so the
    // other services keep exactly the image they run and a rollback finds the old
    // images still on disk.
    const compose = async (op: 'up', images: StackImages): Promise<void> => {
      const use = Object.keys(images).length > 0 ? [...base, ov.file] : base;
      if (inside) await insideOp(op, project, dir, containers.length, docker, ctx, use);
      else await hostOp(op, project, dir, use, containers.length, ctx);
    };
    const snapshot = () => snapshotOf(docker, project, ctx).catch(() => null);
    const reasonOf = (err: unknown): string =>
      err instanceof ActionError ? err.message.slice(0, 200) : 'compose failed';

    let reason: string;
    try {
      await writeOverride(ov, params.images, ctx);
      await compose('up', params.images);
      const gate = await healthGate(docker, project, wait);
      if (gate.ok) {
        ctx.log.info('stack apply', { project, outcome: 'applied' });
        return stackApplyDataSchema.parse({
          outcome: 'applied',
          reason: null,
          snapshot: await snapshot(),
        });
      }
      reason = gate.reason;
    } catch (err) {
      reason = reasonOf(err);
    }
    ctx.log.warn('stack apply failed, rolling back', { project, reason });
    try {
      await writeOverride(ov, rollback, ctx);
      await compose('up', rollback);
      const gate = await healthGate(docker, project, wait);
      const outcome = gate.ok ? 'rolled_back' : 'rollback_failed';
      const why = gate.ok ? reason : `${reason}; rollback: ${gate.reason}`;
      ctx.log.warn('stack apply', { project, outcome });
      return stackApplyDataSchema.parse({
        outcome,
        reason: why.slice(0, 300),
        snapshot: await snapshot(),
      });
    } catch (err) {
      ctx.log.error('stack rollback failed', { project });
      return stackApplyDataSchema.parse({
        outcome: 'rollback_failed',
        reason: `${reason}; rollback: ${reasonOf(err)}`.slice(0, 300),
        snapshot: await snapshot(),
      });
    }
  });
}

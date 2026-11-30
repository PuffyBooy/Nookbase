import { lstat, mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  PROJECT_INSPECT_ENTRIES_MAX,
  PROJECT_INSPECT_FILE_MAX,
  PROJECT_INSPECT_FILES,
  gitBranchSchema,
  projectImageTag,
  projectImageTagSchema,
  projectNameSchema,
  projectRepoUrlSchema,
  shaSchema,
  type ProjectInspectData,
  type ProjectInspectFile,
  type ProjectStatusData,
  type RpcParams,
} from '@hz/shared';
import type { SpawnHandle, SpawnOptions } from '../exec.js';
import { resolveHomelabPath } from '../paths.js';
import type { StreamSink } from '../streams.js';
import { composeEnv, tail, writeFileAtomic } from './compose.js';
import { existingKeyPath } from './deploy-key.js';
import {
  checkOrigin,
  GIT,
  GIT_TIMEOUTS,
  gitArgs,
  gitEnv,
  OutputPipe,
  prepareDir,
  type GitProtocol,
} from './deploy.js';
import { acquireDirLock } from './dir-lock.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * M28 project actions (packages/shared/src/agent-projects.ts).
 *
 * - Every path is built from the validated project name below the real homelab root;
 *   projects/ and projects/<name>/ must be real directories (a symlink -> bad_path).
 * - git runs exactly as for deploy.run (hardened, no hooks, no credential helper,
 *   https/ssh only). Repository content is only ever *read* (git ls-tree / cat-file of
 *   fixed file names) and returned as data; nothing from the repository becomes part
 *   of an argument list here.
 * - The build is `docker build` with a fixed argument list (buildArgs): classic builder
 *   (DOCKER_BUILDKIT=0) so --memory/--memory-swap apply, --force-rm, no --network, no
 *   --build-arg, no --secret, no --ssh, no extra build contexts. The context is src/.
 */

export const PROJECTS_DIR = 'projects';
export const SRC_DIR = 'src';
export const GENERATED_DOCKERFILE = 'hz.Dockerfile';
export const COMPOSE_PROJECT_PREFIX = 'hzp-';
const INSPECT_FETCH_TIMEOUT_MS = GIT_TIMEOUTS.fetch;
const STATUS_LIMIT = 20;

export interface ProjectPaths {
  /** Real homelab root (no trailing slash). */
  root: string;
  projects: string;
  base: string;
  src: string;
  dockerfile: string;
  run: string;
}

/** The fixed paths of a project. `name` is validated again. */
export async function projectPaths(homelabRoot: string, name: string): Promise<ProjectPaths> {
  if (!projectNameSchema.safeParse(name).success)
    throw new ActionError('invalid_params', 'invalid project name');
  let root: string;
  try {
    root = await realpath(homelabRoot);
  } catch {
    throw new ActionError('bad_path', 'homelab root missing');
  }
  const projects = path.join(root, PROJECTS_DIR);
  const base = path.join(projects, name);
  return {
    root,
    projects,
    base,
    src: path.join(base, SRC_DIR),
    dockerfile: path.join(base, GENERATED_DOCKERFILE),
    run: path.join(base, `${COMPOSE_PROJECT_PREFIX}${name}`),
  };
}

/** A real directory at `p` (never a symlink), created when missing. */
async function ensureRealDir(p: string, root: string): Promise<void> {
  let st = await lstat(p).catch(() => null);
  if (!st) {
    try {
      // mkdir never follows a symlink at the last component (EEXIST instead).
      await mkdir(p, { mode: 0o750 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new ActionError('failed', 'creating the project directory failed');
    }
    st = await lstat(p).catch(() => null);
  }
  if (!st?.isDirectory() || st.isSymbolicLink())
    throw new ActionError('bad_path', 'project directory is not a real directory');
  const check = await resolveHomelabPath(p, root);
  if (!check.ok || check.path !== p) throw new ActionError('bad_path', 'project directory moved');
}

export async function ensureProjectDirs(paths: ProjectPaths): Promise<void> {
  await ensureRealDir(paths.projects, paths.root);
  await ensureRealDir(paths.base, paths.root);
}

/** URL rules on top of the schema; returns whether git needs ssh with a deploy key. */
export function checkProjectRepoUrl(url: string, keyName: string | undefined): boolean {
  if (!projectRepoUrlSchema.safeParse(url).success)
    throw new ActionError('invalid_params', 'invalid repoUrl');
  const ssh = url.startsWith('git@');
  if (ssh && !keyName) throw new ActionError('invalid_params', 'git@github.com URLs need keyName');
  if (!ssh && keyName)
    throw new ActionError('invalid_params', 'keyName needs a git@github.com URL');
  return ssh;
}

/** Subcommands of project.inspect. Branch and sha are validated before. */
export const PROJECT_GIT = {
  revParseBranch: (branch: string) => {
    if (!gitBranchSchema.safeParse(branch).success)
      throw new ActionError('invalid_params', 'invalid branch');
    return ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`];
  },
  commitType: (sha: string) => ['cat-file', '-t', checkedSha(sha)],
  tree: (sha: string) => ['ls-tree', '-z', '--full-tree', checkedSha(sha)],
  subTree: (sha: string, dir: 'public' | 'dist') => [
    'ls-tree',
    '-z',
    '--name-only',
    `${checkedSha(sha)}:${dir}`,
  ],
  size: (sha: string, file: ProjectInspectFile) => ['cat-file', '-s', `${checkedSha(sha)}:${file}`],
  blob: (sha: string, file: ProjectInspectFile) => [
    'cat-file',
    'blob',
    `${checkedSha(sha)}:${file}`,
  ],
} as const;

function checkedSha(sha: string): string {
  if (!shaSchema.safeParse(sha).success) throw new ActionError('invalid_params', 'invalid sha');
  return sha;
}

export interface TreeEntry {
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
}

/** Parses `git ls-tree -z` output ("<mode> <type> <object>\t<name>\0"). */
export function parseTree(out: string): TreeEntry[] {
  const list: TreeEntry[] = [];
  for (const rec of out.split('\0')) {
    if (rec === '') continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode = ''] = rec.slice(0, tab).split(' ');
    const name = rec.slice(tab + 1);
    if (name === '' || name.length > 255) continue;
    const type =
      mode === '040000'
        ? 'dir'
        : mode === '100644' || mode === '100755'
          ? 'file'
          : mode === '120000'
            ? 'link'
            : 'other';
    list.push({ name, type });
    if (list.length >= PROJECT_INSPECT_ENTRIES_MAX) break;
  }
  return list;
}

/** Text content usable for detection: UTF-8 without NUL. */
function textOf(s: string): string | null {
  return s.includes('\0') ? null : s;
}

export const NO_REDIRECTS = ['-c', 'http.followRedirects=false'] as const;

export type Git = (
  sub: readonly string[],
  timeoutMs?: number,
  maxBuffer?: number,
) => Promise<string>;

export function gitRunner(
  ctx: Pick<ActionContext, 'run'>,
  dir: string,
  keyFile: string | undefined,
  protocols: readonly GitProtocol[],
): Git {
  const env = gitEnv(dir, keyFile);
  return async (sub, timeoutMs = GIT_TIMEOUTS.local, maxBuffer) => {
    // A project link may be any https host: never follow a redirect to another one.
    const r = await ctx.run('git', gitArgs(dir, protocols, [...NO_REDIRECTS, ...sub]), {
      env,
      timeoutMs,
      ...(maxBuffer !== undefined ? { maxBuffer } : {}),
    });
    if (r.error === 'not_found') throw new ActionError('failed', 'git not available');
    if (r.error === 'timeout') throw new ActionError('timeout', `git ${sub[0] ?? ''} timed out`);
    if (r.error === 'output_too_large') throw new ActionError('failed', 'output too large');
    if (r.code !== 0) {
      throw new ActionError(
        sub[0] === 'fetch' ? 'failed' : 'not_found',
        `git ${sub[0] ?? ''} failed${sub[0] === 'fetch' && r.stderr ? `: ${tail(r.stderr, 200)}` : ''}`,
      );
    }
    return r.stdout;
  };
}

/** Reads the detection inputs of `sha` (no checkout). */
export async function readCommit(git: Git, sha: string): Promise<Omit<ProjectInspectData, 'sha'>> {
  const entries = parseTree(await git(PROJECT_GIT.tree(sha), GIT_TIMEOUTS.local, 4 * 1024 * 1024));
  const sub = { public: [] as string[], dist: [] as string[] };
  for (const dir of ['public', 'dist'] as const) {
    if (entries.some((e) => e.name === dir && e.type === 'dir')) {
      const out = await git(PROJECT_GIT.subTree(sha, dir), GIT_TIMEOUTS.local, 4 * 1024 * 1024);
      sub[dir] = out
        .split('\0')
        .filter((n) => n !== '' && n.length <= 255)
        .slice(0, PROJECT_INSPECT_ENTRIES_MAX);
    }
  }
  const files: Partial<Record<ProjectInspectFile, string>> = {};
  const tooLarge: ProjectInspectFile[] = [];
  for (const file of PROJECT_INSPECT_FILES) {
    // Only regular files: a symlink blob would only hold its target path.
    if (!entries.some((e) => e.name === file && e.type === 'file')) continue;
    const size = Number.parseInt((await git(PROJECT_GIT.size(sha, file))).trim(), 10);
    if (!Number.isFinite(size) || size > PROJECT_INSPECT_FILE_MAX) {
      tooLarge.push(file);
      continue;
    }
    const text = textOf(await git(PROJECT_GIT.blob(sha, file), GIT_TIMEOUTS.local, 128 * 1024));
    if (text !== null && text.length <= PROJECT_INSPECT_FILE_MAX) files[file] = text;
  }
  return { entries, sub, files, tooLarge };
}

/** Removes an existing src/ (real directory only) for `fresh`. */
async function removeSrc(paths: ProjectPaths): Promise<void> {
  const st = await lstat(paths.src).catch(() => null);
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new ActionError('bad_path', 'src is not a real directory');
  await rm(paths.src, { recursive: true, force: true });
}

export async function projectInspect(
  params: RpcParams<'project.inspect'>,
  ctx: ActionContext,
  protocols: readonly GitProtocol[] = ['https', 'ssh'],
): Promise<ProjectInspectData> {
  checkProjectRepoUrl(params.repoUrl, params.keyName);
  const keyFile = params.keyName ? await existingKeyPath(ctx.dataDir, params.keyName) : undefined;
  const paths = await projectPaths(ctx.homelabRoot, params.name);
  await ensureProjectDirs(paths);
  const release = acquireDirLock(paths.src);
  try {
    if (params.fresh) await removeSrc(paths);
    const { init } = await prepareDir(paths.src, ctx.homelabRoot);
    if (!init) await checkOrigin(paths.src, params.repoUrl, ctx, protocols);
    const git = gitRunner(ctx, paths.src, keyFile, protocols);
    if (init) {
      await git(GIT.init());
      await git(GIT.remoteAdd(params.repoUrl));
    }
    await git(GIT.fetch(), INSPECT_FETCH_TIMEOUT_MS);
    let sha: string;
    if (params.sha) {
      sha = checkedSha(params.sha);
      const type = (await git(PROJECT_GIT.commitType(sha))).trim();
      if (type !== 'commit') throw new ActionError('not_found', 'commit not found');
    } else {
      sha = (await git(PROJECT_GIT.revParseBranch(params.branch))).trim();
      if (!shaSchema.safeParse(sha).success) throw new ActionError('not_found', 'branch not found');
    }
    return { sha, ...(await readCommit(git, sha)) };
  } finally {
    release();
  }
}

// ---- build ------------------------------------------------------------------------------

/** The fixed `docker build` argument list. */
export function buildArgs(o: {
  name: string;
  sha: string;
  dockerfile: string;
  context: string;
  memoryMb: number;
}): string[] {
  if (!path.isAbsolute(o.dockerfile) || !path.isAbsolute(o.context))
    throw new ActionError('bad_path', 'paths must be absolute');
  const tag = projectImageTag(o.name, checkedSha(o.sha));
  if (!projectImageTagSchema.safeParse(tag).success)
    throw new ActionError('invalid_params', 'invalid image tag');
  const mem = `${Math.trunc(o.memoryMb)}m`;
  return [
    'build',
    '--file',
    o.dockerfile,
    '--tag',
    tag,
    '--label',
    `homelab.project=${o.name}`,
    '--label',
    `homelab.project.sha=${o.sha}`,
    '--memory',
    mem,
    '--memory-swap',
    mem,
    '--force-rm',
    '--',
    o.context,
  ];
}

/** src/Dockerfile must be a regular file directly in src/. Returns its path. */
async function repoDockerfile(paths: ProjectPaths): Promise<string> {
  const file = path.join(paths.src, 'Dockerfile');
  const st = await lstat(file).catch(() => null);
  if (!st) throw new ActionError('not_found', 'Dockerfile not found in the repository');
  if (!st.isFile()) throw new ActionError('bad_path', 'Dockerfile is not a regular file');
  const check = await resolveHomelabPath(file, paths.root);
  if (!check.ok || check.path !== file) throw new ActionError('bad_path', 'Dockerfile moved');
  return file;
}

class StepFailed extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface BuildJob {
  name: string;
  sha: string;
  paths: ProjectPaths;
  dockerfile: RpcParams<'project.build'>['dockerfile'];
  memoryMb: number;
  timeoutMs: number;
  protocols: readonly GitProtocol[];
}

/** Checkout + docker build into the sink. Never throws. */
export async function runBuild(job: BuildJob, ctx: ActionContext, sink: StreamSink): Promise<void> {
  const out = new OutputPipe(sink);
  let current: SpawnHandle | null = null;
  let cancelled = false;
  sink.onCancel(() => {
    cancelled = true;
    current?.kill();
    out.dispose();
  });
  const step = async (
    file: string,
    args: readonly string[],
    shown: string,
    opts: SpawnOptions,
  ): Promise<void> => {
    if (cancelled) throw new StepFailed(-1, 'cancelled');
    out.progress(`$ ${shown}`);
    const handle = ctx.spawn(
      file,
      args,
      { onStdout: (b) => out.push('stdout', b), onStderr: (b) => out.push('stderr', b) },
      opts,
    );
    current = handle;
    const r = await handle.done;
    current = null;
    out.flush();
    if (cancelled) throw new StepFailed(-1, 'cancelled');
    if (r.error === 'not_found') throw new StepFailed(127, `${file} not available`);
    if (r.error === 'timeout')
      throw new StepFailed(124, `${shown.split(' ')[0] ?? file} timed out`);
    if (r.error) throw new StepFailed(1, `${file} failed (${r.error})`);
    if (r.code !== 0) throw new StepFailed(r.code ?? 1, `${shown} failed (exit ${r.code ?? '?'})`);
  };

  try {
    const sub = GIT.checkout(job.sha);
    await step('git', gitArgs(job.paths.src, job.protocols, sub), 'git checkout', {
      env: gitEnv(job.paths.src),
      timeoutMs: GIT_TIMEOUTS.checkout,
    });
    let dockerfile: string;
    if (job.dockerfile.source === 'generated') {
      await writeFileAtomic(job.paths.base, GENERATED_DOCKERFILE, job.dockerfile.content, 0o644);
      dockerfile = job.paths.dockerfile;
    } else {
      dockerfile = await repoDockerfile(job.paths);
    }
    const args = buildArgs({
      name: job.name,
      sha: job.sha,
      dockerfile,
      context: job.paths.src,
      memoryMb: job.memoryMb,
    });
    await step('docker', args, `docker build ${projectImageTag(job.name, job.sha)}`, {
      env: { ...composeEnv(ctx.dockerSocket), DOCKER_BUILDKIT: '0' },
      timeoutMs: job.timeoutMs,
    });
    out.progress(`built ${projectImageTag(job.name, job.sha)}`);
    sink.end(0);
  } catch (err) {
    if (cancelled) return;
    const code = err instanceof StepFailed ? err.code : 1;
    const message =
      err instanceof StepFailed || err instanceof ActionError ? err.message : 'build failed';
    if (!(err instanceof StepFailed || err instanceof ActionError))
      ctx.log.error('project build failed', { error: err });
    out.progress(`error: ${message}`);
    sink.end(code === 0 ? 1 : code, message);
  } finally {
    out.dispose();
  }
}

export async function projectBuild(
  params: RpcParams<'project.build'>,
  ctx: ActionContext,
  rpcId: string,
  protocols: readonly GitProtocol[] = ['https', 'ssh'],
): Promise<{ streamId: string }> {
  checkedSha(params.sha);
  const paths = await projectPaths(ctx.homelabRoot, params.name);
  await ensureProjectDirs(paths);
  const release = acquireDirLock(paths.src);
  let started = false;
  try {
    const st = await lstat(path.join(paths.src, '.git')).catch(() => null);
    if (!st?.isDirectory()) throw new ActionError('not_found', 'repository not fetched yet');
    const sink = ctx.streams.open(rpcId);
    started = true;
    const job: BuildJob = {
      name: params.name,
      sha: params.sha,
      paths,
      dockerfile: params.dockerfile,
      memoryMb: params.memoryMb,
      timeoutMs: params.timeoutMin * 60_000,
      protocols,
    };
    void runBuild(job, ctx, sink).finally(release);
    return { streamId: rpcId };
  } finally {
    if (!started) release();
  }
}

// ---- status, prune, remove -----------------------------------------------------------------

interface ProjectDocker {
  listContainers(opts: { all: boolean; filters: string }): Promise<unknown[]>;
  getContainer(id: string): { inspect(): Promise<unknown> };
  listImages(opts: { filters: string }): Promise<unknown[]>;
  getImage(name: string): {
    remove(opts?: { force?: boolean; noprune?: boolean }): Promise<unknown>;
  };
}

function dockerOrFail(ctx: ActionContext): ProjectDocker {
  const d = ctx.host.docker as unknown as ProjectDocker | null;
  if (!d) throw new ActionError('failed', 'docker not available', false);
  return d;
}

interface Listed {
  Id?: string;
  Names?: string[] | null;
  State?: string;
  Labels?: Record<string, string> | null;
}
interface Inspected {
  RestartCount?: number;
  State?: { Running?: boolean; StartedAt?: string } | null;
}

async function projectContainers(docker: ProjectDocker, name: string): Promise<Listed[]> {
  try {
    return (await docker.listContainers({
      all: true,
      filters: JSON.stringify({
        label: [`com.docker.compose.project=${COMPOSE_PROJECT_PREFIX}${name}`],
      }),
    })) as Listed[];
  } catch {
    throw new ActionError('failed', 'docker not reachable');
  }
}

async function projectImages(docker: ProjectDocker, name: string): Promise<string[]> {
  let list: { RepoTags?: string[] | null }[];
  try {
    list = (await docker.listImages({
      filters: JSON.stringify({ reference: [`hz-project-${name}`] }),
    })) as { RepoTags?: string[] | null }[];
  } catch {
    throw new ActionError('failed', 'docker not reachable');
  }
  const prefix = `hz-project-${name}:`;
  return list
    .flatMap((i) => i.RepoTags ?? [])
    .filter((t) => t.startsWith(prefix) && projectImageTagSchema.safeParse(t).success)
    .slice(0, 100);
}

export async function projectStatus(
  params: RpcParams<'project.status'>,
  ctx: ActionContext,
): Promise<ProjectStatusData> {
  const docker = dockerOrFail(ctx);
  const listed = (await projectContainers(docker, params.name)).slice(0, STATUS_LIMIT);
  const containers: ProjectStatusData['containers'] = [];
  for (const c of listed) {
    let info: Inspected = {};
    try {
      info = (await docker.getContainer(c.Id ?? '').inspect()) as Inspected;
    } catch {
      // Removed meanwhile: report what the list said.
    }
    containers.push({
      name: (c.Names?.[0] ?? '').replace(/^\//, '').slice(0, 128),
      service: (c.Labels?.['com.docker.compose.service'] ?? '').slice(0, 64),
      state: (c.State ?? '').slice(0, 32),
      running: info.State?.Running === true,
      startedAt:
        typeof info.State?.StartedAt === 'string' ? info.State.StartedAt.slice(0, 40) : null,
      restartCount:
        typeof info.RestartCount === 'number' && info.RestartCount >= 0
          ? Math.trunc(info.RestartCount)
          : 0,
    });
  }
  return { containers, images: await projectImages(docker, params.name) };
}

export async function projectCleanup(
  params: RpcParams<'project.cleanup'>,
  ctx: ActionContext,
): Promise<{ removed: number }> {
  const docker = dockerOrFail(ctx);
  const keep = new Set(params.keep);
  let removed = 0;
  for (const tag of await projectImages(docker, params.name)) {
    if (keep.has(tag)) continue;
    try {
      // Without force: an image a container still uses stays.
      await docker.getImage(tag).remove({ force: false });
      removed += 1;
    } catch {
      // In use or already gone.
    }
  }
  return { removed };
}

export async function projectRemove(
  params: RpcParams<'project.remove'>,
  ctx: ActionContext,
): Promise<{ removed: boolean }> {
  if (params.confirmName !== params.name)
    throw new ActionError('confirm_mismatch', 'confirmName does not match');
  const docker = dockerOrFail(ctx);
  if ((await projectContainers(docker, params.name)).length > 0)
    throw new ActionError('not_allowed', 'containers of the project still exist');
  const paths = await projectPaths(ctx.homelabRoot, params.name);
  const release = acquireDirLock(paths.src);
  try {
    for (const tag of await projectImages(docker, params.name)) {
      await docker
        .getImage(tag)
        .remove({ force: false })
        .catch(() => undefined);
    }
    const st = await lstat(paths.base).catch(() => null);
    if (!st) return { removed: false };
    if (st.isSymbolicLink() || !st.isDirectory())
      throw new ActionError('bad_path', 'project directory is not a real directory');
    const check = await resolveHomelabPath(paths.base, paths.root);
    if (!check.ok || check.path !== paths.base)
      throw new ActionError('bad_path', 'project directory moved');
    await rm(paths.base, { recursive: true, force: true });
    return { removed: true };
  } finally {
    release();
  }
}

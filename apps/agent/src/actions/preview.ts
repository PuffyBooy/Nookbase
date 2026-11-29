import { lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { previewProjectSchema, type RpcParams } from '@hz/shared';
import { composeEnv, tail } from './compose.js';
import { withDirLock } from './dir-lock.js';
import { assertProjectNotProtected, type ProtectDocker } from './protected.js';
import { ActionError, type ActionContext } from './types.js';

/** Folder of all preview deploys below the homelab root. */
export const PREVIEWS_DIR = 'previews';
const REMOVE_TIMEOUT_MS = 5 * 60_000;

/**
 * M25: a preview lives in exactly <root>/previews/<project> (dir already
 * resolved with realpath by the dispatcher) and its project is pr-*.
 */
export function assertPreviewDir(dir: string, root: string, project: string): void {
  if (!previewProjectSchema.safeParse(project).success)
    throw new ActionError('invalid_params', 'preview project must be pr-<n>-<slug>');
  const rel = path.relative(root, dir);
  if (rel !== path.join(PREVIEWS_DIR, project))
    throw new ActionError('bad_path', 'preview dir must be previews/<project>');
}

/** Fixed arguments of `compose down` for a preview project (no files needed). */
export function previewDownArgs(project: string): string[] {
  return ['compose', '--ansi', 'never', '-p', project, 'down', '--remove-orphans', '--volumes'];
}

/**
 * deploy.remove: stops and removes a preview project (with its volumes) and
 * deletes its folder. Never any other project or folder.
 */
export async function deployRemove(
  params: RpcParams<'deploy.remove'>,
  ctx: ActionContext,
): Promise<{ removed: boolean }> {
  assertPreviewDir(params.dir, ctx.homelabRoot, params.project);
  return withDirLock(params.dir, async () => {
    const docker = ctx.host.docker as unknown as ProtectDocker | null;
    if (docker) await assertProjectNotProtected(docker, params.dir);
    const r = await ctx.run('docker', previewDownArgs(params.project), {
      timeoutMs: REMOVE_TIMEOUT_MS,
      env: composeEnv(ctx.dockerSocket),
    });
    if (r.error === 'not_found') throw new ActionError('failed', 'docker cli not available');
    if (r.error === 'timeout') throw new ActionError('timeout', 'compose down timed out');
    if (r.code !== 0)
      throw new ActionError('failed', `compose down failed: ${tail(r.stderr || r.stdout, 300)}`);
    // The folder: only a real directory that still resolves to the same place.
    const st = await lstat(params.dir).catch(() => null);
    if (st?.isDirectory()) {
      const real = await realpath(params.dir);
      if (real !== params.dir) throw new ActionError('bad_path', 'preview dir moved');
      assertPreviewDir(real, ctx.homelabRoot, params.project);
      await rm(real, { recursive: true, force: true });
    }
    return { removed: true };
  });
}

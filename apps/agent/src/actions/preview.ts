import { lstat, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { previewProjectSchema, type RpcParams } from '@hz/shared';
import { composeArgs, composeEnv, tail } from './compose.js';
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

export interface PreviewBinding {
  project: string;
  port: number;
  bindIp: string;
}

const CONFIG_TIMEOUT_MS = 2 * 60_000;
const CONFIG_MAX_BYTES = 4 * 1024 * 1024;

/** `docker compose config --format json` of the preview (resolves include, extends, env). */
export function previewConfigArgs(
  dir: string,
  files: readonly string[],
  project: string,
): string[] {
  const args = composeArgs('deploy', dir, files, project);
  // composeArgs ends with the deploy subcommand; config replaces it.
  const at = args.indexOf('up');
  return [...args.slice(0, at), 'config', '--format', 'json'];
}

/**
 * M25: a preview may publish ports only as <tailnet ip>:<assigned port>. Anything else
 * (`80:80`, `0.0.0.0:…`, a random host port, a range, host networking) is refused, so a
 * PR can never open a port on the LAN or the internet. Checked on the resolved config.
 */
export function assertPreviewPorts(config: unknown, b: PreviewBinding): void {
  const refuse = (why: string): never => {
    throw new ActionError('not_allowed', `preview refused: ${why}`);
  };
  if (!config || typeof config !== 'object') refuse('compose config unreadable');
  const services = (config as { services?: unknown }).services;
  if (!services || typeof services !== 'object') refuse('compose config has no services');
  for (const [name, raw] of Object.entries(services as Record<string, unknown>)) {
    const svc = (raw ?? {}) as { ports?: unknown; network_mode?: unknown; extra_hosts?: unknown };
    const label = name.slice(0, 60);
    if (typeof svc.network_mode === 'string' && svc.network_mode.startsWith('host'))
      refuse(`service ${label} uses host networking`);
    if (svc.ports === undefined || svc.ports === null) continue;
    if (!Array.isArray(svc.ports)) refuse(`service ${label}: ports unreadable`);
    for (const p of svc.ports as unknown[]) {
      const port = (p ?? {}) as { host_ip?: unknown; published?: unknown };
      const published = port.published === undefined ? '' : String(port.published);
      if (port.host_ip !== b.bindIp || published !== String(b.port))
        refuse(
          `service ${label} must publish ports only as ${b.bindIp}:${b.port}:<port> (use \${HZ_PREVIEW_HOST}:\${HZ_PREVIEW_PORT}:<port>)`,
        );
    }
  }
}

/** Runs `compose config` for the preview and checks its ports before anything starts. */
export async function checkPreviewCompose(
  dir: string,
  files: readonly string[],
  b: PreviewBinding,
  ctx: Pick<ActionContext, 'run' | 'dockerSocket'>,
): Promise<void> {
  const r = await ctx.run('docker', previewConfigArgs(dir, files, b.project), {
    timeoutMs: CONFIG_TIMEOUT_MS,
    env: {
      ...composeEnv(ctx.dockerSocket),
      HZ_PREVIEW_HOST: b.bindIp,
      HZ_PREVIEW_PORT: String(b.port),
    },
  });
  if (r.error === 'not_found') throw new ActionError('failed', 'docker cli not available');
  if (r.error === 'timeout') throw new ActionError('timeout', 'compose config timed out');
  if (r.code !== 0)
    throw new ActionError('failed', `compose config failed: ${tail(r.stderr || r.stdout, 300)}`);
  if (r.stdout.length > CONFIG_MAX_BYTES)
    throw new ActionError('failed', 'compose config too large');
  let json: unknown;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new ActionError('failed', 'compose config unreadable');
  }
  assertPreviewPorts(json, b);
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

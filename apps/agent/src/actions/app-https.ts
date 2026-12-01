import { appHttpsDataSchema, type AppHttpsData, type RpcParams } from '@hz/shared';
import { TAILSCALE_SERVE_STATUS, TAILSCALE_STATUS } from '../exec.js';
import { resolveAppDir } from './app-remove.js';
import { LABEL_DIR } from './compose-guard.js';
import { nodeOf } from './share.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * app.https (M43, 2026-12-01): shares one loopback port of an installed app as
 * HTTPS on the tailnet with the host's `tailscale serve`, so the admin needs no
 * command line (the Firefly Data Importer has no login and listens on 127.0.0.1
 * only; the bank redirect of Enable Banking needs HTTPS).
 *
 * - The app folder is built from the validated appId (resolveAppDir).
 * - On: a running container of that compose project must publish exactly
 *   127.0.0.1:<port>/tcp; anything else (another app's port, the core, a port on
 *   the tailnet IP) is refused. No docker = refused (fail closed).
 * - The HTTPS port (8443-8499, never 443) must be free or already serve exactly
 *   http://127.0.0.1:<port>; a port used for anything else is never taken over.
 * - Off removes the handler only when it proxies exactly to http://127.0.0.1:<port>
 *   (the core sends only ports it stored when it switched the share on).
 * - Only fixed argv (exec.ts isTailscaleCall); funnel is never touched.
 */

const SERVE_TIMEOUT_MS = 20_000;

interface ListDocker {
  listContainers(opts: { all: boolean; filters: string }): Promise<unknown[]>;
}

function obj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** True when a container in `list` publishes 127.0.0.1:<port>/tcp. */
export function publishesLoopback(list: readonly unknown[], port: number): boolean {
  return list.some((c) => {
    const ports = obj(c)?.['Ports'];
    if (!Array.isArray(ports)) return false;
    return ports.some((p) => {
      const o = obj(p);
      return o?.['IP'] === '127.0.0.1' && o['PublicPort'] === port && o['Type'] === 'tcp';
    });
  });
}

/**
 * What `tailscale serve status --json` serves on `httpsPort`:
 * 'free', 'ours' (exactly one handler "/" proxying to `target`) or 'other'.
 */
export function serveState(
  json: unknown,
  httpsPort: number,
  target: string,
): 'free' | 'ours' | 'other' {
  const root = obj(json);
  if (root === null) return 'free';
  // A foreground `tailscale serve` (other session) on the port is never ours.
  const fg = obj(root['Foreground']);
  if (fg && Object.values(fg).some((sub) => serveState(sub, httpsPort, '') !== 'free')) {
    return 'other';
  }
  const tcp = obj(root['TCP']);
  const web = obj(root['Web']);
  const suffix = `:${httpsPort}`;
  const hosts = web ? Object.keys(web).filter((k) => k.endsWith(suffix)) : [];
  const tcpEntry = tcp?.[String(httpsPort)];
  if (hosts.length === 0) return tcpEntry === undefined ? 'free' : 'other';
  if (tcpEntry !== undefined && obj(tcpEntry)?.['HTTPS'] !== true) return 'other';
  for (const h of hosts) {
    const handlers = obj(obj(web?.[h])?.['Handlers']);
    if (handlers === null) return 'other';
    const keys = Object.keys(handlers);
    if (keys.length !== 1 || keys[0] !== '/') return 'other';
    const root0 = obj(handlers['/']);
    if (root0 === null || root0['Proxy'] !== target || Object.keys(root0).length !== 1) {
      return 'other';
    }
  }
  // Funnel on that port (set by someone else) is not ours to keep.
  const funnel = obj(root['AllowFunnel']);
  if (funnel && hosts.some((h) => funnel[h] === true)) return 'other';
  return 'ours';
}

async function hostTailscale(ctx: ActionContext, args: readonly string[]) {
  const r = await ctx.host.exec('tailscale', args, { timeoutMs: SERVE_TIMEOUT_MS });
  if (r.error === 'not_found') throw new ActionError('failed', 'tailscale not found on the host');
  if (r.error === 'timeout') throw new ActionError('timeout', 'tailscale did not answer');
  return r;
}

async function currentState(
  ctx: ActionContext,
  httpsPort: number,
  target: string,
): Promise<'free' | 'ours' | 'other'> {
  const r = await hostTailscale(ctx, TAILSCALE_SERVE_STATUS);
  if (r.code !== 0) throw new ActionError('failed', 'tailscale serve status failed');
  const text = r.stdout.trim();
  return serveState(text === '' ? {} : parseJson(text), httpsPort, target);
}

async function dnsName(ctx: ActionContext): Promise<string | null> {
  try {
    const r = await hostTailscale(ctx, TAILSCALE_STATUS);
    if (r.code !== 0) return null;
    const name = nodeOf(parseJson(r.stdout)).dnsName;
    return appHttpsDataSchema.shape.dnsName.safeParse(name).success ? name : null;
  } catch {
    return null;
  }
}

export async function appHttps(
  p: RpcParams<'app.https'>,
  ctx: ActionContext,
): Promise<AppHttpsData> {
  const target = `http://127.0.0.1:${p.port}`;
  const httpsFlag = `--https=${p.httpsPort}`;

  if (!p.enable) {
    const st = await currentState(ctx, p.httpsPort, target);
    if (st === 'ours') {
      const r = await hostTailscale(ctx, ['serve', httpsFlag, 'off']);
      if (r.code !== 0) throw new ActionError('failed', 'tailscale serve off failed');
      ctx.log.info('app https off', { appId: p.appId, httpsPort: p.httpsPort });
    }
    return appHttpsDataSchema.parse({ enabled: false, dnsName: await dnsName(ctx) });
  }

  const dir = await resolveAppDir(p.appId, ctx.homelabRoot);
  if (dir === null) throw new ActionError('not_found', 'app folder not found', false);
  const docker = ctx.host.docker as unknown as ListDocker | null;
  if (!docker) throw new ActionError('failed', 'docker not available');
  let list: unknown[];
  try {
    list = await docker.listContainers({
      all: false,
      filters: JSON.stringify({ label: [`${LABEL_DIR}=${dir}`] }),
    });
  } catch {
    throw new ActionError('failed', 'docker not available');
  }
  if (!publishesLoopback(list, p.port)) {
    throw new ActionError('not_found', 'app does not run on this loopback port', false);
  }

  const st = await currentState(ctx, p.httpsPort, target);
  if (st === 'other') throw new ActionError('busy', 'https port is used by something else', false);
  if (st === 'free') {
    const r = await hostTailscale(ctx, ['serve', '--bg', httpsFlag, target]);
    if (r.code !== 0) {
      throw new ActionError('failed', 'tailscale serve failed (HTTPS enabled in the tailnet?)');
    }
    ctx.log.info('app https on', { appId: p.appId, httpsPort: p.httpsPort, port: p.port });
  }
  return appHttpsDataSchema.parse({ enabled: true, dnsName: await dnsName(ctx) });
}

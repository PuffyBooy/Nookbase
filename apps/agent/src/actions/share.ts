import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename } from 'node:fs/promises';
import path from 'node:path';
import {
  SHARE_NODE_HOSTNAME,
  shareStatusDataSchema,
  type RpcParams,
  type ShareStatusData,
} from '@hz/shared';
import { TAILSCALE_FUNNEL_STATUS } from '../exec.js';
import { resolveHomelabPath } from '../paths.js';
import { composeArgs, composeEnv, COMPOSE_TIMEOUTS, writeFileAtomic } from './compose.js';
import { withDirLock } from './dir-lock.js';
import { removeTree } from './game-remove.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * M26 share gateway node (Weg A, Tailscale Funnel): share.install, share.remove,
 * share.status. See packages/shared/src/agent-share.ts for the rules.
 *
 * The stack lives in <root>/share/ (production: /opt/homelab/share/) and is always the
 * fixed one below: a Tailscale sidecar that is its own node `hz-share` and a gateway
 * container (apps/share) in the sidecar's network namespace. The sidecar serves only
 * `/s/` on port 443 (serve.json) and has Funnel on for exactly that; everything else
 * answers 404 at Tailscale already. The core never sends compose text, images or paths.
 */

export const SHARE_DIR_NAME = 'share';
export const SHARE_PROJECT = 'hz-share';
export const SHARE_COMPOSE_FILE = 'compose.yml';
/** Env of the sidecar (TS_AUTHKEY, only until the first start). */
export const SHARE_TS_ENV = 'tailscale.env';
/** Env of the gateway (core URL, gateway token). */
export const SHARE_GATEWAY_ENV = 'gateway.env';
export const SHARE_SERVE_FILE = 'serve.json';
/** Pinned images. The gateway is our own image (multi-arch, .github/workflows/images.yml). */
export const SHARE_TAILSCALE_IMAGE = 'tailscale/tailscale:v1.76.6';
const SHARE_GATEWAY_REPO = 'ghcr.io/puffybooy/homelab-share';
/** Tags the image workflow pushes: v1.2.3 (release) or sha-<short> (main). Bounded. */
const IMAGE_TAG_RE = /^(?:v\d{1,4}\.\d{1,4}\.\d{1,4}(?:[.-][0-9A-Za-z.-]{1,32})?|sha-[0-9a-f]{7})$/;

/**
 * The gateway image of the same build as this agent (both come from one images.yml run,
 * which bakes the tag into the agent image as HZ_AGENT_IMAGE_VERSION). A local build
 * without a version falls back to :latest.
 */
export function shareGatewayImage(version: string | undefined): string {
  return `${SHARE_GATEWAY_REPO}:${version !== undefined && IMAGE_TAG_RE.test(version) ? version : 'latest'}`;
}

/** The fixed compose file. Nothing in it comes from the core. */
export const shareCompose = (
  gatewayImage: string,
): string => `# Written by the homelab agent (share.install, M26). Do not edit: a re-install overwrites it.
# Tailscale sidecar = own node "${SHARE_NODE_HOSTNAME}" (tag:homelab-share) with Funnel for /s/ only,
# gateway (apps/share) in its network namespace on 127.0.0.1:8090.
name: ${SHARE_PROJECT}

services:
  tailscale:
    image: ${SHARE_TAILSCALE_IMAGE}
    hostname: ${SHARE_NODE_HOSTNAME}
    restart: unless-stopped
    env_file:
      - path: ./${SHARE_TS_ENV}
        required: false
    environment:
      TS_STATE_DIR: /var/lib/tailscale
      TS_SERVE_CONFIG: /config/serve.json
      TS_USERSPACE: 'false'
      TS_ACCEPT_DNS: 'true'
    volumes:
      - ts-state:/var/lib/tailscale
      - ./${SHARE_SERVE_FILE}:/config/serve.json:ro
    devices:
      - /dev/net/tun:/dev/net/tun
    cap_add:
      - NET_ADMIN
      - NET_RAW
    security_opt:
      - no-new-privileges:true
    mem_limit: 256m
    pids_limit: 128
    labels:
      hz.share: 'tailscale'

  gateway:
    image: ${gatewayImage}
    restart: unless-stopped
    network_mode: service:tailscale
    depends_on:
      - tailscale
    env_file:
      - path: ./${SHARE_GATEWAY_ENV}
        required: true
    environment:
      HZ_SHARE_HOST: 127.0.0.1
      HZ_SHARE_PORT: 8090
      HZ_SHARE_UI_DIR: /app/dist/ui
    read_only: true
    tmpfs:
      - /tmp:size=8m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    mem_limit: 256m
    pids_limit: 128
    labels:
      hz.share: 'gateway'
    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: '3'

volumes:
  ts-state:
`;

/**
 * Tailscale serve config: HTTPS on 443, only the path /s/ goes to the gateway, Funnel on
 * for exactly this. ${TS_CERT_DOMAIN} is filled in by the Tailscale container itself.
 */
export const SHARE_SERVE_CONFIG = `${JSON.stringify(
  {
    TCP: { '443': { HTTPS: true } },
    Web: {
      '${TS_CERT_DOMAIN}:443': { Handlers: { '/s/': { Proxy: 'http://127.0.0.1:8090/s/' } } },
    },
    AllowFunnel: { '${TS_CERT_DOMAIN}:443': true },
  },
  null,
  2,
)}\n`;

function assertAllowed(ctx: ActionContext): void {
  if (ctx.allowShare !== true) {
    throw new ActionError('not_allowed', 'share gateway is disabled on this server');
  }
}

/** Real path of <root>/share (created when `create`), exactly one level below the root. */
async function shareDir(root: string, create: boolean): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    throw new ActionError('bad_path', 'homelab root missing');
  }
  const dir = path.join(realRoot, SHARE_DIR_NAME);
  let st = await lstat(dir).catch(() => null);
  if (!st && create) {
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch {
      throw new ActionError('failed', 'creating the share folder failed');
    }
    st = await lstat(dir).catch(() => null);
  }
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ActionError('bad_path', 'share folder is not a directory');
  }
  const check = await resolveHomelabPath(dir, root);
  if (!check.ok || check.path !== dir || path.dirname(check.path) !== realRoot) {
    throw new ActionError('bad_path', 'share folder must be /opt/homelab/share');
  }
  return dir;
}

function envLine(key: string, value: string): string {
  // Values are checked by the schemas (no quotes, spaces or newlines possible).
  return `${key}=${value}\n`;
}

async function compose(
  ctx: ActionContext,
  dir: string,
  sub: 'up' | 'down' | 'remove',
): Promise<void> {
  const args = composeArgs(sub, dir, path.join(dir, SHARE_COMPOSE_FILE), SHARE_PROJECT);
  const r = await ctx.run('docker', args, {
    timeoutMs: COMPOSE_TIMEOUTS[sub],
    env: composeEnv(ctx.dockerSocket),
  });
  if (r.error === 'not_found') throw new ActionError('failed', 'docker cli not available');
  if (r.error === 'timeout') throw new ActionError('timeout', `compose ${sub} timed out`);
  // Fixed text only: compose output is never passed on (it could quote the env files).
  if (r.code !== 0) throw new ActionError('failed', `compose ${sub} failed`);
}

export async function shareInstall(
  p: RpcParams<'share.install'>,
  ctx: ActionContext,
): Promise<{ ok: true }> {
  assertAllowed(ctx);
  const dir = await shareDir(ctx.homelabRoot, true);
  if (dir === null) throw new ActionError('failed', 'creating the share folder failed');
  return withDirLock(dir, async () => {
    try {
      await writeFileAtomic(
        dir,
        SHARE_COMPOSE_FILE,
        shareCompose(shareGatewayImage(ctx.imageVersion)),
        0o640,
      );
      await writeFileAtomic(dir, SHARE_SERVE_FILE, SHARE_SERVE_CONFIG, 0o640);
      await writeFileAtomic(
        dir,
        SHARE_GATEWAY_ENV,
        envLine('HZ_SHARE_CORE_URL', p.coreUrl) + envLine('HZ_SHARE_GATEWAY_TOKEN', p.gatewayToken),
        0o600,
      );
      await writeFileAtomic(
        dir,
        SHARE_TS_ENV,
        p.authKey === undefined ? '' : envLine('TS_AUTHKEY', p.authKey),
        0o600,
      );
    } catch (err) {
      if (err instanceof ActionError) throw err;
      throw new ActionError('failed', 'writing the share files failed');
    }
    await compose(ctx, dir, 'up');
    // The key is single-use and the node state lives in the volume: drop it from disk.
    if (p.authKey !== undefined) {
      await writeFileAtomic(dir, SHARE_TS_ENV, '', 0o600).catch(() => undefined);
    }
    ctx.log.info('share gateway installed', { project: SHARE_PROJECT });
    return { ok: true as const };
  });
}

/**
 * The gateway image is the one of this agent's build. After an agent update the installed
 * stack would keep the old gateway (old share page, old API routes): on start, an
 * installed stack whose compose file differs from this build's is rewritten and started
 * again. Env files and the node state stay. Never installs anything that is not there.
 */
export async function shareRefresh(ctx: ActionContext): Promise<'refreshed' | 'current' | 'none'> {
  if (ctx.allowShare !== true) return 'none';
  const dir = await shareDir(ctx.homelabRoot, false).catch(() => null);
  if (dir === null) return 'none';
  return withDirLock(dir, async () => {
    const file = path.join(dir, SHARE_COMPOSE_FILE);
    const cur = await readFile(file, 'utf8').catch(() => null);
    if (cur === null) return 'none';
    const want = shareCompose(shareGatewayImage(ctx.imageVersion));
    if (cur === want) return 'current';
    await writeFileAtomic(dir, SHARE_COMPOSE_FILE, want, 0o640);
    await compose(ctx, dir, 'up');
    ctx.log.info('share gateway updated to this build', { project: SHARE_PROJECT });
    return 'refreshed' as const;
  });
}

export async function shareRemove(
  _p: RpcParams<'share.remove'>,
  ctx: ActionContext,
): Promise<{ removed: boolean }> {
  assertAllowed(ctx);
  const dir = await shareDir(ctx.homelabRoot, false);
  if (dir === null) return { removed: false };
  return withDirLock(dir, async () => {
    const hasCompose = await lstat(path.join(dir, SHARE_COMPOSE_FILE)).catch(() => null);
    // down --volumes: the node state goes too, the node cannot come back by itself.
    if (hasCompose?.isFile()) await compose(ctx, dir, 'remove');
    const again = await shareDir(ctx.homelabRoot, false);
    if (again !== dir) throw new ActionError('bad_path', 'share folder changed meanwhile');
    const st = await lstat(dir);
    const trash = path.join(
      path.dirname(dir),
      `.${SHARE_DIR_NAME}.removing-${randomBytes(4).toString('hex')}`,
    );
    try {
      await rename(dir, trash);
      await removeTree(trash, st.dev);
    } catch (err) {
      if (err instanceof ActionError) throw err;
      throw new ActionError('failed', 'removing the share folder failed');
    }
    ctx.log.info('share gateway removed', { project: SHARE_PROJECT });
    return { removed: true };
  });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** `tailscale funnel status --json`: any AllowFunnel entry set to true. */
export function funnelOn(json: unknown): boolean {
  const allow = obj(obj(json)?.['AllowFunnel']);
  return allow !== null && Object.values(allow).some((v) => v === true);
}

/** `tailscale status --json` of the sidecar: online, DNS name and IPs of the node itself. */
export function nodeOf(json: unknown): { online: boolean; dnsName: string | null; ips: string[] } {
  const root = obj(json);
  const self = obj(root?.['Self']);
  const dns = typeof self?.['DNSName'] === 'string' ? self['DNSName'].replace(/\.$/, '') : '';
  const ips = Array.isArray(self?.['TailscaleIPs'])
    ? (self['TailscaleIPs'] as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  return {
    online: root?.['BackendState'] === 'Running' && self?.['Online'] !== false,
    dnsName: /^[a-z0-9.-]+\.ts\.net$/.test(dns.toLowerCase()) ? dns.toLowerCase() : null,
    ips: ips.slice(0, 4),
  };
}

/** The only commands run in the sidecar (read-only). */
const SIDECAR_ARGS = {
  status: ['status', '--json'],
  funnel: ['funnel', 'status', '--json'],
} as const;

async function sidecar(ctx: ActionContext, dir: string, which: keyof typeof SIDECAR_ARGS) {
  // `docker compose exec` into the sidecar of our own project, fixed argv only.
  const args = SIDECAR_ARGS[which];
  return ctx.run(
    'docker',
    [
      'compose',
      '--ansi',
      'never',
      '--project-directory',
      dir,
      '-p',
      SHARE_PROJECT,
      '-f',
      path.join(dir, SHARE_COMPOSE_FILE),
      'exec',
      '-T',
      'tailscale',
      'tailscale',
      ...args,
    ],
    { timeoutMs: 20_000, env: composeEnv(ctx.dockerSocket) },
  );
}

export async function shareStatus(
  _p: RpcParams<'share.status'>,
  ctx: ActionContext,
): Promise<ShareStatusData> {
  assertAllowed(ctx);
  // Funnel on the host's own node would make the core or this agent public: report it.
  let hostFunnel: boolean | null = null;
  try {
    const h = await ctx.host.exec('tailscale', [...TAILSCALE_FUNNEL_STATUS], {
      timeoutMs: 10_000,
    });
    if (h.error === undefined && h.code === 0) hostFunnel = funnelOn(parseJson(h.stdout));
  } catch {
    hostFunnel = null;
  }
  const dir = await shareDir(ctx.homelabRoot, false);
  const installed =
    dir !== null && (await lstat(path.join(dir, SHARE_COMPOSE_FILE)).catch(() => null)) !== null;
  const out: ShareStatusData = {
    installed,
    running: false,
    online: false,
    dnsName: null,
    ips: [],
    funnel: false,
    hostFunnel,
  };
  if (!installed || dir === null) return shareStatusDataSchema.parse(out);
  const st = await sidecar(ctx, dir, 'status');
  if (st.error !== undefined || st.code !== 0) return shareStatusDataSchema.parse(out);
  out.running = true;
  const node = nodeOf(parseJson(st.stdout));
  out.online = node.online;
  out.dnsName = node.dnsName;
  out.ips = node.ips;
  const fs = await sidecar(ctx, dir, 'funnel');
  if (fs.error === undefined && fs.code === 0) out.funnel = funnelOn(parseJson(fs.stdout));
  return shareStatusDataSchema.parse(out);
}

/**
 * share.allow (2026-11-30): stores the admin's choice for the share capability. Allowed
 * without HZ_AGENT_ALLOW_SHARE (that is its point); the env flag keeps it on.
 */
export async function shareAllow(
  p: RpcParams<'share.allow'>,
  ctx: ActionContext,
): Promise<{ share: boolean; fixed: boolean }> {
  if (!ctx.setShareAllowed) return { share: ctx.allowShare === true, fixed: true };
  return ctx.setShareAllowed(p.allow);
}

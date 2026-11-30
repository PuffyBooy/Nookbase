import { lstat, mkdir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  certNameSchema,
  proxyRouteSchema,
  type ProxyRoute,
  type ProxySetData,
  type RpcParams,
} from '@hz/shared';
import { resolveHomelabPath } from '../paths.js';
import { composeEnv, tail, writeFileAtomic } from './compose.js';
import { withDirLock } from './dir-lock.js';
import { ActionError, type ActionContext } from './types.js';

/**
 * proxy.set (M28): a small Caddy per server that sends https://<project domain> to the
 * live revision of a project. Everything here is fixed by the agent:
 *
 * - /opt/homelab/proxy/conf/Caddyfile and /opt/homelab/proxy/compose.yml are rendered
 *   from validated values only (host names, tailnet IPs, ports, certificate folder names).
 * - The container (project hz-proxy, label hz.role=proxy) uses the host network, a pinned
 *   image, read-only root, cap_drop ALL + NET_BIND_SERVICE, no-new-privileges, the
 *   certificates read-only. No Docker socket, no other host path.
 * - Listener: bindIp:443, and bindIp must be an address of this host (the Tailscale IP).
 *   Only with a public route (needs HZ_AGENT_ALLOW_PUBLIC_PROXY=1, otherwise `refused`)
 *   it listens on :443 of every address; then each non-public site still aborts every
 *   client outside the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48), as it always does.
 * - A route whose certificate files are missing is left out (`waiting_cert`).
 * - Port 443 already held by another program (tailscale serve of the core) on bindIp or a
 *   wildcard: refused (`busy`), the proxy is not started.
 * - No route left: the proxy is stopped (compose down).
 */

export const PROXY_DIR = 'proxy';
export const PROXY_PROJECT = 'hz-proxy';
export const PROXY_IMAGE = 'caddy:2.10.2-alpine';
const TAILNET_RANGES = '100.64.0.0/10 fd7a:115c:a1e0::/48';
const UP_TIMEOUT_MS = 5 * 60_000;

export interface ActiveRoute extends ProxyRoute {
  public: boolean;
}

/** Caddyfile for the active routes. Values were validated by the schema and again here. */
export function renderCaddyfile(routes: readonly ActiveRoute[], bindIp: string): string {
  const anyPublic = routes.some((r) => r.public);
  const lines = [
    '# Written by the homelab agent (proxy.set). Do not edit.',
    '{',
    '\tadmin off',
    '\tauto_https off',
    '}',
  ];
  for (const r of routes) {
    const ok = proxyRouteSchema.safeParse(r);
    if (!ok.success || !certNameSchema.safeParse(r.certName).success)
      throw new ActionError('invalid_params', 'invalid route');
    lines.push('', `https://${r.host} {`);
    if (!anyPublic) lines.push(`\tbind ${bindIp}`);
    lines.push(`\ttls /certs/${r.certName}/fullchain.pem /certs/${r.certName}/privkey.pem`);
    if (!r.public) {
      lines.push(`\t@outside not remote_ip ${TAILNET_RANGES}`, '\tabort @outside');
    }
    lines.push(`\treverse_proxy ${r.upstream.ip}:${r.upstream.port}`, '}');
  }
  return `${lines.join('\n')}\n`;
}

/** compose.yml of the proxy (fixed apart from the two real host paths). */
export function renderProxyCompose(confDir: string, certsDir: string): string {
  for (const p of [confDir, certsDir]) {
    if (!/^\/[A-Za-z0-9_./-]+$/.test(p) || p.includes('..'))
      throw new ActionError('bad_path', 'unsupported path');
  }
  return [
    '# Written by the homelab agent (proxy.set). Do not edit.',
    'services:',
    '  proxy:',
    `    image: ${PROXY_IMAGE}`,
    `    container_name: ${PROXY_PROJECT}`,
    '    restart: unless-stopped',
    '    network_mode: host',
    '    read_only: true',
    '    cap_drop: [ALL]',
    '    cap_add: [NET_BIND_SERVICE]',
    '    security_opt: ["no-new-privileges:true"]',
    '    tmpfs: [/data, /config]',
    '    labels:',
    '      hz.role: proxy',
    '    volumes:',
    `      - ${confDir}:/etc/caddy:ro`,
    `      - ${certsDir}:/certs:ro`,
    '    command: [caddy, run, --config, /etc/caddy/Caddyfile, --adapter, caddyfile]',
    '',
  ].join('\n');
}

/** Whether `ip` is an address of this host (host network: the agent sees the host's interfaces). */
export function isLocalAddress(
  ip: string,
  interfaces: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces(),
): boolean {
  return Object.values(interfaces).some((list) => (list ?? []).some((a) => a.address === ip));
}

async function realDir(p: string, root: string): Promise<void> {
  let st = await lstat(p).catch(() => null);
  if (!st) {
    try {
      await mkdir(p, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new ActionError('failed', 'creating the proxy directory failed');
    }
    st = await lstat(p).catch(() => null);
  }
  if (!st?.isDirectory() || st.isSymbolicLink())
    throw new ActionError('bad_path', 'proxy directory is not a real directory');
  const check = await resolveHomelabPath(p, root);
  if (!check.ok || check.path !== p) throw new ActionError('bad_path', 'proxy directory moved');
}

async function certReady(certsDir: string, name: string): Promise<boolean> {
  for (const f of ['fullchain.pem', 'privkey.pem']) {
    const st = await lstat(path.join(certsDir, name, f)).catch(() => null);
    if (!st?.isFile()) return false;
  }
  const dir = await lstat(path.join(certsDir, name)).catch(() => null);
  return dir?.isDirectory() === true && !dir.isSymbolicLink();
}

async function readOrNull(p: string): Promise<string | null> {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Local addresses with a TCP listener on port 443, from /proc/net/tcp and tcp6 (the agent
 * runs in the host network namespace). IPv4 as dotted quad, the IPv6 wildcard as `::`,
 * other IPv6 addresses as `v6`.
 */
export function listenersOn443(tcp: string, tcp6: string): string[] {
  const out: string[] = [];
  for (const [text, v6] of [
    [tcp, false],
    [tcp6, true],
  ] as const) {
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      const local = f[1] ?? '';
      if (f[3] !== '0A') continue; // LISTEN
      const [hex = '', port = ''] = local.split(':');
      if (port.toUpperCase() !== '01BB') continue;
      if (!v6) {
        if (!/^[0-9A-Fa-f]{8}$/.test(hex)) continue;
        const b = (hex.match(/../g) ?? []).map((x) => parseInt(x, 16)).reverse();
        out.push(b.join('.'));
      } else {
        out.push(/^0{32}$/.test(hex) ? '::' : 'v6');
      }
    }
  }
  return out;
}

async function readListeners443(): Promise<string[]> {
  const [tcp, tcp6] = await Promise.all([
    readFile('/proc/net/tcp', 'utf8').catch(() => ''),
    readFile('/proc/net/tcp6', 'utf8').catch(() => ''),
  ]);
  return listenersOn443(tcp, tcp6);
}

/** Whether a listener blocks the proxy: on bindIp or a wildcard, or anything when public. */
export function blocks443(
  listeners: readonly string[],
  bindIp: string,
  anyPublic: boolean,
): boolean {
  return listeners.some((a) => anyPublic || a === bindIp || a === '0.0.0.0' || a === '::');
}

export const PORT_443_TAKEN =
  'Port 443 auf diesem Server ist schon belegt (z. B. tailscale serve der Zentrale). Der Projekt-Proxy startet hier nicht, sonst wäre die Zentrale nicht mehr erreichbar.';

export interface ProxyEnv {
  allowPublic: boolean;
  isLocal: (ip: string) => boolean;
  /** Local addresses listening on 443 (default: /proc/net/tcp{,6}). */
  listeners443?: () => Promise<string[]>;
}

export async function proxySet(
  params: RpcParams<'proxy.set'>,
  ctx: ActionContext,
  env: ProxyEnv = {
    allowPublic: ctx.allowPublicProxy === true,
    isLocal: (ip) => isLocalAddress(ip),
  },
): Promise<ProxySetData> {
  if (!env.isLocal(params.bindIp))
    throw new ActionError('not_allowed', 'bindIp is not an address of this server');
  const hosts = new Set<string>();
  for (const r of params.routes) {
    if (hosts.has(r.host)) throw new ActionError('invalid_params', 'duplicate host');
    hosts.add(r.host);
  }
  let root: string;
  try {
    root = await realpath(ctx.homelabRoot);
  } catch {
    throw new ActionError('bad_path', 'homelab root missing');
  }
  const dir = path.join(root, PROXY_DIR);
  const confDir = path.join(dir, 'conf');
  const certsDir = path.join(root, 'certs');

  return withDirLock(dir, async () => {
    await realDir(dir, root);
    await realDir(confDir, root);
    await realDir(certsDir, root);

    const status: ProxySetData['routes'] = [];
    const active: ActiveRoute[] = [];
    for (const r of params.routes) {
      if (r.public && !env.allowPublic) {
        status.push({ host: r.host, status: 'refused' });
        continue;
      }
      if (!(await certReady(certsDir, r.certName))) {
        status.push({ host: r.host, status: 'waiting_cert' });
        continue;
      }
      status.push({ host: r.host, status: 'ok' });
      active.push({ ...r, public: r.public });
    }

    const composeFile = path.join(dir, 'compose.yml');
    const run = async (sub: readonly string[]) => {
      const args = [
        'compose',
        '--ansi',
        'never',
        '--project-directory',
        dir,
        '-p',
        PROXY_PROJECT,
        '-f',
        composeFile,
        ...sub,
      ];
      const r = await ctx.run('docker', args, {
        env: composeEnv(ctx.dockerSocket),
        timeoutMs: UP_TIMEOUT_MS,
      });
      if (r.error === 'not_found') throw new ActionError('failed', 'docker not available');
      if (r.error === 'timeout') throw new ActionError('timeout', 'docker compose timed out');
      if (r.code !== 0)
        throw new ActionError(
          'failed',
          `proxy ${sub[0] ?? ''} failed${r.stderr ? `: ${tail(r.stderr, 200)}` : ''}`,
        );
    };

    if (active.length === 0) {
      if (await readOrNull(composeFile)) await run(['down', '--remove-orphans']);
      return { routes: status, running: false };
    }
    // Never take 443 from another program (tailscale serve of the core on this server):
    // a listener is only fine while it is our own proxy container.
    const listeners = await (env.listeners443 ?? readListeners443)();
    if (
      blocks443(
        listeners,
        params.bindIp,
        active.some((r) => r.public),
      )
    ) {
      const ps = await ctx.run(
        'docker',
        ['ps', '-q', '--filter', 'label=hz.role=proxy', '--filter', 'status=running'],
        { env: composeEnv(ctx.dockerSocket), timeoutMs: 30_000 },
      );
      if (ps.code !== 0 || ps.stdout.trim() === '')
        throw new ActionError('busy', PORT_443_TAKEN, false);
    }
    const caddyfile = renderCaddyfile(active, params.bindIp);
    const compose = renderProxyCompose(confDir, certsDir);
    const changed =
      (await readOrNull(path.join(confDir, 'Caddyfile'))) !== caddyfile ||
      (await readOrNull(composeFile)) !== compose;
    await writeFileAtomic(confDir, 'Caddyfile', caddyfile, 0o644);
    await writeFileAtomic(dir, 'compose.yml', compose, 0o644);
    // Recreate on a change (Caddy reads its config at start; admin API is off).
    await run(['up', '-d', '--remove-orphans', ...(changed ? ['--force-recreate'] : [])]);
    return { routes: status, running: true };
  });
}

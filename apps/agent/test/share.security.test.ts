import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseRpc, rpcParamsByAction, shareStatusDataSchema } from '@hz/shared';
import type { RunResult } from '../src/exec.js';
import { makeHostExec, PROGRAMS } from '../src/exec.js';
import { Dispatcher } from '../src/actions/index.js';
import {
  funnelOn,
  nodeOf,
  shareCompose,
  shareGatewayImage,
  SHARE_GATEWAY_ENV,
  SHARE_SERVE_CONFIG,
  SHARE_TS_ENV,
  shareInstall,
  shareRefresh,
  shareRemove,
  shareStatus,
} from '../src/actions/share.js';
import { makeCtx } from './game-helpers.js';

// Split so no realistic-looking key or token sits in the repository.
const KEY = 'tskey-auth-' + 'k'.repeat(24);
const TOKEN = 'g'.repeat(43);
const CORE = 'https://heimserver.tail1234.ts.net';

let base: string;
let root: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-share-')));
  root = path.join(base, 'homelab');
  await mkdir(root, { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  await rm(path.join(root, 'share'), { recursive: true, force: true });
  await rm(path.join(base, 'outside'), { recursive: true, force: true });
});

const params = { mode: 'funnel' as const, authKey: KEY, gatewayToken: TOKEN, coreUrl: CORE };

describe('share.* schemas', () => {
  it('take no compose text, image, path or command from the core', () => {
    const bad = [
      { ...params, compose: 'services: {}' },
      { ...params, image: 'evil/image' },
      { ...params, dir: '/opt/homelab/share' },
      { ...params, mode: 'caddy' },
      { ...params, coreUrl: 'https://evil.example.com' },
      { ...params, coreUrl: 'http://heimserver.tail1234.ts.net' },
      { ...params, coreUrl: `${CORE}/api` },
      { ...params, authKey: 'tskey-auth-x\nTS_EXTRA_ARGS=--x' },
      { ...params, gatewayToken: `${TOKEN.slice(0, 42)} ` },
    ];
    for (const p of bad) {
      expect(rpcParamsByAction['share.install'].safeParse(p).success).toBe(false);
    }
    expect(rpcParamsByAction['share.install'].safeParse(params).success).toBe(true);
    expect(rpcParamsByAction['share.remove'].safeParse({ dir: '/x' }).success).toBe(false);
    expect(rpcParamsByAction['share.status'].safeParse({ all: true }).success).toBe(false);
  });

  it('the fixed compose has Funnel only in the sidecar, no host network, no privileged', () => {
    expect(shareCompose(shareGatewayImage(undefined))).not.toMatch(
      /privileged|network_mode: host|docker\.sock|\/:\/host/,
    );
    expect(shareCompose(shareGatewayImage(undefined))).toContain('network_mode: service:tailscale');
    expect(shareCompose(shareGatewayImage(undefined))).toContain('HZ_SHARE_HOST: 127.0.0.1');
    expect(shareCompose(shareGatewayImage(undefined))).not.toMatch(/ports:/);
    const serve = JSON.parse(SHARE_SERVE_CONFIG) as {
      TCP: Record<string, unknown>;
      Web: Record<string, { Handlers: Record<string, unknown> }>;
      AllowFunnel: Record<string, boolean>;
    };
    expect(Object.keys(serve.TCP)).toEqual(['443']);
    // Only /s/ is served; /api, / and everything else are 404 at Tailscale already.
    expect(Object.values(serve.Web).flatMap((w) => Object.keys(w.Handlers))).toEqual(['/s/']);
    expect(Object.keys(serve.AllowFunnel)).toEqual(['${TS_CERT_DOMAIN}:443']);
  });
});

describe('share.install / share.remove', () => {
  it('refused without HZ_AGENT_ALLOW_SHARE (dispatcher answers not_allowed)', async () => {
    const { ctx, rec } = makeCtx(root);
    const d = new Dispatcher(ctx, () => undefined);
    const env = { type: 'rpc' as const, id: 'r1', action: 'share.install', params };
    expect(parseRpc(env).ok).toBe(true);
    const res = await d.handle(env);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe('not_allowed');
    expect(rec.runs).toHaveLength(0);
    await expect(readdir(root)).resolves.not.toContain('share');
    for (const action of ['share.remove', 'share.status']) {
      const r = await d.handle({ type: 'rpc', id: 'r2', action, params: {} });
      expect(r.ok).toBe(false);
    }
  });

  it('writes only the fixed files into <root>/share, env 0600, key dropped after up', async () => {
    const { ctx, rec } = makeCtx(root, { allowShare: true });
    await expect(shareInstall(params, ctx)).resolves.toEqual({ ok: true });
    const dir = path.join(root, 'share');
    expect((await readdir(dir)).sort()).toEqual(
      ['compose.yml', SHARE_GATEWAY_ENV, 'serve.json', SHARE_TS_ENV].sort(),
    );
    expect(await readFile(path.join(dir, 'compose.yml'), 'utf8')).toBe(
      shareCompose(shareGatewayImage(undefined)),
    );
    const gw = await readFile(path.join(dir, SHARE_GATEWAY_ENV), 'utf8');
    expect(gw).toBe(`HZ_SHARE_CORE_URL=${CORE}\nHZ_SHARE_GATEWAY_TOKEN=${TOKEN}\n`);
    expect((await stat(path.join(dir, SHARE_GATEWAY_ENV))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(dir, SHARE_TS_ENV))).mode & 0o777).toBe(0o600);
    // The single-use key is gone from disk once the stack is up.
    expect(await readFile(path.join(dir, SHARE_TS_ENV), 'utf8')).toBe('');
    expect(rec.runs).toHaveLength(1);
    const args = rec.runs[0]?.args ?? [];
    expect(args).toEqual(expect.arrayContaining(['-p', 'hz-share', 'up', '-d']));
    // No secret in the log.
    expect(rec.logs.join('\n')).not.toContain(TOKEN);
    expect(rec.logs.join('\n')).not.toContain(KEY);
  });

  it('a symlinked share folder is refused, nothing is written outside', async () => {
    const outside = path.join(base, 'outside');
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(root, 'share'));
    const { ctx, rec } = makeCtx(root, { allowShare: true });
    await expect(shareInstall(params, ctx)).rejects.toMatchObject({ code: 'bad_path' });
    expect(await readdir(outside)).toEqual([]);
    expect(rec.runs).toHaveLength(0);
  });

  it('a failing compose never echoes its output (it could quote the env)', async () => {
    const { ctx } = makeCtx(root, { allowShare: true }, {
      code: 1,
      stdout: '',
      stderr: `bad env HZ_SHARE_GATEWAY_TOKEN=${TOKEN}`,
    } satisfies RunResult);
    await expect(shareInstall(params, ctx)).rejects.toThrow(/^compose up failed$/);
  });

  it('remove: down --volumes, then the folder is gone; missing folder = removed false', async () => {
    const { ctx, rec } = makeCtx(root, { allowShare: true });
    await shareInstall(params, ctx);
    await expect(shareRemove({}, ctx)).resolves.toEqual({ removed: true });
    expect(rec.runs.at(-1)?.args.slice(-3)).toEqual(['down', '--remove-orphans', '--volumes']);
    await expect(readdir(root)).resolves.not.toContain('share');
    await expect(shareRemove({}, ctx)).resolves.toEqual({ removed: false });
  });
});

describe('share.status', () => {
  it('parses node and funnel state and reports funnel on the host', async () => {
    const statusJson = JSON.stringify({
      BackendState: 'Running',
      Self: {
        DNSName: 'hz-share.tail1234.ts.net.',
        TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
        Online: true,
      },
    });
    const funnelJson = JSON.stringify({ AllowFunnel: { 'hz-share.tail1234.ts.net:443': true } });
    const hostCalls: string[][] = [];
    const { ctx, rec } = makeCtx(root, {
      allowShare: true,
      run: async (file, args) => {
        rec.runs.push({ file, args });
        if (args.includes('exec') && args.includes('funnel'))
          return { code: 0, stdout: funnelJson, stderr: '' };
        if (args.includes('exec')) return { code: 0, stdout: statusJson, stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    ctx.host = {
      ...ctx.host,
      exec: async (file, args) => {
        hostCalls.push([file, ...args]);
        return { code: 0, stdout: funnelJson, stderr: '' };
      },
    };
    await shareInstall(params, ctx);
    const s = shareStatusDataSchema.parse(await shareStatus({}, ctx));
    expect(s).toEqual({
      installed: true,
      running: true,
      online: true,
      dnsName: 'hz-share.tail1234.ts.net',
      ips: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
      funnel: true,
      hostFunnel: true,
    });
    expect(hostCalls).toEqual([['tailscale', 'funnel', 'status', '--json']]);
    expect(PROGRAMS.has('tailscale')).toBe(true);
  });

  it('helpers ignore junk', () => {
    expect(funnelOn(null)).toBe(false);
    expect(funnelOn({ AllowFunnel: { x: 'yes' } })).toBe(false);
    expect(nodeOf({ Self: { DNSName: 'evil.example.com.' } }).dnsName).toBeNull();
    expect(nodeOf('x')).toEqual({ online: false, dnsName: null, ips: [] });
  });

  it('gateway image follows the agent build tag, junk falls back to :latest', () => {
    const repo = 'ghcr.io/puffybooy/homelab-share';
    expect(shareGatewayImage('v1.2.3')).toBe(`${repo}:v1.2.3`);
    expect(shareGatewayImage('sha-abc1234')).toBe(`${repo}:sha-abc1234`);
    for (const bad of [
      undefined,
      '',
      'latest',
      'v1.2.3\nx',
      'sha-xyz',
      '../x',
      'v1.2.3@sha256:x',
    ]) {
      expect(shareGatewayImage(bad), String(bad)).toBe(`${repo}:latest`);
    }
    expect(shareCompose(shareGatewayImage('sha-abc1234'))).toContain(
      `image: ${repo}:sha-abc1234\n`,
    );
  });

  it('host tailscale runs only `funnel status --json`', () => {
    const exec = makeHostExec('none');
    expect(() => exec('tailscale', ['funnel', 'status', '--json'])).not.toThrow();
    for (const args of [
      ['funnel', '443', 'on'],
      ['up'],
      ['funnel', 'status'],
      ['funnel', 'status', '--json', 'x'],
    ]) {
      expect(() => exec('tailscale', args), args.join(' ')).toThrow(/tailscale call not allowed/);
    }
  });
});

describe('share gateway follows the agent build', () => {
  it('rewrites an installed stack to this build and starts it; leaves env files', async () => {
    const old = makeCtx(root, { allowShare: true, imageVersion: 'sha-1111111' });
    await shareInstall(params, old.ctx);
    const dir = path.join(root, 'share');
    const envBefore = await readFile(path.join(dir, SHARE_GATEWAY_ENV), 'utf8');

    const next = makeCtx(root, { allowShare: true, imageVersion: 'sha-2222222' });
    await expect(shareRefresh(next.ctx)).resolves.toBe('refreshed');
    const file = await readFile(path.join(dir, 'compose.yml'), 'utf8');
    expect(file).toContain('homelab-share:sha-2222222');
    expect(file).not.toContain('sha-1111111');
    expect(await readFile(path.join(dir, SHARE_GATEWAY_ENV), 'utf8')).toBe(envBefore);
    expect(next.rec.runs).toHaveLength(1);
    expect(next.rec.runs[0]?.args).toEqual(expect.arrayContaining(['-p', 'hz-share', 'up', '-d']));

    // Same build again: nothing to do.
    const again = makeCtx(root, { allowShare: true, imageVersion: 'sha-2222222' });
    await expect(shareRefresh(again.ctx)).resolves.toBe('current');
    expect(again.rec.runs).toHaveLength(0);
  });

  it('never installs: no stack, or share not allowed, does nothing', async () => {
    const a = makeCtx(root, { allowShare: true, imageVersion: 'sha-2222222' });
    await expect(shareRefresh(a.ctx)).resolves.toBe('none');
    await expect(readdir(root)).resolves.not.toContain('share');
    await shareInstall(params, makeCtx(root, { allowShare: true }).ctx);
    const b = makeCtx(root, { imageVersion: 'sha-2222222' });
    await expect(shareRefresh(b.ctx)).resolves.toBe('none');
    expect(b.rec.runs).toHaveLength(0);
  });
});

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appHttpsDataSchema, rpcParamsByAction } from '@hz/shared';
import { appHttps, publishesLoopback, serveState } from '../src/actions/app-https.js';
import { ActionError } from '../src/actions/types.js';
import { isTailscaleCall, makeHostExec } from '../src/exec.js';
import type { HostContext } from '../src/host.js';
import type { RunResult } from '../src/exec.js';
import { makeCtx } from './game-helpers.js';

let base: string;
let root: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-apphttps-')));
  root = path.join(base, 'homelab');
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  await rm(root, { recursive: true, force: true });
  await mkdir(path.join(root, 'apps', 'firefly-iii'), { recursive: true });
  await writeFile(path.join(root, 'apps', 'firefly-iii', 'compose.yml'), 'services: {}\n');
});

const STATUS = JSON.stringify({
  BackendState: 'Running',
  Self: { DNSName: 'heimserver.tail1234.ts.net.', Online: true, TailscaleIPs: ['100.64.0.1'] },
});

function container(ip: string, port: number, type = 'tcp') {
  return {
    Id: 'c'.repeat(64),
    Ports: [{ IP: ip, PrivatePort: 8080, PublicPort: port, Type: type }],
  };
}

function setup(opts: { containers?: unknown[]; serve?: unknown; docker?: boolean } = {}) {
  const calls: string[][] = [];
  const filters: string[] = [];
  let serve = opts.serve ?? {};
  const docker =
    opts.docker === false
      ? null
      : ({
          listContainers: async (o: { filters: string }) => {
            filters.push(o.filters);
            return opts.containers ?? [container('127.0.0.1', 8381)];
          },
        } as unknown as HostContext['docker']);
  const exec = async (file: string, args: readonly string[]): Promise<RunResult> => {
    expect(file).toBe('tailscale');
    expect(isTailscaleCall(args)).toBe(true);
    calls.push([...args]);
    const j = args.join(' ');
    if (j === 'serve status --json') return { code: 0, stdout: JSON.stringify(serve), stderr: '' };
    if (j === 'status --json') return { code: 0, stdout: STATUS, stderr: '' };
    if (args[0] === 'serve' && args[1] === '--bg') {
      const port = (args[2] ?? '').slice('--https='.length);
      serve = {
        TCP: { [port]: { HTTPS: true } },
        Web: { [`heimserver.tail1234.ts.net:${port}`]: { Handlers: { '/': { Proxy: args[3] } } } },
      };
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[2] === 'off') {
      serve = {};
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  const { ctx } = makeCtx(root, {
    host: { hostProc: '/proc', hostRoot: '/nonexistent', docker, exec },
  });
  return { ctx, calls, filters };
}

const on = { appId: 'firefly-iii', port: 8381, httpsPort: 8444, enable: true };

describe('app.https', () => {
  it('shares exactly the loopback port of the app and reports the ts.net name', async () => {
    const { ctx, calls, filters } = setup();
    const r = appHttpsDataSchema.parse(await appHttps(on, ctx));
    expect(r).toEqual({ enabled: true, dnsName: 'heimserver.tail1234.ts.net' });
    expect(calls).toContainEqual(['serve', '--bg', '--https=8444', 'http://127.0.0.1:8381']);
    expect(calls.flat()).not.toContain('funnel');
    expect(filters[0]).toContain(path.join(root, 'apps', 'firefly-iii'));
    // Again: already ours, no second serve call.
    calls.length = 0;
    await appHttps(on, ctx);
    expect(calls.filter((c) => c[1] === '--bg')).toHaveLength(0);
  });

  it('refuses a port the app does not publish on 127.0.0.1', async () => {
    for (const containers of [
      [],
      [container('100.64.0.1', 8381)],
      [container('0.0.0.0', 8381)],
      [container('127.0.0.1', 8380)],
      [container('127.0.0.1', 8381, 'udp')],
    ]) {
      const { ctx, calls } = setup({ containers });
      await expect(appHttps(on, ctx)).rejects.toBeInstanceOf(ActionError);
      expect(calls.filter((c) => c[1] === '--bg')).toHaveLength(0);
    }
  });

  it('fails closed without docker and for a missing app folder', async () => {
    await expect(appHttps(on, setup({ docker: false }).ctx)).rejects.toMatchObject({
      code: 'failed',
    });
    await expect(appHttps({ ...on, appId: 'nope' }, setup().ctx)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('never takes over an HTTPS port that serves something else', async () => {
    const foreign = {
      TCP: { '8444': { HTTPS: true } },
      Web: {
        'heimserver.tail1234.ts.net:8444': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } },
        },
      },
    };
    const { ctx, calls } = setup({ serve: foreign });
    await expect(appHttps(on, ctx)).rejects.toMatchObject({ code: 'busy' });
    // Off leaves a foreign handler alone.
    await appHttps({ ...on, enable: false }, ctx);
    expect(calls.some((c) => c[2] === 'off')).toBe(false);
    expect(
      serveState(
        { TCP: { '8444': { TCPForward: '127.0.0.1:22' } } },
        8444,
        'http://127.0.0.1:8381',
      ),
    ).toBe('other');
  });

  it('turns off only its own handler', async () => {
    const { ctx, calls } = setup();
    await appHttps(on, ctx);
    const r = await appHttps({ ...on, enable: false }, ctx);
    expect(r.enabled).toBe(false);
    expect(calls).toContainEqual(['serve', '--https=8444', 'off']);
  });

  it('treats a funnel on our port as foreign', () => {
    const target = 'http://127.0.0.1:8381';
    const host = 'heimserver.tail1234.ts.net:8444';
    const ours = {
      TCP: { '8444': { HTTPS: true } },
      Web: { [host]: { Handlers: { '/': { Proxy: target } } } },
    };
    expect(serveState(ours, 8444, target)).toBe('ours');
    expect(serveState({ ...ours, AllowFunnel: { [host]: true } }, 8444, target)).toBe('other');
    expect(serveState(null, 8444, target)).toBe('free');
    expect(publishesLoopback([{ Ports: 'x' }, null, 5], 8381)).toBe(false);
    // A foreground serve of another session on the port.
    expect(serveState({ Foreground: { abc: ours } }, 8444, target)).toBe('other');
    expect(serveState({ Foreground: { abc: ours } }, 8445, target)).toBe('free');
  });

  it('params: only 8443-8499, a valid app id and a port from 1024', () => {
    const schema = rpcParamsByAction['app.https'];
    expect(schema.safeParse(on).success).toBe(true);
    for (const bad of [
      { ...on, httpsPort: 443 },
      { ...on, httpsPort: 8500 },
      { ...on, port: 80 },
      { ...on, appId: '../core' },
      { ...on, target: 'http://10.0.0.1' },
      { ...on, funnel: true },
    ]) {
      expect(schema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('host tailscale argv', () => {
  it('allows only the fixed status reads and serve of one loopback port', () => {
    const exec = makeHostExec('none');
    for (const ok of [
      ['funnel', 'status', '--json'],
      ['status', '--json'],
      ['serve', 'status', '--json'],
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:8381'],
      ['serve', '--https=8499', 'off'],
    ]) {
      expect(isTailscaleCall(ok), ok.join(' ')).toBe(true);
      expect(() => exec('tailscale', ok)).not.toThrow(/not allowed/);
    }
    for (const bad of [
      ['funnel', '8444', 'on'],
      ['funnel', '--bg', '--https=8444', 'http://127.0.0.1:8381'],
      ['serve', '--bg', '--https=443', 'http://127.0.0.1:8381'],
      ['serve', '--bg', '--https=8442', 'http://127.0.0.1:8381'],
      ['serve', '--bg', '--https=8500', 'http://127.0.0.1:8381'],
      ['serve', '--bg', '--https=8444', 'http://100.64.0.1:8381'],
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:80'],
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:99999'],
      ['serve', '--bg', '--https=8444', 'https+insecure://127.0.0.1:8381'],
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:8381/../x'],
      ['serve', '--bg', '--https=8444', '/etc/passwd'],
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:8381', '--set-path=/x'],
      ['serve', '--https=8444', 'on'],
      ['serve', 'reset'],
      ['serve', '--https=443', 'off'],
      ['up'],
      ['set', '--ssh'],
      ['serve status', '--json'],
      ['status --json'],
    ]) {
      expect(isTailscaleCall(bad), bad.join(' ')).toBe(false);
      expect(() => exec('tailscale', bad), bad.join(' ')).toThrow(/tailscale call not allowed/);
    }
  });
});

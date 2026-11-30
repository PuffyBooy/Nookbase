import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseRpc, streamingActions, type StreamData, type StreamEnd } from '@hz/shared';
import type { ActionContext } from '../src/actions/index.js';
import {
  buildArgs,
  gitRunner,
  parseTree,
  projectBuild,
  projectPaths,
  projectRemove,
  readCommit,
  runBuild,
} from '../src/actions/project.js';
import {
  blocks443,
  isLocalAddress,
  listenersOn443,
  proxySet,
  renderCaddyfile,
  renderProxyCompose,
} from '../src/actions/proxy.js';
import { runFile, type RunResult, type SpawnOptions } from '../src/exec.js';
import { createLogger } from '../src/log.js';
import { StreamManager } from '../src/streams.js';

const SHA = 'b'.repeat(40);
const TS_IP = '100.101.102.103';

function rpc(action: string, params: unknown) {
  return parseRpc({ type: 'rpc', id: 'rpc_proj0001', action, params });
}

let base: string;
let root: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-project-')));
  root = path.join(base, 'homelab');
  await mkdir(root, { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

interface Spawned {
  file: string;
  args: readonly string[];
  opts: SpawnOptions | undefined;
}

function ctxWith(opts: { run?: ActionContext['run']; allowPublicProxy?: boolean } = {}) {
  const sent: (StreamData | StreamEnd)[] = [];
  const spawned: Spawned[] = [];
  const runs: { file: string; args: readonly string[] }[] = [];
  const streams = new StreamManager({ send: (m) => (sent.push(m), true), bufferedAmount: () => 0 });
  const ctx: ActionContext = {
    name: 'heimserver',
    allowTerminal: false,
    homelabRoot: `${root}/`,
    host: {
      hostProc: '/proc',
      hostRoot: '/nonexistent',
      docker: null,
      exec: async (): Promise<RunResult> => ({ code: 0, stdout: '', stderr: '' }),
    },
    log: createLogger('error', () => undefined),
    later: () => undefined,
    streams,
    run:
      opts.run ??
      (async (file, args) => {
        runs.push({ file, args });
        return { code: 0, stdout: '', stderr: '' };
      }),
    dockerSocket: '/var/run/docker.sock',
    spawn: (file, args, _cb, o) => {
      spawned.push({ file, args, opts: o });
      return {
        done: Promise.resolve({ code: 0 }),
        kill: () => undefined,
        pause: () => undefined,
        resume: () => undefined,
      };
    },
    dataDir: path.join(base, 'data'),
    ...(opts.allowPublicProxy !== undefined ? { allowPublicProxy: opts.allowPublicProxy } : {}),
  };
  return { ctx, sent, spawned, runs };
}

describe('project schemas (allowlist)', () => {
  it('accepts the documented shapes', () => {
    expect(
      rpc('project.inspect', {
        name: 'blog',
        repoUrl: 'https://github.com/admin/blog',
        branch: 'main',
      }).ok,
    ).toBe(true);
    expect(
      rpc('project.inspect', {
        name: 'blog',
        repoUrl: 'https://codeberg.org/admin/blog.git',
        branch: 'feature/x',
      }).ok,
    ).toBe(true);
    expect(streamingActions).toContain('project.build');
  });

  it('refuses reserved, hz.role and unsafe project names', () => {
    for (const name of [
      'proxy',
      'core',
      'agent',
      'hz-app',
      'homelab',
      '../x',
      'A',
      'a',
      'x--y',
      'a_b',
      '-a',
    ]) {
      expect(rpc('project.status', { name }).ok, name).toBe(false);
    }
  });

  it('refuses repo URLs with credentials, ports, queries or other transports', () => {
    for (const repoUrl of [
      'https://user:pw@github.com/a/b',
      'https://github.com:444/a/b',
      'https://example.com/a/b?x=1',
      'https://example.com/a/b#x',
      'http://example.com/a/b',
      'file:///etc/repo',
      'ext::sh -c id',
      'git@example.com:a/b',
      'https://example.com/a/../b',
      'https://example.com/-a/b',
      'https://localhost/a/b',
      '--upload-pack=touch /tmp/x',
    ]) {
      expect(rpc('project.inspect', { name: 'blog', repoUrl, branch: 'main' }).ok, repoUrl).toBe(
        false,
      );
    }
  });

  it('refuses branch names that git could read as an option or a revision expression', () => {
    for (const branch of [
      '-x',
      '--upload-pack=x',
      'a..b',
      'a@{1}',
      'a b',
      'a/',
      '.hidden',
      'x.lock',
      'a//b',
      'a;b',
      '$(id)',
    ]) {
      expect(
        rpc('project.inspect', { name: 'blog', repoUrl: 'https://github.com/a/b', branch }).ok,
        branch,
      ).toBe(false);
    }
  });

  it('project.build only takes a generated Dockerfile or the repo one, never a path or flags', () => {
    const ok = { name: 'blog', sha: SHA, memoryMb: 1024, timeoutMin: 10 };
    expect(rpc('project.build', { ...ok, dockerfile: { source: 'repo' } }).ok).toBe(true);
    expect(
      rpc('project.build', { ...ok, dockerfile: { source: 'repo', path: '/etc/Dockerfile' } }).ok,
    ).toBe(false);
    expect(
      rpc('project.build', { ...ok, dockerfile: { source: 'repo' }, args: ['--privileged'] }).ok,
    ).toBe(false);
    expect(
      rpc('project.build', { ...ok, memoryMb: 999_999, dockerfile: { source: 'repo' } }).ok,
    ).toBe(false);
    expect(rpc('project.build', { ...ok, timeoutMin: 0, dockerfile: { source: 'repo' } }).ok).toBe(
      false,
    );
  });

  it('proxy.set only binds a tailnet address and upstreams in the tailnet', () => {
    const route = {
      host: 'app.example.com',
      upstream: { ip: TS_IP, port: 21000 },
      certName: 'project-app',
    };
    expect(rpc('proxy.set', { bindIp: TS_IP, routes: [route] }).ok).toBe(true);
    expect(rpc('proxy.set', { bindIp: '0.0.0.0', routes: [route] }).ok).toBe(false);
    expect(rpc('proxy.set', { bindIp: '192.168.1.2', routes: [route] }).ok).toBe(false);
    expect(
      rpc('proxy.set', {
        bindIp: TS_IP,
        routes: [{ ...route, upstream: { ip: '127.0.0.1', port: 21000 } }],
      }).ok,
    ).toBe(false);
    expect(
      rpc('proxy.set', { bindIp: TS_IP, routes: [{ ...route, host: '*.example.com' }] }).ok,
    ).toBe(false);
    expect(rpc('proxy.set', { bindIp: TS_IP, routes: [{ ...route, certName: '../etc' }] }).ok).toBe(
      false,
    );
  });
});

describe('docker build', () => {
  it('has a fixed argument list with limits and no host access', () => {
    const args = buildArgs({
      name: 'blog',
      sha: SHA,
      dockerfile: '/opt/homelab/projects/blog/hz.Dockerfile',
      context: '/opt/homelab/projects/blog/src',
      memoryMb: 512,
    });
    expect(args[0]).toBe('build');
    expect(args).toContain('--memory');
    expect(args[args.indexOf('--memory') + 1]).toBe('512m');
    expect(args[args.indexOf('--memory-swap') + 1]).toBe('512m');
    expect(args.at(-2)).toBe('--');
    expect(args.at(-1)).toBe('/opt/homelab/projects/blog/src');
    for (const bad of [
      '--privileged',
      '--network',
      '--build-arg',
      '--secret',
      '--ssh',
      '-v',
      '--volume',
      '--build-context',
      '--allow',
      '--add-host',
    ]) {
      expect(args).not.toContain(bad);
    }
    expect(args.join(' ')).not.toContain('docker.sock');
    expect(args[args.indexOf('--tag') + 1]).toBe('hz-project-blog:bbbbbbbbbbbb');
  });

  it('refuses relative paths and invalid names', async () => {
    expect(() =>
      buildArgs({ name: 'blog', sha: SHA, dockerfile: 'Dockerfile', context: '.', memoryMb: 512 }),
    ).toThrow();
    await expect(projectPaths(root, '../etc')).rejects.toThrow();
    await expect(projectPaths(root, 'proxy')).rejects.toThrow();
  });

  it('runs git checkout and docker build with the classic builder and the time limit', async () => {
    const { ctx, sent, spawned } = ctxWith();
    const paths = await projectPaths(ctx.homelabRoot, 'site');
    await mkdir(path.join(paths.src, '.git'), { recursive: true });
    const sink = ctx.streams.open('rpc_build0001');
    ctx.streams.activate('rpc_build0001');
    await runBuild(
      {
        name: 'site',
        sha: SHA,
        paths,
        dockerfile: { source: 'generated', content: 'FROM scratch\n' },
        memoryMb: 768,
        timeoutMs: 5 * 60_000,
        protocols: ['https'],
      },
      ctx,
      sink,
    );
    expect(spawned.map((s) => s.file)).toEqual(['git', 'docker']);
    const docker = spawned[1];
    expect(docker?.opts?.env?.DOCKER_BUILDKIT).toBe('0');
    expect(docker?.opts?.timeoutMs).toBe(5 * 60_000);
    expect(docker?.args).toContain(paths.dockerfile);
    expect(await readFile(paths.dockerfile, 'utf8')).toBe('FROM scratch\n');
    const end = sent.find((m) => m.type === 'stream.end') as StreamEnd | undefined;
    expect(end?.code).toBe(0);
  });

  it('refuses a repo Dockerfile that is a symlink', async () => {
    const { ctx, sent } = ctxWith();
    const paths = await projectPaths(ctx.homelabRoot, 'linked');
    await mkdir(path.join(paths.src, '.git'), { recursive: true });
    await writeFile(path.join(base, 'evil.Dockerfile'), 'FROM scratch\n');
    await symlink(path.join(base, 'evil.Dockerfile'), path.join(paths.src, 'Dockerfile'));
    const sink = ctx.streams.open('rpc_build0002');
    ctx.streams.activate('rpc_build0002');
    await runBuild(
      {
        name: 'linked',
        sha: SHA,
        paths,
        dockerfile: { source: 'repo' },
        memoryMb: 768,
        timeoutMs: 60_000,
        protocols: ['https'],
      },
      ctx,
      sink,
    );
    const end = sent.find((m) => m.type === 'stream.end') as StreamEnd | undefined;
    expect(end?.code).not.toBe(0);
    expect(end?.error).toMatch(/regular file/);
  });

  it('needs a fetched repository', async () => {
    const { ctx } = ctxWith();
    await expect(
      projectBuild(
        { name: 'nofetch', sha: SHA, dockerfile: { source: 'repo' }, memoryMb: 512, timeoutMin: 5 },
        ctx,
        'rpc_build0003',
      ),
    ).rejects.toThrow(/not fetched/);
  });

  it('project.remove needs the name typed again', async () => {
    const { ctx } = ctxWith();
    await expect(projectRemove({ name: 'blog', confirmName: 'blug' }, ctx)).rejects.toThrow(
      /confirmName/,
    );
  });
});

describe('inspect reads only fixed file names as data', () => {
  function hasGit(): boolean {
    try {
      execFileSync('git', ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  it('parses ls-tree and marks symlinks', () => {
    const out =
      '100644 blob aaa\tpackage.json\0' +
      '120000 blob bbb\tDockerfile\0' +
      '040000 tree ccc\tsrc\0' +
      '160000 commit ddd\tvendor\0';
    expect(parseTree(out)).toEqual([
      { name: 'package.json', type: 'file' },
      { name: 'Dockerfile', type: 'link' },
      { name: 'src', type: 'dir' },
      { name: 'vendor', type: 'other' },
    ]);
  });

  it.skipIf(!hasGit())('reads files of a commit without checkout, skipping links', async () => {
    const work = path.join(base, 'work');
    await mkdir(path.join(work, 'public'), { recursive: true });
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: base };
    const g = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@example.invalid',
          '-c',
          'init.defaultBranch=main',
          ...args,
        ],
        { cwd: work, encoding: 'utf8', env },
      ).trim();
    g('init', '-q');
    await writeFile(path.join(work, 'package.json'), '{"scripts":{"start":"node a.js"}}');
    await writeFile(path.join(work, 'public', 'index.html'), '<p>x</p>');
    await writeFile(path.join(base, 'secret.txt'), 'top secret');
    await symlink(path.join(base, 'secret.txt'), path.join(work, 'requirements.txt'));
    await writeFile(path.join(work, 'Procfile'), 'x'.repeat(70 * 1024));
    g('add', '-A');
    g('commit', '-q', '-m', 'c1');
    const sha = g('rev-parse', 'HEAD');
    const git = gitRunner({ run: runFile }, work, undefined, ['file']);
    const data = await readCommit(git, sha);
    expect(data.files['package.json']).toContain('scripts');
    expect(data.files['requirements.txt']).toBeUndefined();
    expect(data.entries.find((e) => e.name === 'requirements.txt')?.type).toBe('link');
    expect(data.tooLarge).toContain('Procfile');
    expect(data.sub.public).toEqual(['index.html']);
  });
});

describe('proxy', () => {
  const route = (host: string, pub = false) => ({
    host,
    upstream: { ip: TS_IP, port: 21000 },
    certName: host.replace(/\./g, '-'),
    public: pub,
  });

  it('binds tailnet-only sites to the tailnet IP and refuses outside clients', () => {
    const text = renderCaddyfile([route('app.example.com')], TS_IP);
    expect(text).toContain(`bind ${TS_IP}`);
    expect(text).toContain('not remote_ip 100.64.0.0/10 fd7a:115c:a1e0::/48');
    expect(text).toContain('admin off');
    expect(text).toContain(`reverse_proxy ${TS_IP}:21000`);
  });

  it('with a public site still limits the other sites to the tailnet', () => {
    const text = renderCaddyfile([route('app.example.com'), route('pub.example.com', true)], TS_IP);
    expect(text).not.toContain('bind ');
    const appBlock = text.slice(
      text.indexOf('https://app.example.com'),
      text.indexOf('https://pub'),
    );
    expect(appBlock).toContain('abort @outside');
    const pubBlock = text.slice(text.indexOf('https://pub.example.com'));
    expect(pubBlock).not.toContain('abort @outside');
  });

  it('the proxy container has no Docker socket and only read-only mounts', () => {
    const c = renderProxyCompose('/opt/homelab/proxy/conf', '/opt/homelab/certs');
    expect(c).not.toContain('docker.sock');
    expect(c).toContain('cap_drop: [ALL]');
    expect(c).toContain('read_only: true');
    expect(c).toContain('hz.role: proxy');
    expect(c).not.toContain('privileged');
    for (const line of c.split('\n').filter((l) => l.trim().startsWith('- /'))) {
      expect(line.endsWith(':ro')).toBe(true);
    }
    expect(() => renderProxyCompose('/opt/homelab/../etc', '/x')).toThrow();
  });

  it('refuses a bind address that is not on this server', async () => {
    const { ctx } = ctxWith();
    await expect(
      proxySet({ bindIp: TS_IP, routes: [] }, ctx, { allowPublic: false, isLocal: () => false }),
    ).rejects.toThrow(/not an address/);
    expect(isLocalAddress('100.127.0.1', {})).toBe(false);
  });

  it('public routes need the agent flag, missing certificates wait', async () => {
    const { ctx, runs } = ctxWith();
    await mkdir(path.join(root, 'certs', 'ok-example-com'), { recursive: true });
    await writeFile(path.join(root, 'certs', 'ok-example-com', 'fullchain.pem'), 'c');
    await writeFile(path.join(root, 'certs', 'ok-example-com', 'privkey.pem'), 'k');
    const res = await proxySet(
      {
        bindIp: TS_IP,
        routes: [
          route('ok.example.com'),
          route('pub.example.com', true),
          route('nocert.example.com'),
        ],
      },
      ctx,
      { allowPublic: false, isLocal: () => true, listeners443: async () => [] },
    );
    expect(res.routes).toEqual([
      { host: 'ok.example.com', status: 'ok' },
      { host: 'pub.example.com', status: 'refused' },
      { host: 'nocert.example.com', status: 'waiting_cert' },
    ]);
    expect(res.running).toBe(true);
    const caddy = await readFile(path.join(root, 'proxy', 'conf', 'Caddyfile'), 'utf8');
    expect(caddy).toContain('https://ok.example.com');
    expect(caddy).not.toContain('pub.example.com');
    expect(caddy).toContain(`bind ${TS_IP}`);
    expect(runs.at(-1)?.args).toContain('up');
    expect(runs.at(-1)?.args).toContain('hz-proxy');
  });

  it('never takes port 443 from another program (tailscale serve of the core)', async () => {
    const head =
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid\n';
    const tcp = `${head}   0: 67666564:01BB 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0\n   1: 0100007F:1F90 00000000:0000 0A 0\n   2: 67666564:01BB 0A0A0A0A:D431 01 0\n`;
    const tcp6 = `${head}   0: 00000000000000000000000000000000:01BB 00000000000000000000000000000000:0000 0A 0\n`;
    expect(listenersOn443(tcp, '')).toEqual([TS_IP]);
    expect(listenersOn443('', tcp6)).toEqual(['::']);
    expect(blocks443([TS_IP], TS_IP, false)).toBe(true);
    expect(blocks443(['::'], TS_IP, false)).toBe(true);
    expect(blocks443(['192.168.1.2'], TS_IP, false)).toBe(false);
    expect(blocks443(['192.168.1.2'], TS_IP, true)).toBe(true);

    await mkdir(path.join(root, 'certs', 'ok-example-com'), { recursive: true });
    await writeFile(path.join(root, 'certs', 'ok-example-com', 'fullchain.pem'), 'c');
    await writeFile(path.join(root, 'certs', 'ok-example-com', 'privkey.pem'), 'k');
    const env = { allowPublic: false, isLocal: () => true, listeners443: async () => [TS_IP] };
    // Held by something else (no running hz.role=proxy container): refused, nothing started.
    const { ctx, runs } = ctxWith();
    await expect(
      proxySet({ bindIp: TS_IP, routes: [route('ok.example.com')] }, ctx, env),
    ).rejects.toThrow(/Port 443/);
    expect(runs.some((r) => r.args.includes('up'))).toBe(false);
    // Held by our own proxy: updated as usual.
    const own = ctxWith({
      run: async (_file, args) => ({
        code: 0,
        stdout: args.includes('ps') ? 'abcdef012345\n' : '',
        stderr: '',
      }),
    });
    const res = await proxySet({ bindIp: TS_IP, routes: [route('ok.example.com')] }, own.ctx, env);
    expect(res.running).toBe(true);
  });
});

describe('project git', () => {
  it('never follows an http redirect to another host', async () => {
    const { ctx, runs } = ctxWith();
    await gitRunner(ctx, '/opt/homelab/projects/app/src', undefined, ['https'])(['fetch']);
    const args = runs[0]?.args ?? [];
    expect(args).toContain('http.followRedirects=false');
    expect(args.indexOf('http.followRedirects=false')).toBeLessThan(args.indexOf('fetch'));
  });
});

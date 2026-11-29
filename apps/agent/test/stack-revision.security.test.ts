import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STACK_SECRET_PLACEHOLDER } from '@hz/shared';
import type { RunOptions } from '../src/exec.js';
import { ok, rpc } from './admin-helpers.js';
import { AGENT_ID, APP_ID, newState, setupDocker, type FakeContainer } from './docker-fakes.js';

let base: string;
let homelab: string;
let dir: string;

// Fake tokens, split so no scanner takes them for real ones.
const GH_TOKEN = 'ghp_' + 'x1'.repeat(18);
const DB_PASSWORD = 'hunter2-' + 'p'.repeat(4);
const RANDOM_VALUE = 'Ab3' + 'kq9Z'.repeat(8);
const DIGEST_OLD = `sha256:${'4'.repeat(64)}`;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-stackrev-')));
  homelab = path.join(base, 'homelab');
  dir = path.join(homelab, 'apps', 'blog');
  await mkdir(dir, { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  await writeFile(
    path.join(dir, 'compose.yml'),
    [
      'services:',
      '  web:',
      '    image: nginx:1.27',
      '    environment:',
      `      DB_PASSWORD: ${DB_PASSWORD}`,
      '      TZ: Europe/Vienna',
      `      - GIT=${GH_TOKEN}`,
      '      SMTP_URL: smtp://mail:' + 'pw' + 'secret@host:25',
      '      REF: ${DB_PASSWORD}',
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(dir, '.env'),
    `TZ=Europe/Vienna\nAPI_TOKEN=${GH_TOKEN}\nOTHER=${RANDOM_VALUE}\nPORT=8080\n`,
  );
  await rm(path.join(homelab, 'stack-overrides'), { recursive: true, force: true });
});

function blog(id = APP_ID, extra: Record<string, string> = {}): FakeContainer {
  return {
    Id: id,
    Names: ['/blog-web'],
    Image: 'nginx:1.27',
    ImageID: `sha256:${'2'.repeat(64)}`,
    State: 'running',
    Labels: {
      'com.docker.compose.project': 'blog',
      'com.docker.compose.service': 'web',
      'com.docker.compose.project.working_dir': dir,
      'com.docker.compose.project.config_files': path.join(dir, 'compose.yml'),
      ...extra,
    },
    Mounts: [],
    NetworkSettings: { Networks: {} },
  };
}

interface Run {
  args: readonly string[];
  opts?: RunOptions | undefined;
}

/** `broken`: an image ref that makes the container exit after `up`. */
function setup(containers: FakeContainer[], broken = 'nginx:9.9-broken') {
  const st = newState({
    containers,
    pulledImage: { RepoDigests: [`nginx@${DIGEST_OLD}`] },
  });
  const runs: Run[] = [];
  const s = setupDocker(st, () => ok(), {
    homelabRoot: homelab,
    hostExec: 'nsenter',
    stackGate: { pollMs: 1, stableMs: 0, timeoutMs: 50, sleep: async () => undefined },
    run: async (_file, args, opts) => {
      runs.push({ args, opts });
      if (args.includes('up')) {
        const ov = await readFile(path.join(homelab, 'stack-overrides', 'blog.yml'), 'utf8').catch(
          () => '',
        );
        for (const c of st.containers) {
          if (c.Labels['com.docker.compose.project'] !== 'blog') continue;
          const bad = ov.includes(broken);
          c.State = bad ? 'exited' : 'running';
          c.inspect = { State: { Status: c.State, Running: !bad, ExitCode: bad ? 1 : 0 } };
        }
      }
      return ok();
    },
  });
  return { ...s, st, runs };
}

describe('stack.snapshot', () => {
  it('carries no secret: env values with secret keys or looks are null, compose redacted', async () => {
    const { d } = setup([blog()]);
    const r = await d.handle(rpc('stack.snapshot', { project: 'blog' }));
    expect(r.ok).toBe(true);
    const text = JSON.stringify(r);
    for (const secret of [GH_TOKEN, DB_PASSWORD, RANDOM_VALUE, 'pwsecret']) {
      expect(text).not.toContain(secret);
    }
    if (!r.ok) return;
    const data = r.data as {
      env: { key: string; value: string | null; secret: boolean }[];
      files: { name: string; text: string }[];
      services: { service: string; digest: string | null }[];
      via: string;
    };
    expect(data.via).toBe('inside');
    expect(data.env).toEqual([
      { key: 'TZ', value: 'Europe/Vienna', secret: false },
      { key: 'API_TOKEN', value: null, secret: true },
      { key: 'OTHER', value: null, secret: true },
      { key: 'PORT', value: '8080', secret: false },
    ]);
    expect(data.files[0]?.name).toBe('compose.yml');
    expect(data.files[0]?.text).toContain(`DB_PASSWORD: ${STACK_SECRET_PLACEHOLDER}`);
    expect(data.files[0]?.text).toContain('TZ: Europe/Vienna');
    expect(data.files[0]?.text).toContain('REF: ${DB_PASSWORD}');
    expect(data.services).toEqual([
      expect.objectContaining({ service: 'web', digest: DIGEST_OLD }),
    ]);
  });

  it('refuses projects with a protected container and unknown projects', async () => {
    const agent = blog(AGENT_ID, { 'hz.role': 'agent' });
    const { d } = setup([blog(), agent]);
    expect(await d.handle(rpc('stack.snapshot', { project: 'blog' }))).toMatchObject({
      ok: false,
      error: { code: 'not_allowed' },
    });
    expect(await d.handle(rpc('stack.snapshot', { project: 'nope' }))).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('takes no path or extra field from the core', async () => {
    const { d } = setup([blog()]);
    const r = await d.handle(rpc('stack.snapshot', { project: 'blog', dir: '/etc' }));
    expect(r).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
  });
});

describe('stack.apply', () => {
  it('writes only the override, ups with it (no pull of other images) and passes the gate', async () => {
    const { d, runs } = setup([blog()]);
    const r = await d.handle(
      rpc('stack.apply', { project: 'blog', images: { web: 'nginx:1.28' }, rollback: null }),
    );
    expect(r).toMatchObject({ ok: true, data: { outcome: 'applied', reason: null } });
    const ovFile = path.join(homelab, 'stack-overrides', 'blog.yml');
    expect(JSON.parse(await readFile(ovFile, 'utf8'))).toEqual({
      services: { web: { image: 'nginx:1.28' } },
    });
    expect(runs.map((x) => x.args.slice(-5))).toEqual([
      ['-f', ovFile, 'up', '-d', '--remove-orphans'],
    ]);
    expect(runs[0]?.args).toContain(path.join(dir, 'compose.yml'));
    // The project's own files are untouched.
    expect(await readFile(path.join(dir, 'compose.yml'), 'utf8')).toContain('nginx:1.27');
    for (const x of runs) {
      expect(x.args).not.toContain('down');
      expect(x.args).not.toContain('--volumes');
    }
  });

  it('a broken image falls back to the rollback images after the gate', async () => {
    const { d, runs } = setup([blog()]);
    const rollback = { web: `nginx:1.27@${DIGEST_OLD}` };
    const r = await d.handle(
      rpc('stack.apply', { project: 'blog', images: { web: 'nginx:9.9-broken' }, rollback }),
    );
    expect(r).toMatchObject({ ok: true, data: { outcome: 'rolled_back' } });
    if (r.ok) expect((r.data as { reason: string }).reason).toMatch(/exited \(code 1\)/);
    const ov = await readFile(path.join(homelab, 'stack-overrides', 'blog.yml'), 'utf8');
    expect(JSON.parse(ov)).toEqual({ services: { web: { image: rollback.web } } });
    expect(runs.filter((x) => x.args.includes('up'))).toHaveLength(2);
  });

  it('without rollback images it restores the previous override (none: removed)', async () => {
    const { d } = setup([blog()]);
    const r = await d.handle(
      rpc('stack.apply', { project: 'blog', images: { web: 'nginx:9.9-broken' }, rollback: null }),
    );
    expect(r).toMatchObject({ ok: true, data: { outcome: 'rolled_back' } });
    await expect(
      readFile(path.join(homelab, 'stack-overrides', 'blog.yml'), 'utf8'),
    ).rejects.toThrow();
  });

  it('reports rollback_failed when the old state does not come back either', async () => {
    const { d } = setup([blog()], 'nginx');
    const r = await d.handle(
      rpc('stack.apply', {
        project: 'blog',
        images: { web: 'nginx:2' },
        rollback: { web: 'nginx:1' },
      }),
    );
    expect(r).toMatchObject({ ok: true, data: { outcome: 'rollback_failed' } });
  });

  it('refuses unknown services, protected projects and bad image refs', async () => {
    const { d, runs } = setup([blog()]);
    expect(
      await d.handle(
        rpc('stack.apply', { project: 'blog', images: { db: 'postgres:16' }, rollback: null }),
      ),
    ).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    for (const ref of ['--privileged', 'nginx;rm -rf /', 'http://x/y', 'NGINX']) {
      expect(
        await d.handle(
          rpc('stack.apply', { project: 'blog', images: { web: ref }, rollback: null }),
        ),
      ).toMatchObject({ ok: false, error: { code: 'invalid_params' } });
    }
    const p = setup([blog(), blog(AGENT_ID, { 'hz.role': 'core' })]);
    expect(
      await p.d.handle(
        rpc('stack.apply', { project: 'blog', images: { web: 'nginx:1' }, rollback: null }),
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_allowed' } });
    expect(runs).toEqual([]);
    expect(p.runs).toEqual([]);
  });

  it('an empty image map removes the override and ups without it', async () => {
    const { d, runs } = setup([blog()]);
    await d.handle(
      rpc('stack.apply', { project: 'blog', images: { web: 'nginx:1.28' }, rollback: null }),
    );
    runs.length = 0;
    const r = await d.handle(rpc('stack.apply', { project: 'blog', images: {}, rollback: null }));
    expect(r).toMatchObject({ ok: true, data: { outcome: 'applied' } });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args.join(' ')).not.toContain('stack-overrides');
  });
});

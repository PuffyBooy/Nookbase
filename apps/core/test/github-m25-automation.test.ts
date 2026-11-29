import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  previewListResponseSchema,
  previewResponseSchema,
  repoOptionsSchema,
  updateScanResponseSchema,
  type RepoOptions,
} from '@hz/shared';
import { servers } from '../src/db/schema.js';
import { scrubAddresses } from '../src/github/deploys.js';
import { notifySignature } from '../src/github/notify.js';
import {
  GITHUB_POLL_BUSY_MS,
  GITHUB_POLL_MS,
  GITHUB_POLL_QUIET_MS,
  pollIntervalMs,
} from '../src/github/service.js';
import {
  composeImages,
  parseImage,
  pickUpdate,
  replaceImage,
  updateBranch,
} from '../src/github/updates.js';
import { stepUp, until, type WsClient } from './agent-helpers.js';
import { deployDone, pollOnce } from './github-helpers.js';
import { setContainer, withM25, writes, type M25Setup } from './github-m25-helpers.js';
import type { TestApp } from './helpers.js';

let t: TestApp | undefined;
const clients: WsClient[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.ws.terminate();
  await t?.app.close();
  t = undefined;
});

async function setup(opts: Parameters<typeof withM25>[1] = {}): Promise<M25Setup> {
  const s = await withM25(clients, opts);
  t = s.t;
  return s;
}

const inject = (
  s: M25Setup,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
) =>
  s.t.app.inject({
    method,
    url,
    headers: s.headers,
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });

async function options(s: M25Setup, patch: Partial<RepoOptions>): Promise<RepoOptions> {
  const cur = repoOptionsSchema.parse(
    (await inject(s, 'GET', `/api/github/repos/${s.repoId}/options`)).json(),
  );
  const res = await inject(s, 'PUT', `/api/github/repos/${s.repoId}/options`, { ...cur, ...patch });
  expect(res.statusCode, res.body).toBe(200);
  return repoOptionsSchema.parse(res.json());
}

async function deploy(s: M25Setup): Promise<void> {
  const res = await inject(s, 'POST', `/api/github/targets/${s.targetId}/deploy`, {});
  expect(res.statusCode, res.body).toBe(202);
  await deployDone(s, s.targetId);
  await s.t.app.hzCore.githubExt.idle();
}

describe('M25 image update helpers', () => {
  it('parses images, picks the newest allowed update and rewrites only that line', () => {
    expect(parseImage('nginx:1.25.3')).toMatchObject({
      registry: 'dockerhub',
      path: 'library/nginx',
    });
    expect(parseImage('ghcr.io/owner/app:2.0.0')).toMatchObject({
      registry: 'ghcr',
      path: 'owner/app',
    });
    expect(parseImage('quay.io/x/y:1.0.0')).toBeNull();
    expect(parseImage('nginx')).toBeNull();
    expect(parseImage('nginx@sha256:abc')).toBeNull();
    const tags = ['1.25.3', '1.25.4', '1.26.0', '2.0.0', '2.1.0-rc1', 'latest'];
    expect(pickUpdate('1.25.3', tags, 'patch')).toEqual({ to: '1.25.4', kind: 'patch' });
    expect(pickUpdate('1.25.3', tags, 'minor')).toEqual({ to: '1.26.0', kind: 'minor' });
    expect(pickUpdate('1.25.3', tags, 'major')).toEqual({ to: '2.0.0', kind: 'major' });
    expect(pickUpdate('2.0.0', tags, 'major')).toBeNull();
    const yml = 'services:\n  web:\n    image: nginx:1.25.3\n  db:\n    image: postgres:16.1\n';
    expect(composeImages(yml)).toEqual(['nginx:1.25.3', 'postgres:16.1']);
    expect(replaceImage(yml, 'nginx:1.25.3', 'nginx:1.25.4')).toBe(yml.replace('1.25.3', '1.25.4'));
    expect(updateBranch('nginx', '1.25.4')).toMatch(/^hz\/update-nginx-1\.25\.4$/);
  });
});

describe('M25 deploy status back to GitHub', () => {
  it('writes commit status and deployment per deploy, only with write access', async () => {
    const s = await setup();
    await deploy(s);
    expect(writes(s.gh)).toEqual([]);
    await stepUp(s.t, s.secret, s.cookie);
    await inject(s, 'PUT', `/api/github/repos/${s.repoId}/write`, { enabled: true });
    await deploy(s);
    expect(s.m25.statuses.map((x) => [x.sha, x.state, x.context])).toEqual([
      [s.sha, 'success', 'homelab/ziel-1'],
    ]);
    // Pseudonymised by default: "Ziel 1", never the server name.
    expect(s.m25.statuses[0]?.description).toBe('Läuft auf Ziel 1');
    expect(s.m25.deployments).toHaveLength(1);
    expect(s.m25.deployments[0]?.environment).toBe('Ziel 1');
    expect(s.m25.deployments[0]?.statuses).toEqual(['success']);
    s.behaviour.deploy = { kind: 'fail', code: 1 };
    await deploy(s);
    expect(s.m25.statuses.at(-1)?.state).toBe('failure');
    expect(s.m25.deployments.at(-1)?.statuses).toEqual(['failure']);
    // Off for the repo: no status at all.
    await options(s, { deployStatus: false });
    const before = writes(s.gh).length;
    s.behaviour.deploy = { kind: 'ok' };
    await deploy(s);
    expect(writes(s.gh)).toHaveLength(before);
  });
});

describe('M25 Meldung als Issue', () => {
  it('a failed deploy opens one issue, a second failure adds nothing, success closes it', async () => {
    const s = await setup({ write: true });
    await options(s, { issues: true, deployStatus: false });
    s.behaviour.deploy = { kind: 'fail', code: 1 };
    await deploy(s);
    await deploy(s);
    expect(s.m25.issues).toHaveLength(1);
    const issue = s.m25.issues[0];
    expect(issue?.title).toMatch(/fehlgeschlagen/);
    // Pseudonymised by default: no server name in the text.
    const serverName =
      s.t.db.db.select({ name: servers.name }).from(servers).where(eq(servers.id, s.serverId)).get()
        ?.name ?? 'x';
    expect(`${issue?.title} ${issue?.body}`).not.toContain(serverName);
    expect(issue?.title).toContain('Ziel 1');
    s.behaviour.deploy = { kind: 'ok' };
    await deploy(s);
    expect(issue?.state).toBe('closed');
    expect(issue?.comments[0]).toMatch(/^Behoben/);
  });

  it('CRIT of a deployed container opens an issue and recovery closes it', async () => {
    const s = await setup({ write: true });
    await options(s, { issues: true });
    setContainer(s, 'exited', 'none');
    const alerts = s.t.app.hzCore.alerts;
    const key = `container:${s.serverId}:blog-web-1`;
    alerts.raise(key, 'crit', 'Container gestoppt', 'blog-web-1', s.serverId, 'container');
    await s.t.app.hzCore.githubExt.idle();
    expect(s.m25.issues).toHaveLength(1);
    alerts.raise(key, 'warn', 'Container', 'blog-web-1', s.serverId, 'container');
    alerts.raise(key, 'crit', 'Container gestoppt', 'blog-web-1', s.serverId, 'container');
    await s.t.app.hzCore.githubExt.idle();
    expect(s.m25.issues).toHaveLength(1);
    alerts.resolve(key, { title: 'Container läuft', body: 'blog-web-1' });
    await s.t.app.hzCore.githubExt.idle();
    expect(s.m25.issues[0]?.state).toBe('closed');
  });
});

describe('M25 update PRs', () => {
  it('opens one PR per update on hz/ branches, never twice, at most 5', async () => {
    const s = await setup({ write: true });
    const images = ['nginx', 'redis', 'postgres', 'caddy', 'traefik', 'httpd', 'memcached'];
    s.m25.compose.set('admin/blog', {
      name: 'compose.yml',
      text: `services:\n${images.map((i) => `  ${i}:\n    image: ${i}:1.0.0\n`).join('')}`,
    });
    for (const i of images)
      s.m25.registry.set(`library/${i}`, ['1.0.0', '1.0.1', '1.1.0', '2.0.0']);
    // Off: only the note, no registry call.
    let scan = updateScanResponseSchema.parse(
      (await inject(s, 'POST', `/api/github/repos/${s.repoId}/updates/scan`)).json(),
    );
    expect(scan.updates).toEqual([]);
    expect(scan.note).toMatch(/aus/);
    await options(s, { updates: 'patch', deployStatus: false });
    scan = updateScanResponseSchema.parse(
      (await inject(s, 'POST', `/api/github/repos/${s.repoId}/updates/scan`)).json(),
    );
    expect(scan.file).toBe('compose.yml');
    expect(scan.updates.map((u) => u.to)).toEqual(images.map(() => '1.0.1'));
    expect(scan.updates.filter((u) => u.pull !== null)).toHaveLength(5);
    for (const w of writes(s.gh)) {
      if (w.path.endsWith('/git/refs')) continue;
      expect(w.path).toMatch(/\/(contents\/compose\.yml|pulls)$/);
    }
    for (const r of s.gh.requests.filter((x) => x.method !== 'GET')) {
      const b = r.body as { ref?: string; branch?: string; head?: string };
      const branch = b.ref?.replace(/^refs\/heads\//, '') ?? b.branch ?? b.head;
      expect(branch, r.path).toMatch(/^hz\/update-/);
    }
    expect(s.m25.written[0]?.text).toContain('nginx:1.0.1');
    // The registry never sees the GitHub token.
    for (const r of s.gh.requests.filter((x) => new URL(x.url).hostname !== 'api.github.com'))
      expect(JSON.stringify(r.headers)).not.toMatch(/gh[pousr]_|github_pat_/);
    // Second scan: nothing new (limit reached, existing PRs kept).
    const pulls = s.m25.pulls.get('admin/blog')?.length;
    scan = updateScanResponseSchema.parse(
      (await inject(s, 'POST', `/api/github/repos/${s.repoId}/updates/scan`)).json(),
    );
    expect(s.m25.pulls.get('admin/blog')?.length).toBe(pulls);
    expect(scan.updates.filter((u) => u.pull !== null)).toHaveLength(5);
  });
});

describe('M25 Push aus dem CI', () => {
  it('HMAC-signed hint polls; bad signature, replay, funnel and foreign IP are refused', async () => {
    const s = await setup({ deploy: false });
    const send = (
      headers: Record<string, string>,
      payload: unknown,
      remoteAddress = '100.70.1.2',
    ) =>
      s.t.app.inject({
        method: 'POST',
        url: '/api/github/notify',
        headers: { 'content-type': 'application/json', ...headers },
        payload: JSON.stringify(payload),
        remoteAddress,
      });
    const ts = String(Math.floor(s.t.clock.t / 1000));
    // Off by default: 404.
    expect((await send({}, { repo: 'admin/blog' })).statusCode).toBe(404);
    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await inject(s, 'PUT', '/api/github/notify/settings', { enabled: true })).statusCode,
    ).toBe(200);
    const sec = await inject(s, 'POST', '/api/github/notify/secret');
    const secret = (sec.json() as { secret: string }).secret;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    // Shown once: settings only say whether one is set.
    const settings = await inject(s, 'GET', '/api/github/notify/settings');
    expect(settings.json()).toEqual({ enabled: true, secretSet: true });
    expect(settings.body).not.toContain(secret);
    const sig = notifySignature(secret, ts, 'admin/blog');
    const good = { 'x-hz-timestamp': ts, 'x-hz-signature': sig };
    expect(
      (
        await send(
          { ...good, 'x-hz-signature': `sha256=${'0'.repeat(64)}` },
          { repo: 'admin/blog' },
        )
      ).statusCode,
    ).toBe(401);
    expect((await send({}, { repo: 'admin/blog' })).statusCode).toBe(401);
    expect((await send(good, { repo: 'admin/other' })).statusCode).toBe(401);
    const old = String(Number(ts) - 301);
    expect(
      (
        await send(
          { 'x-hz-timestamp': old, 'x-hz-signature': notifySignature(secret, old, 'admin/blog') },
          { repo: 'admin/blog' },
        )
      ).statusCode,
    ).toBe(401);
    expect(
      (await send({ ...good, 'tailscale-funnel-request': '?1' }, { repo: 'admin/blog' }))
        .statusCode,
    ).toBe(403);
    expect((await send(good, { repo: 'admin/blog' }, '203.0.113.5')).statusCode).toBe(403);
    const polls = s.gh.countPath('/repos/admin/blog/commits');
    const ok = await send(good, { repo: 'admin/blog' });
    expect(ok.statusCode).toBe(202);
    await until(() => s.gh.countPath('/repos/admin/blog/commits') > polls);
    // Replay of the same signed message.
    expect((await send(good, { repo: 'admin/blog' })).statusCode).toBe(401);
    // Never echoes anything, never needs a session.
    expect(ok.body).toBe('{"ok":true}');
  });
});

describe('M25 preview deploys', () => {
  it('deploys a PR into previews/pr-*, refuses forks, removes it when the PR closes', async () => {
    const s = await setup({ write: true });
    s.t.db.db
      .update(servers)
      .set({ tailscaleIp: '100.101.102.103' })
      .where(eq(servers.id, s.serverId))
      .run();
    s.m25.addPull('admin/blog', { number: 7 });
    s.m25.addPull('admin/blog', { number: 8, fork: 'stranger/blog' });
    // No preview server yet.
    await stepUp(s.t, s.secret, s.cookie);
    expect(
      (await inject(s, 'POST', `/api/github/repos/${s.repoId}/pulls/7/preview`)).statusCode,
    ).toBe(409);
    await options(s, { previewServerId: s.serverId, previewComment: true, deployStatus: false });
    expect(
      (await inject(s, 'POST', `/api/github/repos/${s.repoId}/pulls/8/preview`)).statusCode,
    ).toBe(403);
    const res = await inject(s, 'POST', `/api/github/repos/${s.repoId}/pulls/7/preview`);
    expect(res.statusCode, res.body).toBe(202);
    const p = previewResponseSchema.parse(res.json()).preview;
    expect(p.project).toBe('pr-7-blog');
    expect(p.port).toBe(20000);
    await until(() => s.rpcs.filter((r) => r.action === 'deploy.run').length === 2);
    const run = s.rpcs.filter((r) => r.action === 'deploy.run').at(-1);
    expect(run?.params).toMatchObject({
      dir: '/opt/homelab/previews/pr-7-blog',
      method: 'compose',
      preview: { project: 'pr-7-blog', port: 20000, bindIp: '100.101.102.103' },
    });
    await s.t.app.hzCore.githubExt.idle();
    const list = previewListResponseSchema.parse(
      (await inject(s, 'GET', '/api/github/previews')).json(),
    );
    expect(list.previews[0]).toMatchObject({
      status: 'running',
      url: 'http://100.101.102.103:20000',
    });
    expect(s.m25.prComments[0]?.body).toMatch(/läuft auf Ziel 1, Link in der Zentrale/);
    expect(s.m25.prComments[0]?.body).not.toContain('100.101.102.103');
    // PR merged/closed: the next round removes it via deploy.remove (pr-* only).
    const pull = s.m25.pulls.get('admin/blog')?.find((x) => x.number === 7);
    if (pull) pull.state = 'closed';
    await s.t.app.hzCore.githubExt.previews.tick();
    const rm = s.rpcs.filter((r) => r.action === 'deploy.remove');
    expect(rm.map((r) => r.params)).toEqual([
      { dir: '/opt/homelab/previews/pr-7-blog', project: 'pr-7-blog' },
    ]);
    expect(
      previewListResponseSchema.parse((await inject(s, 'GET', '/api/github/previews')).json())
        .previews,
    ).toEqual([]);
  });

  it('a preview is removed after 7 days at the latest', async () => {
    const s = await setup({ write: true });
    s.t.db.db
      .update(servers)
      .set({ tailscaleIp: '100.101.102.103' })
      .where(eq(servers.id, s.serverId))
      .run();
    s.m25.addPull('admin/blog', { number: 9 });
    await stepUp(s.t, s.secret, s.cookie);
    await options(s, { previewServerId: s.serverId });
    expect(
      (await inject(s, 'POST', `/api/github/repos/${s.repoId}/pulls/9/preview`)).statusCode,
    ).toBe(202);
    await s.t.app.hzCore.githubExt.idle();
    s.t.clock.advance(7 * 24 * 60 * 60_000 + 1);
    await s.t.app.hzCore.githubExt.previews.tick();
    expect(s.rpcs.some((r) => r.action === 'deploy.remove')).toBe(true);
    expect(s.t.app.hzCore.githubExt.previews.list()).toEqual([]);
  });
});

describe('M25 adaptive polling', () => {
  it('10 s while busy, 60 s normally, 5 min after a quiet day; the rate limit only stretches', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    const base = { now, lastActivityAt: now - 60_000, rateRemaining: 5000 };
    expect(pollIntervalMs({ ...base, busy: true })).toBe(GITHUB_POLL_BUSY_MS);
    expect(pollIntervalMs({ ...base, busy: false })).toBe(GITHUB_POLL_MS);
    const quiet = { ...base, lastActivityAt: now - 25 * 60 * 60_000 };
    expect(pollIntervalMs({ ...quiet, busy: false })).toBe(GITHUB_POLL_QUIET_MS);
    expect(pollIntervalMs({ ...base, busy: true, rateRemaining: 300 })).toBe(GITHUB_POLL_MS);
    expect(pollIntervalMs({ ...base, busy: true, rateRemaining: 50 })).toBe(GITHUB_POLL_QUIET_MS);
    expect(pollIntervalMs({ ...base, busy: true, rateRemaining: null })).toBe(GITHUB_POLL_BUSY_MS);
  });

  it('polls a repo with a running CI every 10 s and a quiet one only every 5 min', async () => {
    const s = await setup({ deploy: false });
    const tick = async (ms: number): Promise<void> => {
      s.t.clock.advance(ms);
      await s.keepAlive();
      await s.t.app.hzCore.scheduler.tick();
      await s.t.app.hzCore.github.idle();
    };
    const commits = () => s.gh.countPath('/repos/admin/blog/commits');
    const sha = s.gh.push('admin/blog', 'Running');
    s.gh.ci(sha, 'in_progress');
    await pollOnce(s);
    expect(s.t.app.hzCore.github.summary(s.repoId)?.ci).toBe('busy');
    let n = commits();
    await tick(10_000);
    expect(commits()).toBeGreaterThan(n);
    // CI done: back to 60 s.
    s.gh.ci(sha, 'success');
    await tick(10_000);
    n = commits();
    await tick(10_000);
    expect(commits()).toBe(n);
    await tick(50_000);
    expect(commits()).toBeGreaterThan(n);
    // A day without changes: only every 5 min.
    for (let i = 0; i < 25; i++) await tick(60 * 60_000);
    n = commits();
    await tick(60_000);
    await tick(60_000);
    expect(commits()).toBe(n);
    await tick(3 * 60_000);
    expect(commits()).toBeGreaterThan(n);
  });
});

describe('M25 texts to GitHub', () => {
  it('agent reasons lose IP addresses and host names, file names stay', () => {
    const out = scrubAddresses(
      'pull failed: dial tcp 192.168.1.20:5000 and [fd7a:115c:a1e0::5]:443 via heimserver.tail1234.ts.net, compose.yml line 3 at 23:04:05',
    );
    expect(out).not.toMatch(/192\.168|fd7a|ts\.net|heimserver/);
    expect(out).toContain('compose.yml');
    expect(out).toContain('23:04:05');
  });
});

describe('M25 preview RAM reserve', () => {
  it('refuses a preview when the M10 reserve leaves too little RAM', async () => {
    const s = await setup({ write: true });
    s.t.db.db
      .update(servers)
      .set({ tailscaleIp: '100.101.102.103' })
      .where(eq(servers.id, s.serverId))
      .run();
    s.m25.addPull('admin/blog', { number: 11 });
    await stepUp(s.t, s.secret, s.cookie);
    await options(s, { previewServerId: s.serverId });
    s.t.app.hzCore.githubExt.previews.setRamControl({
      ramCheck: () => ({
        kind: 'insufficient',
        details: {
          freeBytes: 600 * 1024 ** 2,
          reserveBytes: 400 * 1024 ** 2,
          neededBytes: 512 * 1024 ** 2,
        },
      }),
      holdRam: () => () => undefined,
    });
    const runs = s.rpcs.filter((r) => r.action === 'deploy.run').length;
    const res = await inject(s, 'POST', `/api/github/repos/${s.repoId}/pulls/11/preview`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'insufficient_ram' });
    expect(JSON.stringify(res.json())).toMatch(/Zu wenig RAM/);
    expect(s.rpcs.filter((r) => r.action === 'deploy.run')).toHaveLength(runs);
  });
});

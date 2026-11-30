import { afterEach, describe, expect, it } from 'vitest';
import {
  githubPermissionReportSchema,
  jobLogResponseSchema,
  pullListResponseSchema,
  releaseListResponseSchema,
  releaseResponseSchema,
  runListResponseSchema,
  workflowListResponseSchema,
  deployResponseSchema,
} from '@hz/shared';
import { checkDispatchInputs, dispatchInputs, logTail, nextReleaseTag } from '../src/github/ext.js';
import { parseTokenExpiry } from '../src/github/client.js';
import { stepUp, until, type WsClient } from './agent-helpers.js';
import { deployDone, OTHER_TOKEN, pollOnce, setToken, target, TOKEN } from './github-helpers.js';
import { setContainer, withM25, writes, type M25Setup } from './github-m25-helpers.js';
import type { TestApp } from './helpers.js';

/** Waits until a deploy row left running. */
async function finished(s: M25Setup, id: string): Promise<void> {
  await until(() => s.t.app.hzCore.github.deployer.row(id)?.status !== 'running');
}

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

const get = (s: M25Setup, url: string) =>
  s.t.app.inject({ method: 'GET', url, headers: s.headers });
const post = (s: M25Setup, url: string, payload: Record<string, unknown> = {}) =>
  s.t.app.inject({ method: 'POST', url, headers: s.headers, payload });

describe('M25 helpers', () => {
  it('parses the token expiry header', () => {
    expect(parseTokenExpiry('2026-12-31 12:00:00 UTC')).toBe(Date.parse('2026-12-31T12:00:00Z'));
    expect(parseTokenExpiry('2026-12-31 12:00:00 +0100')).toBe(Date.parse('2026-12-31T11:00:00Z'));
    expect(parseTokenExpiry('soon')).toBeNull();
    expect(parseTokenExpiry(null)).toBeNull();
  });

  it('next release tag counts per day', () => {
    const now = Date.parse('2026-11-29T12:00:00Z');
    expect(nextReleaseTag([], now)).toBe('v2026.11.29-1');
    expect(nextReleaseTag(['v2026.11.29-1', 'v2026.11.29-3', 'v2026.11.28-9', 'x'], now)).toBe(
      'v2026.11.29-4',
    );
  });

  it('reads workflow_dispatch inputs and checks values against them', () => {
    const yaml = [
      'name: Deploy',
      'on:',
      '  push: {}',
      '  workflow_dispatch:',
      '    inputs:',
      '      env:',
      '        type: choice',
      '        options: [staging, prod]',
      '        required: true',
      '      dry:',
      '        type: boolean',
      '        default: true',
      '      note:',
      '        description: Notiz',
    ].join('\n');
    const inputs = dispatchInputs(yaml);
    expect(inputs?.map((i) => [i.name, i.type])).toEqual([
      ['env', 'choice'],
      ['dry', 'boolean'],
      ['note', 'string'],
    ]);
    expect(dispatchInputs('on: push')).toBeNull();
    expect(dispatchInputs('on: [push, workflow_dispatch]')).toEqual([]);
    expect(checkDispatchInputs(inputs ?? [], { env: 'prod', dry: false })).toEqual({
      env: 'prod',
      dry: 'false',
    });
    expect(() => checkDispatchInputs(inputs ?? [], { env: 'nope' })).toThrow();
    expect(() => checkDispatchInputs(inputs ?? [], {})).toThrow();
    expect(() => checkDispatchInputs(inputs ?? [], { env: 'prod', other: 'x' })).toThrow();
    expect(() => checkDispatchInputs(inputs ?? [], { env: 'prod', dry: 'yes' })).toThrow();
  });

  it('log tail keeps the last lines and redacts secrets', () => {
    const fake = `ghp_${'a'.repeat(36)}`;
    const text = `${Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n')}\nTOKEN=${fake}\npassword: hunter2\n\x1b[31mred\x1b[0m\n`;
    const { lines, truncated } = logTail(text, ['my-secret-value']);
    expect(lines).toHaveLength(300);
    expect(truncated).toBe(true);
    const joined = lines.join('\n');
    expect(joined).not.toContain(fake);
    expect(joined).not.toContain('hunter2');
    expect(joined).toContain('red');
    expect(joined).not.toContain('\x1b');
  });
});

describe('M25 permission report', () => {
  it('flags a too broad classic token', async () => {
    const s = await setup();
    s.gh.userHeaders = { 'x-oauth-scopes': 'repo, delete_repo, workflow, read:org' };
    const res = await post(s, '/api/github/permissions/check');
    expect(res.statusCode).toBe(200);
    const r = githubPermissionReportSchema.parse(res.json());
    expect(r.tokenKind).toBe('classic');
    expect(r.scopes).toContain('delete_repo');
    expect(r.warnings.join(' ')).toMatch(/delete_repo/);
    expect(r.warnings.join(' ')).toMatch(/workflow/);
    expect(r.rows.find((x) => x.key === 'administration')?.verdict).toBe('too_much');
    // Stored, readable later.
    const again = await get(s, '/api/github/permissions');
    expect(githubPermissionReportSchema.parse(again.json()).tokenKind).toBe('classic');
  });

  it('probes a fine-grained token, learns missing write rights, warns before expiry', async () => {
    const s = await setup({ write: true });
    s.gh.userHeaders = {
      'github-authentication-token-expiration': new Date(s.t.clock.t + 5 * 86_400_000)
        .toISOString()
        .replace('T', ' ')
        .replace(/\.\d+Z$/, ' UTC'),
    };
    s.m25.probe.set('/actions/permissions', 403);
    s.m25.probe.set('/issues', 403);
    s.m25.probe.set('/pulls', 200);
    s.m25.probe.set('/deployments', 200);
    let r = githubPermissionReportSchema.parse(
      (await post(s, '/api/github/permissions/check')).json(),
    );
    expect(r.tokenKind).toBe('fine_grained');
    expect(r.probeRepo).toBe('admin/blog');
    const row = (k: string) => r.rows.find((x) => x.key === k);
    expect(row('metadata')?.verdict).toBe('ok');
    expect(row('administration')?.verdict).toBe('ok');
    expect(row('issues')?.verdict).toBe('optional');
    expect(row('actions')?.verdict).toBe('unknown');
    expect(r.expiresAt).not.toBeNull();
    const alert = s.t.app.hzCore.alerts.active('github:token-expiry');
    expect(alert?.level).toBe('warn');
    expect(alert?.title).toMatch(/5 Tagen/);

    // A re-run GitHub refuses with 403 teaches the report: Actions write is missing.
    s.m25.probe.clear();
    s.m25.writeDenied.add('actions');
    s.gh.ci(s.sha, 'failure', { workflowId: 2 });
    const runId = s.gh.runs[0]?.id ?? 0;
    const rerun = await post(s, `/api/github/repos/${s.repoId}/runs/${runId}/rerun-failed`);
    expect(rerun.statusCode).toBe(502);
    r = githubPermissionReportSchema.parse((await post(s, '/api/github/permissions/check')).json());
    expect(r.rows.find((x) => x.key === 'actions')?.verdict).toBe('missing');

    // A new token without expiry resolves the alert.
    s.gh.userHeaders = {};
    await setToken(s, OTHER_TOKEN);
    await s.t.app.hzCore.githubExt.idle();
    expect(s.t.app.hzCore.alerts.active('github:token-expiry')).toBeNull();
  });
});

describe('M25 pull requests', () => {
  it('a green PR is merged with step-up, a red one offers no merge', async () => {
    const s = await setup({ write: true });
    const green = s.m25.addPull('admin/blog', { number: 7, title: 'Neue Startseite' });
    const red = s.m25.addPull('admin/blog', { number: 8, title: '<script>alert(1)</script>' });
    s.gh.ci(green.headSha, 'success', { branch: green.headRef });
    s.gh.ci(red.headSha, 'failure', { branch: red.headRef });
    const res = await get(s, '/api/github/pulls');
    expect(res.statusCode).toBe(200);
    const { pulls } = pullListResponseSchema.parse(res.json());
    const g = pulls.find((p) => p.number === 7);
    const r = pulls.find((p) => p.number === 8);
    expect(g).toMatchObject({ ci: 'ok', canMerge: true, mergeBlock: null, writeEnabled: true });
    expect(r).toMatchObject({ ci: 'crit', canMerge: false, mergeBlock: 'CI ist nicht grün' });
    // Foreign text comes back unchanged as a plain string (the UI renders text, never HTML).
    expect(r?.title).toBe('<script>alert(1)</script>');

    s.t.clock.advance(16 * 60_000); // step-up of "Schreibzugriff" expired
    const refused = await post(s, `/api/github/repos/${s.repoId}/pulls/8/merge`);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: 'step_up_required' });
    await stepUp(s.t, s.secret, s.cookie);
    const red409 = await post(s, `/api/github/repos/${s.repoId}/pulls/8/merge`);
    expect(red409.statusCode).toBe(409);
    expect(writes(s.gh).some((w) => w.path.includes('/pulls/8/merge'))).toBe(false);

    const merged = await post(s, `/api/github/repos/${s.repoId}/pulls/7/merge`);
    expect(merged.statusCode).toBe(200);
    expect(merged.json()).toMatchObject({ merged: true });
    expect(green.merged).toBe(true);
    const put = s.gh.requests.find((x) => x.method === 'PUT' && x.path.endsWith('/pulls/7/merge'));
    expect(put?.body).toEqual({ merge_method: 'merge', sha: green.headSha });
  });

  it('updates the branch and closes a PR', async () => {
    const s = await setup({ write: true });
    s.m25.addPull('admin/blog', { number: 3 });
    expect((await post(s, `/api/github/repos/${s.repoId}/pulls/3/update-branch`)).statusCode).toBe(
      200,
    );
    expect((await post(s, `/api/github/repos/${s.repoId}/pulls/3/close`)).statusCode).toBe(200);
    expect(s.m25.pulls.get('admin/blog')?.[0]?.state).toBe('closed');
    const { pulls } = pullListResponseSchema.parse((await get(s, '/api/github/pulls')).json());
    expect(pulls).toHaveLength(0);
  });
});

describe('M25 actions', () => {
  it('lists runs and jobs, shows the failed log, re-runs failed jobs', async () => {
    const s = await setup({ write: true, captureLogs: true });
    s.gh.ci(s.sha, 'failure', { workflowId: 2 });
    const run = s.gh.runs[0];
    if (!run) throw new Error('no run');
    s.m25.jobs.push({
      id: 55,
      runId: run.id,
      name: 'test',
      status: 'completed',
      conclusion: 'failure',
      log: `step 1\nAuthorization: Bearer ${TOKEN}\nexpected 1 got 2\n`,
    });
    const runs = runListResponseSchema.parse(
      (await get(s, `/api/github/repos/${s.repoId}/runs`)).json(),
    );
    expect(runs.runs.find((r) => r.id === run.id)?.ci).toBe('crit');
    const jobs = await get(s, `/api/github/repos/${s.repoId}/runs/${run.id}/jobs`);
    expect(jobs.json()).toMatchObject({ jobs: [{ id: 55, ci: 'crit' }] });
    const logRes = await get(s, `/api/github/repos/${s.repoId}/jobs/55/log`);
    expect(logRes.statusCode).toBe(200);
    const log = jobLogResponseSchema.parse(logRes.json());
    expect(log.lines.at(-1)).toBe('expected 1 got 2');
    expect(logRes.body).not.toContain(TOKEN);
    // The signed log URL got no token.
    const dl = s.gh.requests.find((r) =>
      new URL(r.url).hostname.endsWith('.githubusercontent.com'),
    );
    expect(dl?.headers.authorization).toBeUndefined();

    const rerun = await post(s, `/api/github/repos/${s.repoId}/runs/${run.id}/rerun-failed`);
    expect(rerun.statusCode).toBe(200);
    expect(s.m25.reruns).toEqual([run.id]);
    expect(s.t.logs.join('\n')).not.toContain(TOKEN);
  });

  it('starts a workflow with checked inputs', async () => {
    const s = await setup({ write: true });
    s.m25.workflows.set('admin/blog', [
      {
        id: 9,
        name: 'Deploy',
        path: '.github/workflows/deploy.yml',
        yaml: 'on:\n  workflow_dispatch:\n    inputs:\n      env:\n        type: choice\n        options: [staging, prod]\n        required: true\n',
      },
      { id: 10, name: 'CI', path: '.github/workflows/ci.yml', yaml: 'on: push\n' },
    ]);
    const wf = workflowListResponseSchema.parse(
      (await get(s, `/api/github/repos/${s.repoId}/workflows`)).json(),
    );
    expect(wf.workflows.map((w) => [w.id, w.dispatch])).toEqual([
      [9, true],
      [10, false],
    ]);
    const bad = await post(s, `/api/github/repos/${s.repoId}/workflows/9/dispatch`, {
      ref: 'main',
      inputs: { env: 'evil' },
    });
    expect(bad.statusCode).toBe(400);
    const noDispatch = await post(s, `/api/github/repos/${s.repoId}/workflows/10/dispatch`, {
      ref: 'main',
    });
    expect(noDispatch.statusCode).toBe(409);
    expect(s.m25.dispatches).toHaveLength(0);
    const ok = await post(s, `/api/github/repos/${s.repoId}/workflows/9/dispatch`, {
      ref: 'main',
      inputs: { env: 'prod' },
    });
    expect(ok.statusCode).toBe(200);
    expect(s.m25.dispatches).toEqual([
      { workflowId: 9, body: { ref: 'main', inputs: { env: 'prod' } } },
    ]);
  });
});

describe('M25 releases', () => {
  it('creates a release from LIVE, rolls back to the previous release, a broken release falls back', async () => {
    const s = await setup({ write: true });
    const first = target(s, s.repoId, s.targetId).liveSha;
    expect(first).toBe(s.sha);
    await stepUp(s.t, s.secret, s.cookie);
    const rel1 = await post(s, `/api/github/repos/${s.repoId}/releases`, { targetId: s.targetId });
    expect(rel1.statusCode).toBe(200);
    const r1 = releaseResponseSchema.parse(rel1.json()).release;
    expect(r1.tag).toMatch(/^v\d{4}\.\d{2}\.\d{2}-1$/);
    expect(r1.sha).toBe(s.sha);

    // New commit deployed, second release.
    const sha2 = s.gh.push('admin/blog', 'Second');
    s.gh.ci(sha2, 'success');
    await pollOnce(s);
    const d2 = await post(s, `/api/github/targets/${s.targetId}/deploy`, {});
    expect(d2.statusCode).toBe(202);
    await deployDone(s, s.targetId);
    const rel2 = await post(s, `/api/github/repos/${s.repoId}/releases`, { targetId: s.targetId });
    const r2 = releaseResponseSchema.parse(rel2.json()).release;
    expect(r2.tag).toMatch(/-2$/);
    const created = s.gh.requests.find((r) => r.method === 'POST' && r.path.endsWith('/releases'));
    expect(JSON.stringify(created?.body)).toContain('Initial commit');

    const list = releaseListResponseSchema.parse(
      (await get(s, `/api/github/repos/${s.repoId}/releases`)).json(),
    );
    expect(list.releases.map((r) => r.tag)).toEqual([r2.tag, r1.tag]);
    expect(list.releases[0]?.liveOn).toEqual([s.targetId]);

    // Rollback to the previous release.
    const back = await post(s, `/api/github/targets/${s.targetId}/release-deploy`, { tag: r1.tag });
    expect(back.statusCode).toBe(202);
    const backDeploy = deployResponseSchema.parse(back.json()).deploy;
    expect(backDeploy.trigger).toBe('release');
    await finished(s, backDeploy.id);
    // Health gate: the target stays locked until the containers are healthy.
    expect(s.t.app.hzCore.github.deployer.isBusy(s.targetId)).toBe(true);
    setContainer(s, 'running', 'starting');
    s.t.app.hzCore.githubExt.gate.tick();
    expect(s.t.app.hzCore.github.deployer.isBusy(s.targetId)).toBe(true);
    setContainer(s, 'running', 'healthy');
    s.t.app.hzCore.githubExt.gate.tick();
    await deployDone(s, s.targetId);
    expect(target(s, s.repoId, s.targetId).liveSha).toBe(s.sha);

    // Release deploy ok, but the container turns unhealthy: gate fails, way back to LIVE.
    const sick = await post(s, `/api/github/targets/${s.targetId}/release-deploy`, { tag: r2.tag });
    const sickDeploy = deployResponseSchema.parse(sick.json()).deploy;
    await finished(s, sickDeploy.id);
    s.t.clock.advance(5_000);
    setContainer(s, 'running', 'unhealthy');
    s.t.app.hzCore.githubExt.gate.tick();
    await deployDone(s, s.targetId);
    expect(s.t.app.hzCore.github.deployer.row(sickDeploy.id)?.status).toBe('failed');
    expect(s.t.app.hzCore.github.deployer.row(sickDeploy.id)?.summary).toMatch(/^Health-Gate/);
    expect(target(s, s.repoId, s.targetId).liveSha).toBe(s.sha);

    // A broken release: the deploy fails, the previous LIVE commit comes back on its own.
    // The fake agent fails the next deploy.run only, the way back works.
    let failNext = true;
    Object.defineProperty(s.behaviour, 'deploy', {
      get: () => {
        const b = failNext ? { kind: 'fail' as const, code: 1 } : { kind: 'ok' as const };
        failNext = false;
        return b;
      },
    });
    const broken = await post(s, `/api/github/targets/${s.targetId}/release-deploy`, {
      tag: r2.tag,
    });
    expect(broken.statusCode).toBe(202);
    await deployDone(s, s.targetId);
    await s.t.app.hzCore.githubExt.idle();
    await deployDone(s, s.targetId);
    const deploys = s.t.app.hzCore.github.deployList({ targetId: s.targetId, limit: 5 });
    expect(deploys.map((d) => [d.trigger, d.status])).toEqual([
      ['rollback', 'ok'],
      ['release', 'failed'],
      ['rollback', 'ok'],
      ['release', 'failed'],
      ['release', 'ok'],
    ]);
    expect(deploys[0]?.sha).toBe(s.sha);
    expect(target(s, s.repoId, s.targetId).liveSha).toBe(s.sha);
  });
});

import { describe, expect, it } from 'vitest';
import { GITHUB_CALLS, isHzBranchRef, matchGithubCall } from './github-ext.js';

describe('GITHUB_CALLS allowlist', () => {
  it('never deletes and never touches secrets, rights, hooks, protection or keys', () => {
    for (const c of GITHUB_CALLS) {
      expect(c.method).not.toBe('DELETE');
      expect(c.path).not.toMatch(
        /secrets|variables|collaborators|members|permissions\/|hooks|protection|keys|teams|environments|invitations|transfer|forks/,
      );
      if (c.method !== 'GET') expect(c.write, c.id).toBe(true);
    }
    expect(new Set(GITHUB_CALLS.map((c) => c.id)).size).toBe(GITHUB_CALLS.length);
  });

  it('matches only listed method + path pairs', () => {
    expect(matchGithubCall('GET', '/repos/admin/blog')?.id).toBe('repo');
    expect(matchGithubCall('PUT', '/repos/admin/blog/pulls/7/merge')?.write).toBe(true);
    expect(matchGithubCall('GET', '/repos/admin/blog/contents/.github/workflows/ci.yml')?.id).toBe(
      'workflow.file',
    );
    for (const [m, p] of [
      ['DELETE', '/repos/admin/blog'],
      ['PATCH', '/repos/admin/blog'],
      ['PUT', '/repos/admin/blog/branches/main/protection'],
      ['GET', '/repos/admin/blog/actions/secrets'],
      ['PUT', '/repos/admin/blog/collaborators/eve'],
      ['DELETE', '/repos/admin/blog/git/refs/heads/main'],
      ['PATCH', '/repos/admin/blog/git/refs/heads/main'],
      ['POST', '/repos/admin/blog/hooks'],
      ['GET', '/repos/admin/blog/contents/src/secret.ts'],
      ['GET', '/repos/admin/blog/contents/.github/workflows/../../x.yml'],
      ['GET', '/repos/admin/blog/contents/.github%2fworkflows/ci.yml'],
      ['GET', '/repos/admin/../blog'],
      ['GET', '/orgs/acme/members'],
      ['POST', '/user/repos'],
      ['GET', '/repos/admin/blog/pulls/0'],
      ['GET', 'https://evil.example/repos/admin/blog'],
    ] as const) {
      expect(matchGithubCall(m, p), `${m} ${p}`).toBeNull();
    }
  });

  it('branch refs only below refs/heads/hz/', () => {
    expect(isHzBranchRef('refs/heads/hz/update-nginx-1.27')).toBe(true);
    for (const r of [
      'refs/heads/main',
      'refs/heads/hz',
      'refs/heads/hz/',
      'refs/heads/hz/../main',
      'refs/tags/hz/x',
      'refs/heads/hzx/a',
      'refs/heads/hz/a.lock',
    ]) {
      expect(isHzBranchRef(r), r).toBe(false);
    }
  });
});

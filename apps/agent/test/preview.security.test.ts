import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rpcParamsByAction } from '@hz/shared';
import { assertPreviewDir, deployRemove, previewDownArgs } from '../src/actions/preview.js';
import type { ActionContext } from '../src/actions/types.js';
import type { RunResult } from '../src/exec.js';

let base: string;
let root: string;

beforeAll(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-preview-')));
  root = path.join(base, 'homelab');
  await mkdir(path.join(root, 'previews', 'pr-7-blog'), { recursive: true });
  await writeFile(path.join(root, 'previews', 'pr-7-blog', 'compose.yml'), 'services: {}\n');
  await mkdir(path.join(root, 'apps', 'blog'), { recursive: true });
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

function ctx(calls: { file: string; args: readonly string[] }[]): ActionContext {
  return {
    homelabRoot: root,
    dockerSocket: '/var/run/docker.sock',
    host: { docker: null },
    run: async (file: string, args: readonly string[]): Promise<RunResult> => {
      calls.push({ file, args });
      return { code: 0, stdout: '', stderr: '' } as RunResult;
    },
  } as unknown as ActionContext;
}

describe('M25 preview deploys on the agent', () => {
  it('schemas: only pr-* projects, ports from the range, tailnet bind address', () => {
    const remove = rpcParamsByAction['deploy.remove'];
    expect(
      remove.safeParse({ dir: '/opt/homelab/previews/pr-7-blog', project: 'pr-7-blog' }).success,
    ).toBe(true);
    for (const project of ['blog', 'pr-0-blog', 'pr-7', 'pr-7-Blog', 'pr-7-../x', 'hz-core']) {
      expect(remove.safeParse({ dir: '/opt/homelab/previews/x', project }).success, project).toBe(
        false,
      );
    }
    const run = rpcParamsByAction['deploy.run'];
    const ok = {
      dir: '/opt/homelab/previews/pr-7-blog',
      repoUrl: 'https://github.com/admin/blog.git',
      sha: 'a'.repeat(40),
      method: 'compose',
      preview: { project: 'pr-7-blog', port: 20001, bindIp: '100.101.102.103' },
    };
    expect(run.safeParse(ok).success).toBe(true);
    expect(run.safeParse({ ...ok, preview: { ...ok.preview, port: 8080 } }).success).toBe(false);
    expect(run.safeParse({ ...ok, preview: { ...ok.preview, bindIp: '0.0.0.0' } }).success).toBe(
      false,
    );
  });

  it('a preview dir is exactly previews/<project>', () => {
    expect(() =>
      assertPreviewDir(path.join(root, 'previews', 'pr-7-blog'), root, 'pr-7-blog'),
    ).not.toThrow();
    for (const dir of [
      path.join(root, 'apps', 'blog'),
      path.join(root, 'previews'),
      path.join(root, 'previews', 'pr-8-blog'),
      path.join(root, 'previews', 'pr-7-blog', 'sub'),
    ]) {
      expect(() => assertPreviewDir(dir, root, 'pr-7-blog'), dir).toThrow();
    }
    expect(() => assertPreviewDir(path.join(root, 'previews', 'blog'), root, 'blog')).toThrow();
  });

  it('deploy.remove: compose down of the pr project only, then the folder goes', async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const dir = path.join(root, 'previews', 'pr-7-blog');
    await expect(
      deployRemove({ dir: path.join(root, 'apps', 'blog'), project: 'pr-7-blog' }, ctx(calls)),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
    expect(await deployRemove({ dir, project: 'pr-7-blog' }, ctx(calls))).toEqual({
      removed: true,
    });
    expect(calls).toEqual([{ file: 'docker', args: previewDownArgs('pr-7-blog') }]);
    await expect(stat(dir)).rejects.toThrow();
    expect(await stat(path.join(root, 'apps', 'blog'))).toBeTruthy();
  });
});

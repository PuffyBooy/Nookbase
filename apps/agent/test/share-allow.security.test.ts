import { mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rpcParamsByAction } from '@hz/shared';
import { Dispatcher } from '../src/actions/index.js';
import { CAPABILITIES_FILE, loadCapabilities, ShareCapability } from '../src/capabilities.js';
import { makeCtx } from './game-helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hz-caps-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('share.allow (switch from the Zentrale)', () => {
  it('takes only a boolean', () => {
    const s = rpcParamsByAction['share.allow'];
    expect(s.safeParse({ allow: true }).success).toBe(true);
    for (const bad of [{}, { allow: 'yes' }, { allow: true, env: 'HZ_AGENT_ALLOW_TASKS=1' }]) {
      expect(s.safeParse(bad).success).toBe(false);
    }
  });

  it('stores the choice 0600 and the share actions follow it live', async () => {
    const share = new ShareCapability({
      dataDir: dir,
      env: false,
      remoteDisabled: false,
      initial: false,
    });
    expect(share.allowed).toBe(false);
    expect(await share.set(true)).toEqual({ share: true, fixed: false, changed: true });
    expect(share.allowed).toBe(true);
    const file = path.join(dir, CAPABILITIES_FILE);
    // One handle for both checks (no stat-then-read race).
    const fh = await open(file, 'r');
    try {
      expect((await fh.stat()).mode & 0o777).toBe(0o600);
      expect(JSON.parse(await fh.readFile('utf8'))).toMatchObject({ share: true });
    } finally {
      await fh.close();
    }
    expect(await loadCapabilities(dir)).toEqual({ share: true });
    expect(await share.set(false)).toEqual({ share: false, fixed: false, changed: true });
    expect(await loadCapabilities(dir)).toEqual({ share: false });
  });

  it('the env flag keeps it on; HZ_AGENT_NO_REMOTE_CAPABILITIES refuses every change', async () => {
    const env = new ShareCapability({
      dataDir: dir,
      env: true,
      remoteDisabled: false,
      initial: false,
    });
    expect(await env.set(false)).toEqual({ share: true, fixed: true, changed: false });
    const locked = new ShareCapability({
      dataDir: dir,
      env: false,
      remoteDisabled: true,
      initial: true,
    });
    expect(locked.allowed).toBe(false);
    expect(await locked.set(true)).toEqual({ share: false, fixed: true, changed: false });
    await expect(stat(path.join(dir, CAPABILITIES_FILE))).rejects.toThrow();
  });

  it('a broken or foreign file counts as off', async () => {
    const file = path.join(dir, CAPABILITIES_FILE);
    await writeFile(file, 'not json');
    expect(await loadCapabilities(dir)).toEqual({ share: false });
    await writeFile(
      file,
      JSON.stringify({ share: true, terminal: true, savedAt: new Date().toISOString() }),
    );
    expect(await loadCapabilities(dir)).toEqual({ share: false });
  });

  it('the dispatcher runs share.allow without HZ_AGENT_ALLOW_SHARE; nothing else opens up', async () => {
    const { ctx, rec } = makeCtx(dir);
    const share = new ShareCapability({
      dataDir: dir,
      env: false,
      remoteDisabled: false,
      initial: false,
    });
    const live = Object.defineProperty(
      {
        ...ctx,
        // Same shape as index.ts: "changed" stays on the agent.
        setShareAllowed: async (allow: boolean) => {
          const r = await share.set(allow);
          return { share: r.share, fixed: r.fixed };
        },
      },
      'allowShare',
      { get: () => share.allowed, enumerable: true },
    );
    const d = new Dispatcher(live, () => undefined);
    const before = await d.handle({ type: 'rpc', id: 'r0', action: 'share.status', params: {} });
    expect(before.ok).toBe(false);
    const res = await d.handle({
      type: 'rpc',
      id: 'r1',
      action: 'share.allow',
      params: { allow: true },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toEqual({ share: true, fixed: false });
    expect(live.allowShare).toBe(true);
    expect(live.allowTerminal).toBe(false);
    expect(rec.runs).toHaveLength(0);
  });

  it('two switches at once end with file and memory on the last one', async () => {
    const share = new ShareCapability({
      dataDir: dir,
      env: false,
      remoteDisabled: false,
      initial: false,
    });
    const [a, b] = await Promise.all([share.set(true), share.set(false)]);
    expect(a).toEqual({ share: true, fixed: false, changed: true });
    expect(b).toEqual({ share: false, fixed: false, changed: true });
    expect(share.allowed).toBe(false);
    expect((await loadCapabilities(dir)).share).toBe(false);
  });

  it('without a setter (old setup) it only reports', async () => {
    const { ctx } = makeCtx(dir);
    const d = new Dispatcher(ctx, () => undefined);
    const res = await d.handle({
      type: 'rpc',
      id: 'r1',
      action: 'share.allow',
      params: { allow: true },
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data).toEqual({ share: false, fixed: true });
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

/** A fresh module per test: its reload guard is module state. */
async function load() {
  vi.resetModules();
  return import('./appUpdate.js');
}

/* An open tab picks up the build that matches an updated core by itself. */

function fakeWorker(controller: object | null, next?: object) {
  const listeners: (() => void)[] = [];
  const update = vi.fn(() => Promise.resolve());
  const reg = { update, installing: next ?? null, waiting: null };
  const sw = {
    controller,
    addEventListener: (_: string, fn: () => void) => listeners.push(fn),
    getRegistration: () => Promise.resolve(reg),
  };
  vi.stubGlobal('navigator', { serviceWorker: sw });
  const reload = vi.fn();
  vi.stubGlobal('window', { location: { reload } });
  return { listeners, update, reload };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('app update', () => {
  it('reloads once when a newer build takes control', async () => {
    const { initAppUpdate } = await load();
    const w = fakeWorker({});
    initAppUpdate();
    w.listeners.forEach((fn) => fn());
    w.listeners.forEach((fn) => fn());
    expect(w.reload).toHaveBeenCalledTimes(1);
  });

  it('a bad response asks the worker for a newer build', async () => {
    const { checkForNewBuild } = await load();
    const w = fakeWorker({});
    checkForNewBuild();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.update).toHaveBeenCalledTimes(1);
  });

  it('reloads once a newer build is active, even without a controller listener', async () => {
    const changes: (() => void)[] = [];
    const next = {
      state: 'installing',
      postMessage: vi.fn(),
      addEventListener: (_: string, fn: () => void) => changes.push(fn),
    };
    const { checkForNewBuild } = await load();
    const w = fakeWorker(null, next);
    checkForNewBuild();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.reload).not.toHaveBeenCalled();
    next.state = 'activated';
    changes.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 0));
    expect(w.reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload when there is no newer build', async () => {
    const { checkForNewBuild } = await load();
    const w = fakeWorker({});
    checkForNewBuild();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.reload).not.toHaveBeenCalled();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkForNewBuild, initAppUpdate } from './appUpdate.js';

/* An open tab picks up the build that matches an updated core by itself. */

function fakeWorker(controller: object | null) {
  const listeners: (() => void)[] = [];
  const update = vi.fn(() => Promise.resolve());
  const sw = {
    controller,
    addEventListener: (_: string, fn: () => void) => listeners.push(fn),
    getRegistration: () => Promise.resolve({ update }),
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
  it('reloads once when a newer build takes control', () => {
    const w = fakeWorker({});
    initAppUpdate();
    w.listeners.forEach((fn) => fn());
    w.listeners.forEach((fn) => fn());
    expect(w.reload).toHaveBeenCalledTimes(1);
  });

  it('a bad response asks the worker for a newer build', async () => {
    const w = fakeWorker({});
    checkForNewBuild();
    await new Promise((r) => setTimeout(r, 0));
    expect(w.update).toHaveBeenCalledTimes(1);
  });
});

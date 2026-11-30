import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAuthState } from './auth.js';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Tests run without a DOM: a tiny sessionStorage and window.location. */
const store = new Map<string, string>();
const reload = vi.fn();
beforeEach(() => {
  store.clear();
  reload.mockReset();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  vi.stubGlobal('window', { location: { reload } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('fetchAuthState', () => {
  it('reloads a stale app once when the core answers in a newer shape', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // An unknown field, as a newer core would send it to an old cached app.
    const stale = { setupRequired: false, authenticated: false, fromTheFuture: true };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockImplementation(async () => json(stale)),
    );

    const first = fetchAuthState();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    void first;

    // Second time in the same tab session: show the error instead of looping.
    await expect(fetchAuthState()).rejects.toMatchObject({ error: 'bad_response' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('clears the reload guard after a good answer', async () => {
    store.set('hz.staleReload', '1');
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(json({ setupRequired: false, authenticated: false })),
    );
    await expect(fetchAuthState()).resolves.toMatchObject({ authenticated: false });
    expect(store.has('hz.staleReload')).toBe(false);
  });
});

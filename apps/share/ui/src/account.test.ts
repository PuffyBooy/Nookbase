import { describe, expect, it } from 'vitest';
import {
  clearSession,
  isAccountSession,
  isLoginPath,
  loadSession,
  passwordError,
  saveSession,
  SESSION_KEY,
  usernameError,
  type Store,
} from './account-logic.js';
import { setShareLang } from './i18n.js';
import { screenFor } from './logic.js';

function memStore(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

const T = 'A'.repeat(43);

describe('M44 account logic', () => {
  it('the login path is exactly /s/login', () => {
    expect(isLoginPath('/s/login')).toBe(true);
    expect(isLoginPath('/s/login/')).toBe(true);
    expect(isLoginPath('/s/loginx')).toBe(false);
    expect(isLoginPath('/s/e/login')).toBe(false);
  });

  it('keeps only a well-formed, unexpired session', () => {
    const store = memStore();
    const now = Date.parse('2026-12-01T00:00:00Z');
    saveSession({ token: T, expiresAt: '2026-12-31T00:00:00.000Z' }, store);
    expect(loadSession(store, now)?.token).toBe(T);
    // Past its end: dropped.
    expect(loadSession(store, Date.parse('2027-01-01T00:00:00Z'))).toBeNull();
    expect(store.data.has(SESSION_KEY)).toBe(false);
    store.setItem(SESSION_KEY, '{"token":"short","expiresAt":"2026-12-31T00:00:00Z"}');
    expect(loadSession(store, now)).toBeNull();
    store.setItem(SESSION_KEY, 'not json');
    expect(loadSession(store, now)).toBeNull();
    saveSession({ token: T, expiresAt: '2026-12-31T00:00:00.000Z' }, store);
    clearSession(store);
    expect(loadSession(store, now)).toBeNull();
    expect(loadSession(null, now)).toBeNull();
  });

  it('checks the session answer strictly', () => {
    expect(isAccountSession({ token: T, expiresAt: '2026-12-31T00:00:00.000Z' })).toBe(true);
    expect(isAccountSession({ token: T })).toBe(false);
    expect(isAccountSession({ token: 'x', expiresAt: '2026-12-31T00:00:00.000Z' })).toBe(false);
  });

  it('form checks match the core rules (de + en)', () => {
    for (const lang of ['de', 'en'] as const) {
      setShareLang(lang);
      expect(usernameError('Max.B')).toBeNull();
      expect(usernameError('ab')).not.toBeNull();
      expect(usernameError('-max')).not.toBeNull();
      expect(passwordError('short', 'short')).not.toBeNull();
      expect(passwordError('long enough 1', 'long enough 2')).not.toBeNull();
      expect(passwordError('long enough 1', 'long enough 1')).toBeNull();
    }
  });

  it('account errors map to screens', () => {
    expect(screenFor({ status: 401, error: 'login_required' })).toEqual({ kind: 'setup' });
    expect(screenFor({ status: 403, error: 'disabled' })).toEqual({ kind: 'disabled' });
    expect(screenFor({ status: 401, error: 'login_failed' })).toBeNull();
  });
});

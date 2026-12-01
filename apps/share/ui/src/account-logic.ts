import { accountDict } from './texts.js';
import { tr } from './i18n.js';

const t = tr(accountDict);

/**
 * M44 accounts on the share page (no DOM): the stored session, the login path and the
 * checks of the account forms. The core checks everything again.
 */

/** Where the session token of an account is kept (this device only). */
export const SESSION_KEY = 'nookbase.session';
export const LOGIN_PATH = '/s/login';

export interface StoredSession {
  token: string;
  expiresAt: string;
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

export function isLoginPath(pathname: string): boolean {
  return /^\/s\/login\/?$/.test(pathname);
}

export function isAccountSession(x: unknown): x is StoredSession {
  return (
    isObj(x) &&
    typeof x.token === 'string' &&
    TOKEN.test(x.token) &&
    typeof x.expiresAt === 'string' &&
    !Number.isNaN(Date.parse(x.expiresAt))
  );
}

export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function storage(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** The stored session, or null (missing, malformed or past its end). */
export function loadSession(
  store: Store | null = storage(),
  now = Date.now(),
): StoredSession | null {
  if (!store) return null;
  try {
    const raw = store.getItem(SESSION_KEY);
    if (raw === null) return null;
    const s: unknown = JSON.parse(raw);
    if (isAccountSession(s) && Date.parse(s.expiresAt) > now) return s;
    store.removeItem(SESSION_KEY);
  } catch {
    // Broken value or blocked storage: no session.
  }
  return null;
}

export function saveSession(s: StoredSession, store: Store | null = storage()): void {
  try {
    store?.setItem(SESSION_KEY, JSON.stringify({ token: s.token, expiresAt: s.expiresAt }));
  } catch {
    // Without storage the session lasts as long as the page.
  }
}

export function clearSession(store: Store | null = storage()): void {
  try {
    store?.removeItem(SESSION_KEY);
  } catch {
    // Nothing stored.
  }
}

/** Same rule as the core (api/accounts.ts accountUsernameSchema). */
export function usernameError(v: string): string | null {
  return /^[a-z0-9][a-z0-9._-]{2,31}$/.test(v.trim().toLowerCase()) ? null : t('usernameRule');
}

export function passwordError(pw: string, repeat: string): string | null {
  if (pw.length < 10) return t('passwordShort');
  if (pw.length > 128) return t('passwordLong');
  if (pw !== repeat) return t('passwordMismatch');
  return null;
}

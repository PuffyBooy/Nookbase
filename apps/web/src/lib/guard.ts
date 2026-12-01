import type { AuthState } from '@hz/shared';

export type GuardArea = 'setup' | 'login' | 'protected' | 'wizard';

export type GuardDecision =
  { kind: 'wait' } | { kind: 'render' } | { kind: 'redirect'; to: string };

/** M42: the first-start wizard (setup wizard: name, logo, colours, language, modules). */
export const WIZARD_PATH = '/welcome';

/** Which screen to show for an auth state. Pure, so it can be tested without a router. */
export function decideGuard(state: AuthState | undefined, area: GuardArea): GuardDecision {
  if (!state) return { kind: 'wait' };
  if (state.setupRequired) {
    return area === 'setup' ? { kind: 'render' } : { kind: 'redirect', to: '/setup' };
  }
  if (area === 'setup' || area === 'login') {
    if (state.authenticated) return { kind: 'redirect', to: '/' };
    return area === 'login' ? { kind: 'render' } : { kind: 'redirect', to: '/login' };
  }
  if (!state.authenticated) return { kind: 'redirect', to: '/login' };
  // The wizard can always be opened again (Einstellungen → Darstellung).
  if (area === 'wizard') return { kind: 'render' };
  // After the first admin is created, and on every sign-in until it is done or skipped.
  if (state.appearance?.wizard === 'pending') return { kind: 'redirect', to: WIZARD_PATH };
  return { kind: 'render' };
}

/** Only same-app paths are allowed as a post-login target (no open redirect). */
export function safeReturnPath(from: unknown): string {
  if (typeof from !== 'string') return '/';
  if (!from.startsWith('/') || from.startsWith('//') || from.startsWith('/\\')) return '/';
  if (from.startsWith('/login') || from.startsWith('/setup')) return '/';
  return from;
}

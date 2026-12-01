import type { DoorGuestState } from '@hz/shared';
import { formatTime, type Failure } from './logic.js';
import { tr } from './i18n.js';
import { doorDict } from './texts.js';

const t = tr(doorDict);

/**
 * M39 Teil 2 guest door page (/s/d/<token>): pure logic. The page shows nothing about
 * the home: no name, no address, no picture, no history. Only "Tür öffnen" and times.
 */

export type { DoorGuestState };

const DOOR_PATH = /^\/s\/d\/([A-Za-z0-9_-]{43})\/?$/;

/** `/s/d/<43 chars base64url>`; anything else sends nothing. */
export function doorTokenFromPath(pathname: string): string | null {
  return DOOR_PATH.exec(pathname)?.[1] ?? null;
}

const isObj = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);
const isIso = (x: unknown): x is string => typeof x === 'string' && !Number.isNaN(Date.parse(x));

export function isDoorGuestState(x: unknown): x is DoorGuestState {
  if (!isObj(x) || (x.state !== 'ready' && x.state !== 'window')) return false;
  if (!isIso(x.expiresAt)) return false;
  if (x.windowUntil !== null && !isIso(x.windowUntil)) return false;
  return x.openedAt === null || isIso(x.openedAt);
}

/** The line under the button. */
export function doorStateText(s: DoorGuestState): string {
  if (s.state === 'window' && s.windowUntil !== null) {
    const opened = s.openedAt ? t('openedAt', { time: formatTime(new Date(s.openedAt)) }) : '';
    return t('window', { opened, time: formatTime(new Date(s.windowUntil)) });
  }
  return t('once', { time: formatTime(new Date(s.expiresAt)) });
}

export interface DoorMessage {
  /** The link is dead or unknown: no button any more. */
  final: boolean;
  title: string;
  text: string;
}

export function doorFailure(f: Failure): DoorMessage {
  switch (f.error) {
    case 'not_found':
      return { final: true, title: t('invalidTitle'), text: t('invalidText') };
    case 'revoked':
    case 'expired':
      return { final: true, title: t('goneTitle'), text: t('goneText') };
    case 'rate_limited':
      return {
        final: false,
        title: t('waitTitle'),
        text: t('waitText', { n: Math.max(1, f.retryAfter ?? 10) }),
      };
    case 'network':
      return { final: false, title: t('netTitle'), text: t('netText') };
    default:
      return { final: false, title: t('downTitle'), text: t('downText') };
  }
}

import type { DoorGuestState } from '@hz/shared';
import { formatTime, type Failure } from './logic.js';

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
    const opened = s.openedAt ? `Geöffnet um ${formatTime(new Date(s.openedAt))}. ` : '';
    return `${opened}Du kannst bis ${formatTime(new Date(s.windowUntil))} noch einmal drücken, dann gilt der Link nicht mehr.`;
  }
  return `Gilt einmal, bis ${formatTime(new Date(s.expiresAt))}. Nach dem ersten Drücken noch 5 Minuten.`;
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
      return { final: true, title: 'Link ungültig.', text: 'Prüf, ob der Link vollständig ist.' };
    case 'revoked':
    case 'expired':
      return { final: true, title: 'Dieser Link gilt nicht mehr.', text: 'Frag nach einem neuen.' };
    case 'rate_limited':
      return {
        final: false,
        title: 'Bitte kurz warten.',
        text: `Noch einmal in ${Math.max(1, f.retryAfter ?? 10)} s.`,
      };
    case 'network':
      return { final: false, title: 'Keine Verbindung.', text: 'Bitte noch einmal versuchen.' };
    default:
      return {
        final: false,
        title: 'Die Tür ist gerade nicht erreichbar.',
        text: 'Bitte gleich noch einmal versuchen.',
      };
  }
}

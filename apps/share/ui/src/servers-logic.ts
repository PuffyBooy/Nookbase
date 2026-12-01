import type { FriendServer, FriendServerEnroll, FriendServerList } from '@hz/shared';
import { tr } from './i18n.js';
import type { Failure } from './logic.js';
import { serversDict } from './texts.js';

const t = tr(serversDict);

/**
 * M45: own servers of an account on the share page (no DOM): answer checks, the name
 * rule and the error lines. The core and the gateway check everything again.
 */

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
const ID = /^[A-Za-z0-9_-]{8,64}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;
const num = (x: unknown): x is number | null => x === null || typeof x === 'number';

function isFriendServer(x: unknown): x is FriendServer {
  return (
    isObj(x) &&
    typeof x.id === 'string' &&
    ID.test(x.id) &&
    typeof x.name === 'string' &&
    (x.state === 'waiting' || x.state === 'connected') &&
    typeof x.online === 'boolean' &&
    num(x.cpu) &&
    num(x.ramPct) &&
    num(x.diskPct) &&
    typeof x.games === 'number'
  );
}

export function isFriendServerList(x: unknown): x is FriendServerList {
  return (
    isObj(x) &&
    Array.isArray(x.servers) &&
    x.servers.every(isFriendServer) &&
    typeof x.max === 'number' &&
    typeof x.ready === 'boolean'
  );
}

export function isFriendServerEnroll(x: unknown): x is FriendServerEnroll {
  return (
    isObj(x) &&
    typeof x.id === 'string' &&
    ID.test(x.id) &&
    typeof x.name === 'string' &&
    typeof x.command === 'string' &&
    x.command.length > 0 &&
    typeof x.expiresAt === 'string' &&
    !Number.isNaN(Date.parse(x.expiresAt))
  );
}

/** The friend's part of the name, normalised like the core; null when not allowed. */
export function serverName(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  return NAME.test(v) ? v : null;
}

/** Error line for the add form; null when the generic handling applies. */
export function serverFailure(f: Failure): string | null {
  switch (f.error) {
    case 'limit_reached':
      return t('limit');
    case 'not_ready':
      return t('notReady');
    case 'name_taken':
      return t('taken');
    case 'busy':
      return t('busy');
    case 'unavailable':
      return t('unavailable');
    case 'invalid_input':
      return t('nameRule');
    default:
      return null;
  }
}

const pct = (v: number | null): string => (v === null ? '–' : `${Math.round(v)} %`);

/** "CPU 12 % · RAM 40 % · Platte 63 %" for a connected server. */
export function valuesLine(s: Pick<FriendServer, 'cpu' | 'ramPct' | 'diskPct'>): string {
  return t('values', { cpu: pct(s.cpu), ram: pct(s.ramPct), disk: pct(s.diskPct) });
}

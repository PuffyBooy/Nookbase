import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { NOTIFY_MAX_SKEW_S } from '@hz/shared';
import type { Clock } from '../clock.js';
import type { SecretBox } from '../crypto.js';
import type { Db } from '../db/index.js';
import { readSetting, writeSetting } from '../db/settings.js';

/**
 * M25 "Push aus dem CI": a workflow step on a runner in the tailnet posts
 * { repo } to /api/github/notify, signed with HMAC-SHA256 over
 * "<timestamp>.<repo>". The core only takes it as a hint to poll that repo
 * now; nothing from the request is trusted. Off by default.
 */

const SETTINGS_KEY = 'github.notify';
const AAD = 'github.notify.secret';
/** At most one poll per repo in this window, however often the CI knocks. */
export const NOTIFY_MIN_INTERVAL_MS = 10_000;
const REPLAY_MAX = 1000;

const storedSchema = z
  .object({ enabled: z.boolean().default(false), secret: z.string().nullable().default(null) })
  .catch({ enabled: false, secret: null });

export function notifySignature(secret: string, timestamp: string, repo: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${repo}`).digest('hex')}`;
}

/** Tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48) or loopback. */
export function isTailnetOrLoopback(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (v4 === '::1' || v4.startsWith('127.')) return true;
  const m = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(v4);
  if (m) {
    const second = Number(m[1]);
    return second >= 64 && second <= 127;
  }
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

export type NotifyVerdict = 'ok' | 'off' | 'unauthorized';

export class GithubNotify {
  private readonly seen = new Map<string, number>();
  private readonly lastPoll = new Map<string, number>();

  constructor(private readonly deps: { db: Db; box: SecretBox; now: Clock }) {}

  private stored(): z.infer<typeof storedSchema> {
    return storedSchema.parse(readSetting(this.deps.db, SETTINGS_KEY) ?? {});
  }

  settings(): { enabled: boolean; secretSet: boolean } {
    const s = this.stored();
    return { enabled: s.enabled, secretSet: s.secret !== null };
  }

  setEnabled(enabled: boolean): void {
    const s = this.stored();
    writeSetting(this.deps.db, SETTINGS_KEY, { ...s, enabled }, this.deps.now());
  }

  /** A new secret (the old one stops working). Returned once, stored encrypted. */
  rotateSecret(): string {
    const secret = randomBytes(32).toString('hex');
    const s = this.stored();
    writeSetting(
      this.deps.db,
      SETTINGS_KEY,
      { ...s, secret: this.deps.box.encrypt(secret, AAD) },
      this.deps.now(),
    );
    this.seen.clear();
    return secret;
  }

  clear(): void {
    writeSetting(this.deps.db, SETTINGS_KEY, { enabled: false, secret: null }, this.deps.now());
  }

  private secret(): string | null {
    const s = this.stored();
    if (!s.secret) return null;
    try {
      return this.deps.box.decrypt(s.secret, AAD);
    } catch {
      return null;
    }
  }

  /** Checks timestamp, signature and replay. Constant-time compare. */
  verify(timestamp: unknown, signature: unknown, repo: string): NotifyVerdict {
    const s = this.stored();
    if (!s.enabled) return 'off';
    const secret = this.secret();
    if (!secret) return 'off';
    if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)) return 'unauthorized';
    if (typeof signature !== 'string' || signature.length > 100) return 'unauthorized';
    const nowS = Math.floor(this.deps.now() / 1000);
    if (Math.abs(nowS - Number(timestamp)) > NOTIFY_MAX_SKEW_S) return 'unauthorized';
    const want = Buffer.from(notifySignature(secret, timestamp, repo));
    const got = Buffer.from(signature);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return 'unauthorized';
    // Replay: the same signed message counts once.
    for (const [k, t] of this.seen) if (t < nowS - NOTIFY_MAX_SKEW_S) this.seen.delete(k);
    if (this.seen.has(signature)) return 'unauthorized';
    if (this.seen.size >= REPLAY_MAX) {
      const first = this.seen.keys().next().value;
      if (first !== undefined) this.seen.delete(first);
    }
    this.seen.set(signature, nowS);
    return 'ok';
  }

  /** True when a poll for this repo may start now (rate limit per repo). */
  mayPoll(repoId: string): boolean {
    const now = this.deps.now();
    const last = this.lastPoll.get(repoId);
    if (last !== undefined && now - last < NOTIFY_MIN_INTERVAL_MS) return false;
    this.lastPoll.set(repoId, now);
    return true;
  }
}

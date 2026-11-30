import { and, gte, inArray } from 'drizzle-orm';
import type { GameSummary } from '@hz/shared';
import type { Db } from '../db/index.js';
import { auditLog } from '../db/schema.js';
import type { BackupFailure } from './problems.js';

/** Failed game backups are looked at this far back. */
export const BACKUP_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

/**
 * Games whose latest backup event of the last 7 days is a failure. Reads only
 * `action`, `ts` and `target` of the audit log (never `details_json`), like M35.
 */
export function backupFailures(db: Db, now: number, games: GameSummary[]): BackupFailure[] {
  const rows = db
    .select({ action: auditLog.action, ts: auditLog.ts, target: auditLog.target })
    .from(auditLog)
    .where(
      and(
        inArray(auditLog.action, ['game.backup_failed', 'game.backup_done']),
        gte(auditLog.ts, now - BACKUP_LOOKBACK_MS),
      ),
    )
    .all();
  const latest = new Map<string, { failed: boolean; ts: number }>();
  for (const r of rows) {
    if (!r.target) continue;
    const prev = latest.get(r.target);
    if (!prev || r.ts >= prev.ts) {
      latest.set(r.target, { failed: r.action === 'game.backup_failed', ts: r.ts });
    }
  }
  const out: BackupFailure[] = [];
  for (const g of games) {
    const l = latest.get(g.id);
    if (l?.failed) out.push({ gameId: g.id, gameName: g.name, serverId: g.serverId, at: l.ts });
  }
  return out;
}

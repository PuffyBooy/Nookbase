import type { BriefingResponse } from '@hz/shared';
import { writeAudit } from '../src/db/audit.js';
import { authHeaders, completeSetup, makeApp, T0, type TestApp } from './helpers.js';

/** Value only ever written into audit details; must never show up in a briefing. */
export const AUDIT_SECRET = 'audit-detail-' + 'q'.repeat(10);
export const SERVER_ID = 'srv-briefing-01';
export const HOUR = 60 * 60_000;
export const DAY = 24 * HOUR;

export interface BriefingEnv {
  t: TestApp;
  cookie: string;
  secret: string;
}

export async function briefingApp(
  modules: Record<string, boolean> = {},
  opts: { captureLogs?: boolean } = {},
): Promise<BriefingEnv> {
  const t = await makeApp({
    modules: { selfheal: true, tasks: true, speedtest: true, ...modules },
    ...opts,
  });
  const { cookie, secret } = await completeSetup(t);
  return { t, cookie, secret };
}

export async function getBriefing(e: BriefingEnv): Promise<BriefingResponse> {
  const res = await e.t.app.inject({
    method: 'GET',
    url: '/api/briefing',
    headers: authHeaders(e.cookie),
  });
  if (res.statusCode !== 200) throw new Error(`briefing ${res.statusCode}: ${res.body}`);
  return res.json<BriefingResponse>();
}

/** Fills every source the briefing reads with one event at `at` (default T0 - 1 h). */
export function seedEvents(t: TestApp, at = T0 - HOUR): void {
  const db = t.db.sqlite;
  const first = !db.prepare('SELECT 1 FROM servers WHERE id = ?').get(SERVER_ID);
  const run = (sql: string, ...args: unknown[]): void => {
    db.prepare(sql).run(...args);
  };
  /** Rows that exist once per hub (server, container, game, task, repo, check). */
  const once = (sql: string, ...args: unknown[]): void => {
    if (first) run(sql, ...args);
  };
  once(
    `INSERT INTO servers (id, name, created_at) VALUES (?, 'heimserver', ?)`,
    SERVER_ID,
    T0 - 30 * DAY,
  );
  once(
    `INSERT INTO server_state (server_id, updates_json, reboot_required) VALUES (?, ?, 1)`,
    SERVER_ID,
    JSON.stringify({ total: 4, security: 1 }),
  );
  once(
    `INSERT INTO containers (id, server_id, name, docker_id, image, state, health, info_json, updated_at)
     VALUES ('ctr-000001', ?, 'nginx', 'd1', 'nginx:1', 'running', 'none', '{}', ?)`,
    SERVER_ID,
    at,
  );
  // Alerts: one crit opened, one warn resolved in the window.
  run(
    `INSERT INTO alerts (id, key, level, title, body, server_id, source, state, opened_at)
     VALUES (?, ?, 'crit', 'nginx auf heimserver gestoppt', 'b', ?, 'container', 'open', ?)`,
    `alert-${at}-a`,
    `k-${at}-a`,
    SERVER_ID,
    at,
  );
  run(
    `INSERT INTO alerts (id, key, level, title, body, server_id, source, state, opened_at, resolved_at)
     VALUES (?, ?, 'warn', 'RAM hoch', 'b', ?, 'metrics', 'resolved', ?, ?)`,
    `alert-${at}-b`,
    `k-${at}-b`,
    SERVER_ID,
    at - 10 * DAY,
    at,
  );
  // Restarts (audit with secret details).
  writeAudit(t.db.db, at, {
    actor: 'admin',
    action: 'container.restart',
    target: 'ctr-000001',
    details: { serverId: SERVER_ID, note: AUDIT_SECRET },
  });
  // A second manual restart that failed: audited before the agent acted, then _failed.
  writeAudit(t.db.db, at, {
    actor: 'admin',
    action: 'container.restart',
    target: 'ctr-000001',
    details: { serverId: SERVER_ID },
  });
  writeAudit(t.db.db, at, {
    actor: 'admin',
    action: 'container.restart_failed',
    target: 'ctr-000001',
    details: { serverId: SERVER_ID, error: AUDIT_SECRET },
  });
  // Automatic restart of a `wichtig` container: counted from wichtig_restarts (ok),
  // the audit entry (details with ok) is never read.
  run(
    `INSERT INTO wichtig_restarts (container_id, server_id, ts, ok) VALUES ('ctr-000001', ?, ?, 1)`,
    SERVER_ID,
    at,
  );
  writeAudit(t.db.db, at, {
    actor: 'system',
    action: 'container.auto_restarted',
    target: 'ctr-000001',
    details: { reason: AUDIT_SECRET, ok: true },
  });
  run(
    `INSERT INTO selfheal_events (at, server_id, container, reason, action, attempt)
     VALUES (?, ?, 'db', 'unhealthy', 'restart', 1)`,
    at,
    SERVER_ID,
  );
  run(
    `INSERT INTO update_runs (id, server_id, server_name, target, trigger, status, started_at, finished_at, message)
     VALUES (?, ?, 'heimserver', 'os', 'schedule', 'updated', ?, ?, ?)`,
    `run-${at}`,
    SERVER_ID,
    at - 60_000,
    at,
    AUDIT_SECRET,
  );
  // Games: backup ok + failed (audit), player session, whitelist request.
  once(
    `INSERT INTO game_servers (id, server_id, template_id, name, phase, created_at, updated_at)
     VALUES ('game-000001', ?, 'minecraft-java', 'welt', 'ready', ?, ?)`,
    SERVER_ID,
    T0 - 30 * DAY,
    T0 - 30 * DAY,
  );
  run(
    `INSERT INTO game_backups (id, game_id, path, size, created_at) VALUES (?, 'game-000001', '/opt/homelab/backups/x.tar.gz', 1, ?)`,
    `bk-${at}`,
    at,
  );
  writeAudit(t.db.db, at, {
    actor: 'system',
    action: 'game.backup_failed',
    target: 'game-000001',
    details: { error: AUDIT_SECRET },
  });
  run(
    `INSERT INTO game_player_sessions (game_id, player, started_at, last_seen, ended_at)
     VALUES ('game-000001', 'steve', ?, ?, ?)`,
    at - HOUR,
    at,
    at,
  );
  once(
    `INSERT INTO whitelist_requests (id, game_id, share_id, person, player, state, created_at)
     VALUES ('wl-000001', 'game-000001', 'share-0001', 'Max', 'alex', 'pending', ?)`,
    at,
  );
  // Tasks.
  once(
    `INSERT INTO scheduled_tasks (id, server_id, name, kind, action_json, schedule_json, created_at, updated_at)
     VALUES ('task-000001', ?, 'nachtbackup', 'command', '{}', '{}', ?, ?)`,
    SERVER_ID,
    T0 - 30 * DAY,
    T0 - 30 * DAY,
  );
  run(
    `INSERT INTO task_runs (id, task_id, trigger, state, started_at, finished_at, output)
     VALUES (?, 'task-000001', 'schedule', 'failed', ?, ?, ?)`,
    `tr-${at}`,
    at - 60_000,
    at,
    AUDIT_SECRET,
  );
  // Deploys.
  once(
    `INSERT INTO github_repos (id, full_name, default_branch, created_at) VALUES ('repo-000001', 'me/my-app', 'main', ?)`,
    T0 - 30 * DAY,
  );
  once(
    `INSERT INTO deploy_targets (id, repo_id, server_id, path, branch, method, created_at, updated_at)
     VALUES ('tgt-000001', 'repo-000001', ?, '/opt/homelab/my-app', 'main', 'compose', ?, ?)`,
    SERVER_ID,
    T0 - 30 * DAY,
    T0 - 30 * DAY,
  );
  run(
    `INSERT INTO deploys (id, target_id, sha, status, triggered_by, started_at, log_text)
     VALUES (?, 'tgt-000001', 'abc1234', 'failed', 'manual', ?, ?)`,
    `dep-${at}`,
    at,
    AUDIT_SECRET,
  );
  // Website check with failures, currently down.
  once(
    `INSERT INTO checks (id, name, kind, def_json, run_from, interval_s, status, created_at, updated_at)
     VALUES ('chk-000001', 'example.at', 'http', '{}', 'core', 60, 'crit', ?, ?)`,
    T0 - 30 * DAY,
    T0 - 30 * DAY,
  );
  run(
    `INSERT INTO check_results (check_id, ts, ok, code, ms, error) VALUES ('chk-000001', ?, 0, 503, 12, ?)`,
    at,
    AUDIT_SECRET,
  );
  // Speedtest: 30-day history around 100 Mbit/s, one slow result in the window.
  for (let d = 2; d <= 7; d++) {
    once(
      `INSERT INTO speedtest_results (at, server_id, trigger, ok, download_mbps, upload_mbps, bytes)
       VALUES (?, ?, 'schedule', 1, 100, 20, 0)`,
      T0 - d * DAY,
      SERVER_ID,
    );
  }
  run(
    `INSERT INTO speedtest_results (at, server_id, trigger, ok, download_mbps, upload_mbps, bytes)
     VALUES (?, ?, 'schedule', 1, 21.5, 5, 0)`,
    at,
    SERVER_ID,
  );
}

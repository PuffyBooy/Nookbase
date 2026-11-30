import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import { repoOptionsSchema, type RepoOptions } from '@hz/shared';
import type { AlertEvent, AlertService } from '../alerts/service.js';
import type { Clock } from '../clock.js';
import { writeAudit } from '../db/audit.js';
import type { Db } from '../db/index.js';
import { containers, servers, type GithubRepoRow } from '../db/schema.js';
import { readSetting, writeSetting } from '../db/settings.js';
import { repoPath } from './client.js';
import { scrubAddresses, shortSha } from './deploys.js';
import type { DeployOutcome } from './gate.js';
import type { GithubService } from './service.js';

/**
 * M25 per-repo automation that writes to GitHub (only with write access):
 * deploy status (commit status `homelab/<server>` + deployment with
 * environment = server name) and "Meldung als Issue" (failed deploy, CRIT of a
 * deployed container; at most one open issue per cause, closed with a comment
 * when it recovers). Texts sent to GitHub are fixed German sentences with the
 * short sha and the deploy summary; never logs, never the token, and no server
 * names when pseudonymising is on.
 */

const OPTIONS_KEY = 'github.repoOptions';
const ISSUES_KEY = 'github.openIssues';

const optionsMapSchema = z.record(z.string(), z.unknown()).catch({});
const openIssuesSchema = z
  .record(z.string(), z.strictObject({ repoId: z.string(), number: z.number().int().positive() }))
  .catch({});
const createdSchema = z.object({ id: z.number().int().positive() });
const issueCreatedSchema = z.object({ number: z.number().int().positive() });

export function readRepoOptions(db: Db, repoId: string): RepoOptions {
  const all = optionsMapSchema.parse(readSetting(db, OPTIONS_KEY) ?? {});
  const parsed = repoOptionsSchema.safeParse(all[repoId] ?? {});
  return parsed.success ? parsed.data : repoOptionsSchema.parse({});
}

export function writeRepoOptions(db: Db, repoId: string, o: RepoOptions, now: number): void {
  const all = optionsMapSchema.parse(readSetting(db, OPTIONS_KEY) ?? {});
  // Built from pairs: the repo id comes from the request, so no computed property write.
  const next = Object.fromEntries([
    ...Object.entries(all).filter(([id]) => id !== repoId),
    [repoId, o] as const,
  ]);
  writeSetting(db, OPTIONS_KEY, next, now);
}

/** Removes the options of a repo that is no longer tracked. */
export function dropRepoOptions(db: Db, repoId: string, now: number): void {
  const all = optionsMapSchema.parse(readSetting(db, OPTIONS_KEY) ?? {});
  if (!(repoId in all)) return;
  const rest = Object.fromEntries(Object.entries(all).filter(([k]) => k !== repoId));
  writeSetting(db, OPTIONS_KEY, rest, now);
}

/** Server names out of a text sent to GitHub (pseudonymised: "Ziel 1"). */
function serverLabel(db: Db, serverId: string, pseudo: boolean, index: number): string {
  if (pseudo) return `Ziel ${index}`;
  return (
    db.select({ name: servers.name }).from(servers).where(eq(servers.id, serverId)).get()?.name ??
    'Server'
  );
}

/** Context name of the commit status: homelab/<server> (or homelab/ziel-<n>). */
export function statusContext(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `homelab/${slug || 'server'}`;
}

/** Removes anything that looks like a secret from a short summary (deploy summaries are core texts already). */
function safeSummary(s: string | null): string {
  return scrubAddresses(s ?? '')
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '[geschwärzt]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 140);
}

export interface AutomationDeps {
  db: Db;
  now: Clock;
  github: GithubService;
  alerts: AlertService;
  log: FastifyBaseLogger;
  track: (p: Promise<unknown>) => void;
}

export class GithubAutomation {
  constructor(private readonly deps: AutomationDeps) {
    deps.alerts.onEvent((e) => this.alertEvent(e));
  }

  private get client() {
    return this.deps.github.client;
  }

  private writable(repo: GithubRepoRow): boolean {
    return (
      this.deps.github.hasToken() &&
      this.deps.github.isEnabled() &&
      this.deps.github.writeEnabled(repo.id)
    );
  }

  private targetIndex(repoId: string, targetId: string): number {
    return this.deps.github.repoTargets(repoId).findIndex((t) => t.id === targetId) + 1;
  }

  /** Every final deploy result (after the health gate). */
  outcome(o: DeployOutcome): void {
    const repo = this.deps.github.repoRow(o.repoId);
    const target = this.deps.github.targetRow(o.targetId);
    if (!repo || !target || !this.writable(repo)) return;
    const opts = readRepoOptions(this.deps.db, repo.id);
    if (opts.deployStatus)
      this.deps.track(this.reportStatus(repo, o, target.serverId, opts.pseudonymize));
    if (opts.issues) this.deps.track(this.deployIssue(repo, o, target.serverId, opts));
  }

  private async reportStatus(
    repo: GithubRepoRow,
    o: DeployOutcome,
    serverId: string,
    pseudo: boolean,
  ): Promise<void> {
    // "Servernamen verbergen" applies here too: status context and environment say "Ziel N".
    const label = serverLabel(
      this.deps.db,
      serverId,
      pseudo,
      this.targetIndex(repo.id, o.targetId),
    );
    const ok = o.status === 'ok';
    const base = repoPath(repo.fullName);
    const description = ok
      ? `Läuft auf ${label}`
      : `Deploy fehlgeschlagen: ${safeSummary(o.summary)}`.slice(0, 140);
    await this.client.send('POST', `${base}/statuses/${o.sha}`, () => null, {
      body: { state: ok ? 'success' : 'failure', context: statusContext(label), description },
      ok: [201],
    });
    const dep = await this.client.send(
      'POST',
      `${base}/deployments`,
      (j) => createdSchema.parse(j),
      {
        body: {
          ref: o.sha,
          environment: label,
          auto_merge: false,
          required_contexts: [],
          description: `homelab-zentrale ${o.trigger}`,
        },
        ok: [201],
      },
    );
    await this.client.send('POST', `${base}/deployments/${dep.id}/statuses`, () => null, {
      body: { state: ok ? 'success' : 'failure', description: description.slice(0, 140) },
      ok: [201],
    });
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'github.deploy_status',
      target: o.deployId,
      details: { repo: repo.fullName, sha: o.sha, state: ok ? 'success' : 'failure' },
    });
  }

  // ---- issues -----------------------------------------------------------------------

  private openIssues(): Record<string, { repoId: string; number: number }> {
    return openIssuesSchema.parse(readSetting(this.deps.db, ISSUES_KEY) ?? {});
  }

  private setIssue(cause: string, v: { repoId: string; number: number } | null): void {
    const rest = Object.entries(this.openIssues()).filter(([k]) => k !== cause);
    const all = Object.fromEntries(v ? [...rest, [cause, v]] : rest);
    writeSetting(this.deps.db, ISSUES_KEY, all, this.deps.now());
  }

  /** Issue for a cause, once; a second failure of the same cause adds nothing. */
  private async open(
    repo: GithubRepoRow,
    cause: string,
    title: string,
    body: string,
  ): Promise<void> {
    if (this.openIssues()[cause]) return;
    const created = await this.client.send(
      'POST',
      `${repoPath(repo.fullName)}/issues`,
      (j) => issueCreatedSchema.parse(j),
      { body: { title: title.slice(0, 200), body: body.slice(0, 2000) }, ok: [201] },
    );
    this.setIssue(cause, { repoId: repo.id, number: created.number });
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'github.issue_opened',
      target: repo.id,
      details: { repo: repo.fullName, number: created.number, cause },
    });
  }

  private async close(cause: string, comment: string): Promise<void> {
    const open = this.openIssues()[cause];
    if (!open) return;
    const repo = this.deps.github.repoRow(open.repoId);
    if (!repo || !this.writable(repo)) {
      this.setIssue(cause, null);
      return;
    }
    const base = repoPath(repo.fullName);
    await this.client.send('POST', `${base}/issues/${open.number}/comments`, () => null, {
      body: { body: comment.slice(0, 2000) },
      ok: [201],
    });
    await this.client.send('PATCH', `${base}/issues/${open.number}`, () => null, {
      body: { state: 'closed', state_reason: 'completed' },
    });
    this.setIssue(cause, null);
    writeAudit(this.deps.db, this.deps.now(), {
      actor: 'system',
      action: 'github.issue_closed',
      target: repo.id,
      details: { repo: repo.fullName, number: open.number, cause },
    });
  }

  private async deployIssue(
    repo: GithubRepoRow,
    o: DeployOutcome,
    serverId: string,
    opts: RepoOptions,
  ): Promise<void> {
    const cause = `deploy:${o.targetId}`;
    const label = serverLabel(
      this.deps.db,
      serverId,
      opts.pseudonymize,
      this.targetIndex(repo.id, o.targetId),
    );
    if (o.status === 'ok') {
      await this.close(cause, `Behoben: ${shortSha(o.sha)} läuft wieder auf ${label}.`);
      return;
    }
    await this.open(
      repo,
      cause,
      `Deploy auf ${label} fehlgeschlagen`,
      [
        `Die Homelab-Zentrale konnte ${shortSha(o.sha)} nicht auf ${label} deployen.`,
        '',
        `Grund: ${safeSummary(o.summary) || 'unbekannt'}`,
        '',
        'Logs bleiben in der Zentrale. Dieses Issue schließt sich, sobald ein Deploy wieder klappt.',
      ].join('\n'),
    );
  }

  /** CRIT of a container that belongs to a deploy target (by compose working dir). */
  private alertEvent(e: AlertEvent): void {
    if (e.kind !== 'opened' && e.kind !== 'changed' && e.kind !== 'recovered') return;
    const alert = e.kind === 'recovered' ? e.resolved : e.alert;
    if (alert.source !== 'container' || alert.serverId === null) return;
    const m = /^container:([^:]+):(.+)$/.exec(alert.key);
    if (!m) return;
    const serverId = m[1] ?? '';
    const name = m[2] ?? '';
    const row = this.deps.db
      .select({
        composeDir: containers.composeDir,
        serverId: containers.serverId,
        name: containers.name,
      })
      .from(containers)
      .all()
      .find((c) => c.serverId === serverId && c.name === name);
    if (!row?.composeDir) return;
    const dir = row.composeDir.replace(/\/+$/, '');
    for (const repo of this.deps.github.repoList()) {
      const target = this.deps.github
        .repoTargets(repo.id)
        .find((t) => t.serverId === serverId && t.path.replace(/\/+$/, '') === dir);
      if (!target || !this.writable(repo)) continue;
      const opts = readRepoOptions(this.deps.db, repo.id);
      if (!opts.issues) continue;
      const cause = `container:${target.id}:${name}`;
      const label = serverLabel(
        this.deps.db,
        serverId,
        opts.pseudonymize,
        this.targetIndex(repo.id, target.id),
      );
      if (e.kind === 'recovered') {
        this.deps.track(this.close(cause, `Behoben: der Container läuft wieder auf ${label}.`));
      } else if (e.alert.level === 'crit') {
        this.deps.track(
          this.open(
            repo,
            cause,
            `Container ${name.slice(0, 60)} auf ${label} gestört`,
            [
              `Ein Container des deployten Stands ${target.liveSha ? shortSha(target.liveSha) : ''} meldet CRIT.`,
              '',
              'Details und Logs bleiben in der Zentrale. Dieses Issue schließt sich, wenn der Container wieder läuft.',
            ].join('\n'),
          ),
        );
      }
    }
  }
}

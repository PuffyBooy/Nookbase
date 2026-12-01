import type { RepoSummary, WorkflowSummary } from '@hz/shared';
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Button, StatusDot, Terminal, Tile, Toggle } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { useRepos } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import { CI_TEXT, shortSha } from '../../lib/github.js';
import {
  dispatchDefaults,
  dispatchValues,
  dispatchWorkflow,
  failedJobs,
  fetchJobLog,
  fetchJobs,
  fetchRuns,
  fetchWorkflows,
  jobLogKey,
  jobsKey,
  rerunFailed,
  runsKey,
  workflowsKey,
} from '../../lib/githubExt.js';
import { useNow } from '../../lib/useNow.js';
import { GithubNav } from './GithubNav.js';
import { RepoPicker, useRepoParam } from './RepoPicker.js';
import { useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

/** /github/actions (M25): runs per repo, jobs, log of the failed job, re-run, workflow_dispatch. */
export function ActionsPage(): ReactElement {
  const tt = useT(githubDict);
  const repos = useRepos();
  const { repo, setRepo } = useRepoParam(repos.data);
  return (
    <div className="hz-grid app-grid">
      <GithubNav />
      {repos.isError ? (
        <div className="hz-span-4">
          <FormError title={errorText(repos.error)} />
        </div>
      ) : null}
      {repos.data && repos.data.length === 0 ? (
        <p className="app-empty hz-span-4">{tt('noReposTrackedYet')}</p>
      ) : null}
      {repo && repos.data ? (
        <>
          <div className="hz-span-4">
            <RepoPicker repos={repos.data} value={repo.id} onChange={setRepo} />
          </div>
          <RunsTile key={repo.id} repo={repo} />
          <WorkflowsTile key={`wf-${repo.id}`} repo={repo} />
        </>
      ) : null}
    </div>
  );
}

function RunsTile({ repo }: { repo: RepoSummary }): ReactElement {
  const tt = useT(githubDict);
  const now = useNow(30_000);
  const runs = useQuery({
    queryKey: runsKey(repo.id),
    queryFn: ({ signal }) => fetchRuns(repo.id, signal),
    // Adaptive: every 10 s while a run is busy, else every 60 s.
    refetchInterval: (q) => (q.state.data?.some((r) => r.ci === 'busy') ? 10_000 : 60_000),
  });
  const [runId, setRunId] = useState<number | null>(null);
  const selected = runs.data?.find((r) => r.id === runId) ?? null;
  return (
    <>
      <Tile
        title={tt('workflowRuns')}
        icon="play"
        count={String(runs.data?.length ?? 0)}
        span={4}
        flush
      >
        {runs.isError ? (
          <div className="app-pad">
            <FormError title={errorText(runs.error)} />
          </div>
        ) : runs.isPending ? (
          <p className="app-empty app-pad">{tt('loadingRuns')}</p>
        ) : runs.data.length === 0 ? (
          <p className="app-empty app-pad">{tt('noRuns')}</p>
        ) : (
          runs.data.map((r) => (
            <div className="hz-row" key={r.id} data-testid="run-row">
              <StatusDot status={r.ci} label={CI_TEXT[r.ci]} />
              <div className="hz-row-main">
                <span className="hz-row-name">
                  {r.name || tt('workflow')} #{r.runNumber}
                </span>
                <span className="hz-row-sub">
                  {r.branch} · <span className="hz-hash">{shortSha(r.sha)}</span> · {r.event} ·{' '}
                  {formatAgo(new Date(r.createdAt), now)}
                </span>
              </div>
              <div className="hz-row-actions">
                <Button
                  size="sm"
                  variant={runId === r.id ? 'secondary' : 'ghost'}
                  aria-pressed={runId === r.id}
                  onClick={() => setRunId(runId === r.id ? null : r.id)}
                >
                  {tt('jobs')}
                </Button>
              </div>
            </div>
          ))
        )}
      </Tile>
      {selected ? (
        <JobsTile
          repo={repo}
          runId={selected.id}
          failed={selected.ci === 'crit'}
          title={`${selected.name || tt('workflow')} #${selected.runNumber}`}
        />
      ) : null}
    </>
  );
}

function JobsTile({
  repo,
  runId,
  failed,
  title,
}: {
  repo: RepoSummary;
  runId: number;
  failed: boolean;
  title: string;
}): ReactElement {
  const tt = useT(githubDict);
  const qc = useQueryClient();
  const jobs = useQuery({
    queryKey: jobsKey(repo.id, runId),
    queryFn: ({ signal }) => fetchJobs(repo.id, runId, signal),
    refetchInterval: (q) => (q.state.data?.some((j) => j.ci === 'busy') ? 10_000 : false),
  });
  const bad = failedJobs(jobs.data ?? []);
  const [jobId, setJobId] = useState<number | null>(null);
  const shownJob = jobId ?? bad[0]?.id ?? null;
  const log = useQuery({
    queryKey: shownJob === null ? ['github', 'job-log', 'none'] : jobLogKey(repo.id, shownJob),
    queryFn: shownJob === null ? skipToken : ({ signal }) => fetchJobLog(repo.id, shownJob, signal),
    staleTime: 60_000,
  });
  const rerun = useMutation({
    mutationFn: () => rerunFailed(repo.id, runId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runsKey(repo.id) });
      void qc.invalidateQueries({ queryKey: jobsKey(repo.id, runId) });
    },
  });
  return (
    <Tile
      title={tt('jobs2', { title })}
      icon="terminal"
      span={4}
      actions={
        failed && repo.writeEnabled ? (
          <Button
            size="sm"
            icon="refresh"
            disabled={rerun.isPending}
            onClick={() => rerun.mutate()}
          >
            {tt('rerunFailedJobs')}
          </Button>
        ) : null
      }
    >
      {jobs.isError ? <FormError title={errorText(jobs.error)} /> : null}
      {rerun.error ? <FormError title={errorText(rerun.error)} /> : null}
      {rerun.isSuccess ? <p className="app-text">{tt('restartedGithubNeedsA')}</p> : null}
      {(jobs.data ?? []).map((j) => (
        <div className="hz-row" key={j.id}>
          <StatusDot status={j.ci} label={CI_TEXT[j.ci]} />
          <div className="hz-row-main">
            <span className="hz-row-name">{j.name}</span>
            <span className="hz-row-sub">
              {j.steps
                .filter((s) => s.ci === 'crit')
                .map((s) => s.name)
                .join(', ') || `${j.steps.length} Schritte`}
            </span>
          </div>
          <div className="hz-row-actions">
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={shownJob === j.id}
              onClick={() => setJobId(j.id)}
            >
              {tt('log')}
            </Button>
          </div>
        </div>
      ))}
      {shownJob !== null ? (
        log.isError ? (
          <FormError title={errorText(log.error)} />
        ) : log.data ? (
          <Terminal
            title={tt('logLastLines', {
              length: log.data.lines.length,
              v: log.data.truncated ? tt('shortened') : '',
            })}
            lines={log.data.lines.map((text) => ({ text }))}
            height={360}
          />
        ) : (
          <p className="app-empty">{tt('loadingLog')}</p>
        )
      ) : null}
    </Tile>
  );
}

function WorkflowsTile({ repo }: { repo: RepoSummary }): ReactElement | null {
  const tt = useT(githubDict);
  const wfs = useQuery({
    queryKey: workflowsKey(repo.id),
    queryFn: ({ signal }) => fetchWorkflows(repo.id, signal),
    staleTime: 5 * 60_000,
  });
  const [open, setOpen] = useState<WorkflowSummary | null>(null);
  const list = (wfs.data ?? []).filter((w) => w.dispatch);
  if (!wfs.isError && list.length === 0) return null;
  return (
    <Tile title={tt('startWorkflow')} icon="play" span={4} flush>
      {wfs.isError ? (
        <div className="app-pad">
          <FormError title={errorText(wfs.error)} />
        </div>
      ) : null}
      {list.map((w) => (
        <div className="hz-row" key={w.id}>
          <div className="hz-row-main">
            <span className="hz-row-name">{w.name}</span>
            <span className="hz-row-sub hz-mono">{w.path}</span>
          </div>
          <div className="hz-row-actions">
            {repo.writeEnabled ? (
              <Button size="sm" icon="play" onClick={() => setOpen(w)}>
                {tt('start')}
              </Button>
            ) : (
              <span className="hz-row-meta">{tt('writeAccessOff')}</span>
            )}
          </div>
        </div>
      ))}
      {open ? <DispatchDialog repo={repo} workflow={open} onClose={() => setOpen(null)} /> : null}
    </Tile>
  );
}

function DispatchDialog({
  repo,
  workflow,
  onClose,
}: {
  repo: RepoSummary;
  workflow: WorkflowSummary;
  onClose: () => void;
}): ReactElement {
  const tt = useT(githubDict);
  const qc = useQueryClient();
  const [ref, setRef] = useState(repo.defaultBranch);
  const [form, setForm] = useState(() => dispatchDefaults(workflow.inputs));
  const [err, setErr] = useState<string | null>(null);
  const start = useMutation({
    mutationFn: (inputs: Record<string, string | boolean | number>) =>
      dispatchWorkflow(repo.id, workflow.id, { ref, inputs }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: runsKey(repo.id) });
      onClose();
    },
  });
  function submit(e: FormEvent): void {
    e.preventDefault();
    const v = dispatchValues(workflow.inputs, form);
    if ('error' in v) {
      setErr(v.error);
      return;
    }
    setErr(null);
    start.mutate(v.inputs);
  }
  const branches = [...new Set([repo.defaultBranch, ...repo.targets.map((t) => t.branch)])];
  return (
    <Dialog open onClose={onClose} title={`${workflow.name} starten`}>
      <form className="hz-dialog-body hz-form" onSubmit={submit} noValidate>
        <SelectField
          label={tt('branch')}
          value={ref}
          options={branches.map((b) => ({ value: b, label: b }))}
          onChange={(e) => setRef(e.target.value)}
        />
        {workflow.inputs.map((i) =>
          i.type === 'boolean' ? (
            <Toggle
              key={i.name}
              label={i.name}
              {...(i.description ? { hint: i.description } : {})}
              checked={form[i.name] === true}
              onChange={(next) => setForm({ ...form, [i.name]: next })}
            />
          ) : i.type === 'choice' ? (
            <SelectField
              key={i.name}
              label={i.name}
              hint={i.description || undefined}
              value={String(form[i.name] ?? '')}
              options={i.options.map((o) => ({ value: o, label: o }))}
              onChange={(e) => setForm({ ...form, [i.name]: e.target.value })}
            />
          ) : (
            <Field
              key={i.name}
              label={`${i.name}${i.required ? '' : tt('optional')}`}
              hint={i.description || undefined}
              inputMode={i.type === 'number' ? 'decimal' : undefined}
              value={String(form[i.name] ?? '')}
              maxLength={500}
              onChange={(e) => setForm({ ...form, [i.name]: e.target.value })}
            />
          ),
        )}
        {err ? <FormError title={err} /> : null}
        {start.error && !isApiError(start.error, 'step_up_required') ? (
          <FormError title={errorText(start.error)} />
        ) : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{tt('cancel')}</Button>
          <Button type="submit" variant="primary" disabled={start.isPending}>
            {tt('start')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

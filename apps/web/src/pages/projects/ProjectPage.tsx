import type { Project } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  Alert,
  Button,
  CommitRow,
  ServiceRow,
  Terminal,
  Tile,
  Toggle,
  type TerminalLine,
} from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { TextareaField } from '../../components/TextareaField.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import {
  REVISION_STATUS,
  REVISION_TEXT,
  TRIGGER_TEXT,
  deployProject,
  domainStatus,
  domainText,
  fetchProject,
  fetchProjectLog,
  fetchRuntimeLog,
  kindText,
  parseVars,
  projectAction,
  projectErrorText,
  projectKey,
  projectLogKey,
  projectStatus,
  projectStatusText,
  projectsKey,
  removeProject,
  resourcesText,
  rollbackProject,
  shortSha,
  updateProjectConfig,
  updateProjectEnv,
  varsText,
  type ProjectAction,
} from '../../lib/projects.js';
import { useT } from '../../i18n/dict.js';
import { projectsDict } from './i18n.js';

const text = (err: unknown): string => projectErrorText(err, errorText);

/** /projects/:id: status, revisions with rollback, logs, variables and secrets. */
export function ProjectPage(): ReactElement {
  const tt = useT(projectsDict);
  const { id = '' } = useParams();
  const qc = useQueryClient();
  const project = useQuery({
    queryKey: projectKey(id),
    queryFn: ({ signal }) => fetchProject(id, signal),
    refetchInterval: (q) => (q.state.data?.status === 'deploying' ? 2_000 : 15_000),
  });
  const set = (p: Project) => {
    qc.setQueryData(projectKey(p.id), p);
    void qc.invalidateQueries({ queryKey: projectsKey });
    void qc.invalidateQueries({ queryKey: projectLogKey(p.id) });
  };
  if (project.error && !project.data) return <FormError title={errorText(project.error)} />;
  const p = project.data;
  if (!p) return <p className="app-empty app-pad">{tt('loading')}</p>;
  return (
    <div className="hz-grid app-grid">
      <StatusTile project={p} onChange={set} />
      <RevisionsTile project={p} onChange={set} />
      <LogTile project={p} />
      <EnvTile project={p} onChange={set} />
    </div>
  );
}

function StatusTile({
  project: p,
  onChange,
}: {
  project: Project;
  onChange: (p: Project) => void;
}): ReactElement {
  const tt = useT(projectsDict);
  const navigate = useNavigate();
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const act = useMutation({
    mutationFn: (a: ProjectAction | 'deploy') =>
      a === 'deploy' ? deployProject(p.id) : projectAction(p.id, a),
    onSuccess: onChange,
  });
  const remove = useMutation({
    mutationFn: () => removeProject(p.id, p.name),
    onSuccess: () => void navigate('/projects'),
  });
  const busy = act.isPending || p.status === 'deploying' || p.status === 'removing';
  const err = shownError(act.error, text);
  return (
    <Tile
      title={p.name}
      icon="git"
      status={projectStatus(p)}
      span={4}
      actions={
        <>
          <Button
            size="sm"
            variant="primary"
            icon="refresh"
            disabled={busy}
            onClick={() => act.mutate('deploy')}
          >
            {tt('deployNow')}
          </Button>
          {p.liveSha ? (
            <>
              <Button
                size="sm"
                icon="refresh"
                disabled={busy}
                onClick={() => act.mutate('restart')}
              >
                {tt('restart')}
              </Button>
              {p.status === 'stopped' ? (
                <Button size="sm" icon="play" disabled={busy} onClick={() => act.mutate('start')}>
                  {tt('start')}
                </Button>
              ) : (
                <Button size="sm" icon="stop" disabled={busy} onClick={() => act.mutate('stop')}>
                  {tt('stop')}
                </Button>
              )}
            </>
          ) : null}
          <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
            {tt('settings')}
          </Button>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => setRemoving(true)}>
            {tt('remove')}
          </Button>
        </>
      }
    >
      <div className="app-stack">
        {err ? <FormError title={err} /> : null}
        {p.lastError ? (
          <Alert tone={p.liveSha ? 'warn' : 'crit'} title={tt('lastDeployFailed')}>
            <p className="app-alert-line">{p.lastError}</p>
            {p.liveSha ? (
              <p className="app-alert-line">
                {tt('theOldRevisionKeeps', { shortSha: shortSha(p.liveSha) })}
              </p>
            ) : null}
          </Alert>
        ) : null}
        <dl className="app-kv">
          <dt>{tt('status')}</dt>
          <dd>{projectStatusText(p)}</dd>
          <dt>{tt('repo')}</dt>
          <dd>
            {p.repoUrl} · {p.branch}
          </dd>
          <dt>{tt('server')}</dt>
          <dd>{p.serverName}</dd>
          <dt>{tt('kind')}</dt>
          <dd>{kindText(p.config)}</dd>
          <dt>{tt('live')}</dt>
          <dd>{p.liveSha ? shortSha(p.liveSha) : tt('noRevisionYet')}</dd>
          <dt>{tt('tailnet')}</dt>
          <dd>
            {p.tailnetUrl ? (
              <a href={p.tailnetUrl} target="_blank" rel="noopener noreferrer">
                {p.tailnetUrl}
              </a>
            ) : (
              '—'
            )}
          </dd>
          <dt>{tt('domain')}</dt>
          <dd>
            {p.domain ? (
              <>
                <a href={p.domain.url} target="_blank" rel="noopener noreferrer">
                  {p.domain.url}
                </a>
                {` · ${p.domain.public ? tt('public') : tt('tailnetOnly')}`}
              </>
            ) : (
              tt('noneTailnetPortOnly')
            )}
          </dd>
          <dt>{tt('resources')}</dt>
          <dd>{resourcesText(p.containers)}</dd>
          <dt>{tt('autoDeploy')}</dt>
          <dd>{p.config.autoDeploy ? tt('newCommitsAutomatically') : tt('byButtonOnly')}</dd>
        </dl>
        {p.domain ? (
          <ServiceRow
            name={p.domain.name}
            host={domainText(p.domain)}
            status={domainStatus(p.domain)}
            meta={p.domain.lastError ?? undefined}
          />
        ) : null}
        <p className="app-foot-text">
          <Link to="/projects">{tt('allProjects')}</Link>
        </p>
      </div>
      {editing ? (
        <ConfigDialog project={p} onChange={onChange} onClose={() => setEditing(false)} />
      ) : null}
      {removing ? (
        <NameConfirmDialog
          title={`${p.name} entfernen`}
          name={p.name}
          label={tt('projectName')}
          action={tt('remove')}
          busy={remove.isPending}
          error={remove.error}
          errorTextOf={text}
          onConfirm={() => remove.mutate()}
          onClose={() => setRemoving(false)}
        >
          {tt('containersImagesSourceCode', { name: p.name })}
        </NameConfirmDialog>
      ) : null}
    </Tile>
  );
}

function ConfigDialog({
  project: p,
  onChange,
  onClose,
}: {
  project: Project;
  onChange: (p: Project) => void;
  onClose: () => void;
}): ReactElement {
  const tt = useT(projectsDict);
  const [port, setPort] = useState(p.config.containerPort ? String(p.config.containerPort) : '');
  const [healthPath, setHealthPath] = useState(p.config.healthPath);
  const [domain, setDomain] = useState(p.config.domain?.name ?? '');
  const [pub, setPub] = useState(p.config.domain?.public ?? false);
  const [autoDeploy, setAutoDeploy] = useState(p.config.autoDeploy);
  const save = useMutation({
    mutationFn: () =>
      updateProjectConfig(p.id, {
        ...p.config,
        containerPort: p.config.worker ? null : Number(port),
        healthPath,
        autoDeploy,
        domain: domain.trim() === '' ? null : { name: domain.trim().toLowerCase(), public: pub },
      }),
    onSuccess: (next) => {
      onChange(next);
      onClose();
    },
  });
  const err = shownError(save.error, text);
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  return (
    <Dialog open onClose={onClose} title={`${p.name}: Einstellungen`} dismissable={false}>
      <form className="hz-dialog-body hz-form" onSubmit={onSubmit}>
        <div className="app-fields">
          <Field
            label={tt('portInTheContainer')}
            mono
            inputMode="numeric"
            value={port}
            disabled={p.config.worker}
            onChange={(e) => setPort(e.target.value)}
          />
          <Field
            label={tt('checkPath')}
            mono
            value={healthPath}
            disabled={p.config.worker}
            onChange={(e) => setHealthPath(e.target.value)}
          />
          <Field
            label={tt('domain')}
            mono
            value={domain}
            disabled={p.config.worker}
            placeholder="app.example.com"
            onChange={(e) => setDomain(e.target.value)}
          />
        </div>
        <Toggle
          label={tt('deployNewCommitsAutomatically')}
          checked={autoDeploy}
          onChange={setAutoDeploy}
        />
        <Toggle
          label={tt('publicOnTheInternet')}
          hint={tt('asksForTheCode')}
          checked={pub}
          disabled={p.config.worker || domain.trim() === ''}
          onChange={setPub}
        />
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button type="button" onClick={onClose}>
            {tt('cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>
            {save.isPending ? tt('saving') : tt('save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RevisionsTile({
  project: p,
  onChange,
}: {
  project: Project;
  onChange: (p: Project) => void;
}): ReactElement {
  const tt = useT(projectsDict);
  const rollback = useMutation({
    mutationFn: (sha: string) => rollbackProject(p.id, sha),
    onSuccess: onChange,
  });
  const busy = rollback.isPending || p.status === 'deploying';
  const err = shownError(rollback.error, text);
  return (
    <Tile title={tt('revisions')} icon="git" count={String(p.revisions.length)} span={2} flush>
      {err ? <FormError title={err} /> : null}
      {p.revisions.length === 0 ? (
        <p className="app-empty app-pad">{tt('noRevisionYet2')}</p>
      ) : (
        p.revisions.map((r) => (
          <CommitRow
            key={`${r.sha}-${r.startedAt}`}
            message={r.summary ?? REVISION_TEXT[r.status]}
            repo={TRIGGER_TEXT[r.trigger]}
            branch={p.branch}
            hash={shortSha(r.sha)}
            time={formatWhen(new Date(r.startedAt))}
            status={REVISION_STATUS[r.status]}
            statusLabel={REVISION_TEXT[r.status]}
            live={r.status === 'live'}
            action={
              r.status === 'previous' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => rollback.mutate(r.sha)}
                >
                  {tt('backTo', { shortSha: shortSha(r.sha) })}
                </Button>
              ) : undefined
            }
          />
        ))
      )}
    </Tile>
  );
}

function LogTile({ project: p }: { project: Project }): ReactElement {
  const tt = useT(projectsDict);
  const [runtime, setRuntime] = useState<string | null>(null);
  const log = useQuery({
    queryKey: projectLogKey(p.id),
    queryFn: ({ signal }) => fetchProjectLog(p.id, signal),
    refetchInterval: (q) => (q.state.data?.running || p.status === 'deploying' ? 2_000 : false),
  });
  const rt = useMutation({ mutationFn: () => fetchRuntimeLog(p.id), onSuccess: setRuntime });
  const lines: TerminalLine[] =
    runtime !== null
      ? runtime
          .split('\n')
          .slice(-300)
          .map((t) => ({ text: t }))
      : (log.data?.chunks ?? []).flatMap((c) =>
          c.text
            .replace(/\n$/, '')
            .split('\n')
            .map((t) => ({
              text: t,
              kind:
                c.channel === 'progress'
                  ? ('cmd' as const)
                  : c.channel === 'stderr'
                    ? ('warn' as const)
                    : undefined,
            })),
        );
  const err = shownError(rt.error, text);
  return (
    <Tile
      title={runtime !== null ? tt('runtimeLogs') : tt('buildAndDeploy')}
      icon="terminal"
      span={2}
      actions={
        runtime !== null ? (
          <Button size="sm" variant="ghost" onClick={() => setRuntime(null)}>
            {tt('buildLog')}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={rt.isPending || !p.liveSha}
            onClick={() => rt.mutate()}
          >
            {tt('runtimeLogs')}
          </Button>
        )
      }
      footer={<span className="app-foot-text">{tt('secretsAreRedacted')}</span>}
    >
      {err ? <FormError title={err} /> : null}
      <Terminal
        title={p.name}
        host={p.serverName}
        lines={lines.length > 0 ? lines : [{ text: tt('noLogYet'), kind: 'dim' }]}
        height={320}
      />
    </Tile>
  );
}

function EnvTile({
  project: p,
  onChange,
}: {
  project: Project;
  onChange: (p: Project) => void;
}): ReactElement {
  const tt = useT(projectsDict);
  const [vars, setVars] = useState(varsText(p.vars));
  const [secretKey, setSecretKey] = useState('');
  const [secretValue, setSecretValue] = useState('');
  const [restart, setRestart] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: Parameters<typeof updateProjectEnv>[1]) => updateProjectEnv(p.id, body),
    onSuccess: (next) => {
      setSecretKey('');
      setSecretValue('');
      onChange(next);
    },
  });
  const submit = (secrets: Record<string, string | null>) => {
    const parsed = parseVars(vars);
    if (!parsed) {
      setProblem(tt('oneLinePerVariable'));
      return;
    }
    setProblem(null);
    save.mutate({ vars: parsed, secrets, restart: restart && p.liveSha !== null });
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const key = secretKey.trim();
    submit(key !== '' && secretValue !== '' ? { [key]: secretValue } : {});
  };
  const err = shownError(save.error, text);
  return (
    <Tile title={tt('variablesAndSecrets')} icon="lock" span={4}>
      <form className="hz-form app-stack" onSubmit={onSubmit}>
        <TextareaField
          label={tt('variablesVisible')}
          value={vars}
          rows={5}
          spellCheck={false}
          onChange={(e) => setVars(e.target.value)}
          hint={tt('nameValueOnePer')}
        />
        <div className="app-fields">
          <Field
            label={tt('secretName')}
            mono
            value={secretKey}
            placeholder="API_TOKEN"
            onChange={(e) => setSecretKey(e.target.value)}
          />
          <Field
            label={tt('secretValue')}
            type="password"
            autoComplete="off"
            value={secretValue}
            onChange={(e) => setSecretValue(e.target.value)}
            hint={tt('writeOnlyStoredEncrypted')}
          />
        </div>
        {p.secretKeys.length > 0 ? (
          <div className="app-stack">
            {p.secretKeys.map((k) => (
              <ServiceRow
                key={k}
                name={k}
                host="gesetzt"
                status="ok"
                actions={
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={save.isPending}
                    onClick={() =>
                      // Only the secret: the saved variables, not unsaved edits in the box.
                      save.mutate({ vars: p.vars, secrets: { [k]: null }, restart: false })
                    }
                  >
                    {tt('delete')}
                  </Button>
                }
              />
            ))}
          </div>
        ) : null}
        <Toggle
          label={tt('restartAfterwards')}
          hint={tt('startsTheLiveRevision')}
          checked={restart}
          onChange={setRestart}
        />
        {problem ? <FormError title={problem} /> : null}
        {err ? <FormError title={err} /> : null}
        <div>
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? tt('saving') : tt('saveCodeNeeded')}
          </Button>
        </div>
      </form>
    </Tile>
  );
}

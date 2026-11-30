import type { RepoOptions, RepoSummary, UpdateLevel } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { useRepos, useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatWhen } from '../../lib/format.js';
import { shortSha } from '../../lib/github.js';
import {
  fetchNotifySettings,
  fetchPreviews,
  fetchRepoOptions,
  fetchUpdates,
  notifyKey,
  notifySnippet,
  PREVIEW_STATUS,
  previewsKey,
  removePreview,
  repoOptionsKey,
  rotateNotifySecret,
  saveRepoOptions,
  scanUpdates,
  setNotifyEnabled,
  UPDATE_LEVEL_TEXT,
  updatesKey,
} from '../../lib/githubExt.js';
import { useLiveTopic } from '../../lib/live.js';
import { useNow } from '../../lib/useNow.js';
import { GithubNav } from './GithubNav.js';
import { RepoPicker, useRepoParam } from './RepoPicker.js';
import { useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

/**
 * /github/automation (M25): per repo what the core writes back to GitHub
 * (deploy status, issues, update PRs), the preview server, the running
 * previews, and "Push aus dem CI".
 */
export function GithubAutomationPage(): ReactElement {
  const t = useT(githubDict);
  useLiveTopic('github');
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
        <p className="app-empty hz-span-4">{t('noReposTrackedYet')}</p>
      ) : null}
      {repo && repos.data ? (
        <>
          <div className="hz-span-4">
            <RepoPicker repos={repos.data} value={repo.id} onChange={setRepo} />
          </div>
          <OptionsTile key={`o-${repo.id}`} repo={repo} />
          <UpdatesTile key={`u-${repo.id}`} repo={repo} />
        </>
      ) : null}
      <PreviewsTile repos={repos.data ?? []} />
      <NotifyTile repo={repo} />
    </div>
  );
}

function OptionsTile({ repo }: { repo: RepoSummary }): ReactElement {
  const t = useT(githubDict);
  const qc = useQueryClient();
  const servers = useServers();
  const opts = useQuery({
    queryKey: repoOptionsKey(repo.id),
    queryFn: ({ signal }) => fetchRepoOptions(repo.id, signal),
  });
  const save = useMutation({
    mutationFn: (o: RepoOptions) => saveRepoOptions(repo.id, o),
    onSuccess: (o) => qc.setQueryData(repoOptionsKey(repo.id), o),
  });
  const o = opts.data;
  const set = (patch: Partial<RepoOptions>): void => {
    if (o) save.mutate({ ...o, ...patch });
  };
  const err = save.error && !isApiError(save.error, 'step_up_required') ? save.error : null;
  const ro = !repo.writeEnabled;
  return (
    <Tile title={t('feedbackToGithub')} icon="git" span={2}>
      {ro ? <Alert tone="info" title={t('writeAccessIsOff')} /> : null}
      {opts.isError ? <FormError title={errorText(opts.error)} /> : null}
      {err ? <FormError title={errorText(err)} /> : null}
      {o ? (
        <>
          <Toggle
            label={t('deployStatus')}
            hint={t('commitStatusHomelabServer')}
            checked={o.deployStatus}
            disabled={save.isPending}
            onChange={(v) => set({ deployStatus: v })}
          />
          <Toggle
            label={t('alertAsIssue')}
            hint={t('failedDeployOrCrit')}
            checked={o.issues}
            disabled={save.isPending}
            onChange={(v) => set({ issues: v })}
          />
          <Toggle
            label={t('hideServerNames')}
            hint={t('issuesSayTarget1')}
            checked={o.pseudonymize}
            disabled={save.isPending}
            onChange={(v) => set({ pseudonymize: v })}
          />
          <SelectField
            label={t('updatePrsForImages')}
            value={o.updates}
            disabled={save.isPending}
            options={(Object.keys(UPDATE_LEVEL_TEXT) as UpdateLevel[]).map((k) => ({
              value: k,
              label: UPDATE_LEVEL_TEXT[k],
            }))}
            onChange={(e) => set({ updates: e.target.value as UpdateLevel })}
          />
          <SelectField
            label={t('previewServer')}
            hint={t('previewsRunOnlyIn')}
            value={o.previewServerId ?? ''}
            disabled={save.isPending}
            options={[
              { value: '', label: t('noPreviews') },
              ...(servers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
            ]}
            onChange={(e) => set({ previewServerId: e.target.value || null })}
          />
          <Toggle
            label={t('previewLinkAsPr')}
            checked={o.previewComment}
            disabled={save.isPending || o.previewServerId === null}
            onChange={(v) => set({ previewComment: v })}
          />
        </>
      ) : opts.isPending ? (
        <p className="app-empty">{t('loadingSettings')}</p>
      ) : null}
    </Tile>
  );
}

function UpdatesTile({ repo }: { repo: RepoSummary }): ReactElement {
  const t = useT(githubDict);
  const qc = useQueryClient();
  const now = useNow(60_000);
  const scan = useQuery({
    queryKey: updatesKey(repo.id),
    queryFn: ({ signal }) => fetchUpdates(repo.id, signal),
  });
  const run = useMutation({
    mutationFn: () => scanUpdates(repo.id),
    onSuccess: (s) => qc.setQueryData(updatesKey(repo.id), s),
  });
  const s = scan.data;
  return (
    <Tile
      title={t('imageUpdates')}
      icon="refresh"
      span={2}
      flush
      count={s ? String(s.updates.length) : undefined}
      actions={
        <Button size="sm" icon="refresh" disabled={run.isPending} onClick={() => run.mutate()}>
          {t('checkNow')}
        </Button>
      }
    >
      {scan.isError ? (
        <div className="app-pad">
          <FormError title={errorText(scan.error)} />
        </div>
      ) : null}
      {run.isError ? (
        <div className="app-pad">
          <FormError title={errorText(run.error)} />
        </div>
      ) : null}
      {s ? (
        <>
          <p className="app-text app-pad">
            {s.scannedAt
              ? t('checked', {
                  ago: formatAgo(new Date(s.scannedAt), now),
                  v: s.file ? ` (${s.file})` : '',
                })
              : t('notCheckedYet')}
            {s.note ? ` ${s.note}.` : ''}
          </p>
          {s.updates.map((u) => (
            <div className="hz-row" key={`${u.image}-${u.to}`} data-testid="update-row">
              <div className="hz-row-main">
                <span className="hz-row-name">{u.image}</span>
                <span className="hz-row-sub">
                  {u.from} → {u.to} · {u.kind}
                </span>
              </div>
              <span className="hz-row-meta">
                {u.pull ? `PR #${u.pull}` : u.branch ? t('noPrLimit5') : t('shownOnly')}
              </span>
            </div>
          ))}
        </>
      ) : null}
    </Tile>
  );
}

function PreviewsTile({ repos }: { repos: readonly RepoSummary[] }): ReactElement {
  const t = useT(githubDict);
  const qc = useQueryClient();
  const list = useQuery({ queryKey: previewsKey, queryFn: ({ signal }) => fetchPreviews(signal) });
  const remove = useMutation({
    mutationFn: removePreview,
    onSettled: () => void qc.invalidateQueries({ queryKey: previewsKey }),
  });
  const name = (id: string): string => repos.find((r) => r.id === id)?.fullName ?? t('repo');
  return (
    <Tile title={t('previews')} icon="globe" span={4} flush count={String(list.data?.length ?? 0)}>
      {list.isError ? (
        <div className="app-pad">
          <FormError title={errorText(list.error)} />
        </div>
      ) : null}
      {remove.isError ? (
        <div className="app-pad">
          <FormError title={errorText(remove.error)} />
        </div>
      ) : null}
      {list.data && list.data.length === 0 ? (
        <p className="app-empty app-pad">{t('noPreviewsStartThem')}</p>
      ) : null}
      {list.data?.map((p) => (
        <div className="hz-row" key={p.id} data-testid="preview-row">
          <StatusDot
            status={PREVIEW_STATUS[p.status].status}
            label={PREVIEW_STATUS[p.status].label}
          />
          <div className="hz-row-main">
            <span className="hz-row-name">
              {name(p.repoId)} #{p.pull}
            </span>
            <span className="hz-row-sub">
              <span className="hz-hash">{shortSha(p.sha)}</span>{' '}
              {t('until', {
                serverName: p.serverName,
                when: formatWhen(new Date(p.expiresAt)),
                v: p.summary ? ` · ${p.summary}` : '',
              })}
            </span>
          </div>
          <div className="hz-row-actions">
            {p.url && p.status === 'running' ? (
              <a className="hz-row-meta" href={p.url} target="_blank" rel="noreferrer noopener">
                {t('open')}
              </a>
            ) : null}
            <Button
              size="sm"
              disabled={remove.isPending || p.status === 'deploying'}
              onClick={() => remove.mutate(p.id)}
            >
              {t('remove')}
            </Button>
          </div>
        </div>
      ))}
    </Tile>
  );
}

function NotifyTile({ repo }: { repo: RepoSummary | null }): ReactElement {
  const t = useT(githubDict);
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: notifyKey,
    queryFn: ({ signal }) => fetchNotifySettings(signal),
  });
  const [secret, setSecret] = useState<string | null>(null);
  const toggle = useMutation({
    mutationFn: setNotifyEnabled,
    onSuccess: (s) => qc.setQueryData(notifyKey, s),
  });
  const rotate = useMutation({
    mutationFn: rotateNotifySecret,
    onSuccess: (s) => {
      setSecret(s);
      void qc.invalidateQueries({ queryKey: notifyKey });
    },
  });
  const errs = [toggle.error, rotate.error].filter((e) => e && !isApiError(e, 'step_up_required'));
  const s = settings.data;
  return (
    <Tile title={t('pushFromCi')} icon="bell" span={4}>
      <p className="app-text">{t('aWorkflowStepOn')}</p>
      {settings.isError ? <FormError title={errorText(settings.error)} /> : null}
      {errs.map((e, i) => (
        <FormError key={i} title={errorText(e)} />
      ))}
      {s ? (
        <>
          <Toggle
            label={t('pushFromCi')}
            hint={s.secretSet ? t('secretIsSet') : t('noSecretYet')}
            checked={s.enabled}
            disabled={toggle.isPending}
            onChange={(v) => toggle.mutate(v)}
          />
          <div className="app-actions">
            <Button size="sm" disabled={rotate.isPending} onClick={() => rotate.mutate()}>
              {s.secretSet ? t('createNewSecret') : t('createSecret')}
            </Button>
          </div>
        </>
      ) : null}
      {secret ? (
        <>
          <Alert tone="warn" title={t('theSecretIsShown')} />
          <CopyBlock label={t('secret')} text={secret} inline />
        </>
      ) : null}
      {repo ? (
        <CopyBlock
          label={t('workflowStepFor', { fullName: repo.fullName })}
          text={notifySnippet(window.location.origin, repo.fullName)}
        />
      ) : null}
    </Tile>
  );
}

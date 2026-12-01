import type { PullSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Badge, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import { CI_TEXT, GITHUB_SETTINGS_HREF, reposKey, shortSha } from '../../lib/github.js';
import {
  closePull,
  createPreview,
  previewsKey,
  fetchPulls,
  mergePull,
  pullsKey,
  REVIEW_TEXT,
  updatePullBranch,
} from '../../lib/githubExt.js';
import { useNow } from '../../lib/useNow.js';
import { Link } from 'react-router';
import { GithubNav } from './GithubNav.js';
import { useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

type Act = { kind: 'merge' | 'update' | 'close' | 'preview'; pull: PullSummary };

/** /github/pulls (M25): open PRs of all tracked repos; merging only when green and mergeable. */
export function PullsPage(): ReactElement {
  const t = useT(githubDict);
  const qc = useQueryClient();
  const now = useNow(60_000);
  const pulls = useQuery({
    queryKey: pullsKey,
    queryFn: ({ signal }) => fetchPulls(signal),
    refetchInterval: 60_000,
  });
  const [act, setAct] = useState<Act | null>(null);
  const run = useMutation({
    mutationFn: async (a: Act) => {
      if (a.kind === 'merge') await mergePull(a.pull.repoId, a.pull.number);
      else if (a.kind === 'update') await updatePullBranch(a.pull.repoId, a.pull.number);
      else if (a.kind === 'preview') await createPreview(a.pull.repoId, a.pull.number);
      else await closePull(a.pull.repoId, a.pull.number);
    },
    onSuccess: () => {
      setAct(null);
      void qc.invalidateQueries({ queryKey: pullsKey });
      void qc.invalidateQueries({ queryKey: reposKey });
      void qc.invalidateQueries({ queryKey: previewsKey });
    },
  });

  const list = pulls.data?.pulls ?? [];
  return (
    <div className="hz-grid app-grid">
      <GithubNav />
      {pulls.data?.errors.map((e) => (
        <div className="hz-span-4" key={e.repoFullName}>
          <Alert tone="warn" title={`${e.repoFullName}: ${e.reason}`} />
        </div>
      ))}
      <Tile title={t('pullRequests')} icon="git" count={String(list.length)} span={4} flush>
        {pulls.isError ? (
          <div className="app-pad">
            <FormError title={errorText(pulls.error)} />
          </div>
        ) : pulls.isPending ? (
          <p className="app-empty app-pad">{t('loadingPullRequests')}</p>
        ) : list.length === 0 ? (
          <p className="app-empty app-pad">{t('noOpenPullRequests')}</p>
        ) : (
          list.map((p) => (
            <PullRow
              key={`${p.repoId}-${p.number}`}
              pull={p}
              now={now}
              busy={run.isPending}
              onAct={(kind) => {
                run.reset();
                setAct({ kind, pull: p });
              }}
            />
          ))
        )}
        {run.error && !act ? (
          <div className="app-pad">
            <FormError title={errorText(run.error)} />
          </div>
        ) : null}
      </Tile>
      {act ? (
        <ConfirmDialog
          title={
            act.kind === 'merge'
              ? `#${act.pull.number} mergen?`
              : act.kind === 'update'
                ? t('updateTheBranchOf', { number: act.pull.number })
                : act.kind === 'preview'
                  ? t('deployAPreviewOf', { number: act.pull.number })
                  : t('close2', { number: act.pull.number })
          }
          action={
            act.kind === 'merge'
              ? t('merge')
              : act.kind === 'update'
                ? t('update')
                : act.kind === 'preview'
                  ? t('deploy3')
                  : t('close')
          }
          busy={run.isPending}
          error={run.error}
          onConfirm={() => run.mutate(act)}
          onClose={() => setAct(null)}
        >
          {act.kind === 'merge'
            ? t('stateMergeMethodAs', {
                repoFullName: act.pull.repoFullName,
                headRef: act.pull.headRef,
                baseRef: act.pull.baseRef,
                shortSha: shortSha(act.pull.headSha),
                v: act.pull.ci === 'off' ? t('carefulNoCiFor') : '',
              })
            : act.kind === 'update'
              ? t('githubMergesInto', { baseRef: act.pull.baseRef, headRef: act.pull.headRef })
              : act.kind === 'preview'
                ? t('stateThenRunsOn', { shortSha: shortSha(act.pull.headSha) })
                : t('thePrIsClosed')}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

export function PullRow({
  pull: p,
  now,
  busy,
  onAct,
}: {
  pull: PullSummary;
  now: Date;
  busy?: boolean;
  onAct: (kind: Act['kind']) => void;
}): ReactElement {
  const t = useT(githubDict);
  return (
    <div className="hz-row" data-testid="pull-row">
      <StatusDot status={p.ci} label={CI_TEXT[p.ci]} />
      <div className="hz-row-main">
        {/* Foreign text: rendered as text only. */}
        <span className="hz-row-name">
          #{p.number} {p.title}
        </span>
        <span className="hz-row-sub">
          {p.repoFullName} · {p.headRef} → {p.baseRef} · {p.author} ·{' '}
          {formatAgo(new Date(p.createdAt), now)} · {REVIEW_TEXT[p.review]}
          {p.mergeBlock ? ` · ${p.mergeBlock}` : ''}
        </span>
      </div>
      <div className="hz-row-actions">
        {p.draft ? <Badge>{t('draft')}</Badge> : null}
        {p.conflict ? <Badge tone="warn">{t('conflict')}</Badge> : null}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAct('preview')}>
          {t('preview')}
        </Button>
        {p.writeEnabled ? (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAct('update')}>
              {t('updateBranch')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => onAct('close')}>
              {t('close')}
            </Button>
            {p.canMerge ? (
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onAct('merge')}>
                {t('merge')}
              </Button>
            ) : null}
          </>
        ) : (
          <Link to={GITHUB_SETTINGS_HREF} className="hz-row-meta">
            {t('readOnly')}
          </Link>
        )}
        <a className="hz-row-meta" href={p.htmlUrl} target="_blank" rel="noreferrer noopener">
          GitHub
        </a>
      </div>
    </div>
  );
}

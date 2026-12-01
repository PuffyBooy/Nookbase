import type { DeployTarget, RepoSummary, ServerSummary } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Badge, Button, Tile } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import {
  DEPLOY_BLOCK_TEXT,
  MAX_BEHIND,
  createDeployKey,
  deleteTarget,
  deployBlock,
  deployKeyUrl,
  needsDeploy,
  reposKey,
  shortSha,
} from '../../lib/github.js';
import { mergeById } from '../../lib/live.js';
import { TargetDialog } from './TargetDialog.js';
import type { DeployVars } from './useDeploy.js';
import { useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

export interface TargetsTileProps {
  repo: RepoSummary;
  servers: ServerSummary[];
  deploying: boolean;
  onDeploy: (vars: DeployVars) => void;
}

/** Deploy targets of a repo (SPEC 7) with deploy, edit, delete and the deploy key step. */
export function TargetsTile({
  repo,
  servers,
  deploying,
  onDeploy,
}: TargetsTileProps): ReactElement {
  const tt = useT(githubDict);
  const [editing, setEditing] = useState<DeployTarget | 'new' | null>(null);
  const [deleting, setDeleting] = useState<DeployTarget | null>(null);
  const block = repo.targets[0]
    ? deployBlock(repo, { deploying: false, headSha: null, headCi: repo.ci })
    : 'ok';

  return (
    <Tile
      title={tt('deployTargets')}
      icon="server"
      count={repo.targets.length || undefined}
      span={2}
      flush
      actions={
        <Button size="sm" icon="plus" onClick={() => setEditing('new')}>
          {tt('addTarget')}
        </Button>
      }
    >
      {repo.targets.length === 0 ? (
        <p className="app-empty app-pad">{tt('noTargetYetChoose', { fullName: repo.fullName })}</p>
      ) : (
        <>
          {block !== 'ok' && block !== 'deploying' ? (
            <p className="app-text app-pad">{DEPLOY_BLOCK_TEXT[block]}</p>
          ) : null}
          {repo.targets.map((t) => (
            <TargetBlock
              key={t.id}
              repo={repo}
              target={t}
              deploying={deploying}
              onDeploy={() => onDeploy({ targetIds: [t.id] })}
              onEdit={() => setEditing(t)}
              onDelete={() => setDeleting(t)}
            />
          ))}
        </>
      )}
      {editing ? (
        <TargetDialog
          open
          onClose={() => setEditing(null)}
          repo={repo}
          servers={servers}
          target={editing === 'new' ? undefined : editing}
        />
      ) : null}
      {deleting ? (
        <DeleteTargetDialog repo={repo} target={deleting} onClose={() => setDeleting(null)} />
      ) : null}
    </Tile>
  );
}

function TargetBlock({
  repo,
  target: t,
  deploying,
  onDeploy,
  onEdit,
  onDelete,
}: {
  repo: RepoSummary;
  target: DeployTarget;
  deploying: boolean;
  onDeploy: () => void;
  onEdit: () => void;
  onDelete: () => void;
}): ReactElement {
  const tt = useT(githubDict);
  const ok = deployBlock(repo, t) === 'ok';
  const outdated = needsDeploy(t);
  const behind = t.behind >= MAX_BEHIND ? `${MAX_BEHIND}+` : String(t.behind);
  const sub = [
    t.path,
    t.method,
    t.autoDeploy ? 'automatisch' : null,
    t.liveSha ? `live ${shortSha(t.liveSha)}` : tt('notDeployed'),
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="app-target" data-testid="target">
      <div className="hz-row app-wrap-row">
        <div className="hz-row-main">
          <span className="hz-row-name">
            {t.serverName}
            <span className="hz-repo-branch">{t.branch}</span>
          </span>
          <span className="hz-row-sub">{sub}</span>
        </div>
        {t.deploying ? (
          <Badge tone="info">{tt('deployRunning')}</Badge>
        ) : t.liveSha && t.behind > 0 ? (
          <Badge tone="accent">{tt('new', { behind })}</Badge>
        ) : t.liveSha ? (
          <Badge tone="ok">{tt('upToDate')}</Badge>
        ) : null}
        <div className="hz-row-actions">
          {ok ? (
            <Button
              size="sm"
              variant={outdated ? 'primary' : 'secondary'}
              disabled={deploying}
              onClick={onDeploy}
              aria-label={tt('actionOn', {
                action: outdated ? tt('deploy2') : tt('deployAgain'),
                server: t.serverName,
              })}
            >
              {outdated ? tt('deploy2') : tt('deployAgain')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={onEdit}
            aria-label={tt('editTarget', { serverName: t.serverName })}
          >
            {tt('edit')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={onDelete}
            aria-label={tt('deleteTarget', { serverName: t.serverName })}
          >
            {tt('delete')}
          </Button>
        </div>
      </div>
      <DeployKeyStep repo={repo} target={t} />
    </div>
  );
}

/**
 * Deploy key (SPEC 7): the agent creates an ed25519 key on the target server, the
 * private half never leaves it. The admin adds the public half at GitHub as read-only key.
 */
export function DeployKeyStep({
  repo,
  target: t,
}: {
  repo: RepoSummary;
  target: DeployTarget;
}): ReactElement {
  const tt = useT(githubDict);
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: () => createDeployKey(t.id),
    onSuccess: (saved) => {
      qc.setQueryData<RepoSummary[]>(reposKey, (old) =>
        old?.map((r) => (r.id === repo.id ? { ...r, targets: mergeById(r.targets, [saved]) } : r)),
      );
    },
  });

  if (t.publicKey) {
    return (
      <div className="app-pad app-stack">
        <CopyBlock
          label={tt('deployKeyOf', { serverName: t.serverName })}
          text={t.publicKey}
          inline
        />
        <ol className="app-howto">
          <li>
            {tt('onGithubOpen')}{' '}
            <a href={deployKeyUrl(repo.fullName)} target="_blank" rel="noopener noreferrer">
              Settings → Deploy keys → Add deploy key
            </a>{' '}
            {tt('text')}
          </li>
          <li>{tt('titleEGHomelab', { serverName: t.serverName })}</li>
          <li>{tt('leaveAllowWriteAccess')}</li>
        </ol>
      </div>
    );
  }

  return (
    <div className="app-pad app-stack">
      <p className="app-text">
        {repo.private
          ? tt('privateRepoNeedsA', { serverName: t.serverName })
          : tt('publicRepoCloningWorks')}
      </p>
      {create.error ? <FormError title={errorText(create.error)} /> : null}
      <div className="hz-form-actions">
        <Button size="sm" icon="lock" disabled={create.isPending} onClick={() => create.mutate()}>
          {tt('createDeployKey')}
        </Button>
      </div>
    </div>
  );
}

function DeleteTargetDialog({
  repo,
  target,
  onClose,
}: {
  repo: RepoSummary;
  target: DeployTarget;
  onClose: () => void;
}): ReactElement {
  const tt = useT(githubDict);
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => deleteTarget(target.id),
    onSuccess: () => {
      qc.setQueryData<RepoSummary[]>(reposKey, (old) =>
        old?.map((r) =>
          r.id === repo.id ? { ...r, targets: r.targets.filter((x) => x.id !== target.id) } : r,
        ),
      );
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title={tt('deleteTargetOn', { serverName: target.serverName })}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          {tt('theHubNoLonger2', { fullName: repo.fullName, path: target.path })}
        </p>
        {del.error ? <FormError title={errorText(del.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {tt('cancel')}
          </Button>
          <Button variant="danger" disabled={del.isPending} onClick={() => del.mutate()}>
            {tt('delete')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

import type { ContainerSummary, StackAction } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Badge, Button, StatusDot } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { containersKey } from '../../lib/containers.js';
import {
  STACK_DONE,
  STACK_LABEL,
  STACK_PENDING,
  dockerErrorText,
  mergeStack,
  runStackAction,
  stackBlocked,
} from '../../lib/docker.js';
import { fetchPinned, pinKey, pinnedUpdateHint, stackPinnedKey } from '../../lib/stackRevisions.js';
import { useT } from '../../i18n/dict.js';
import { containerPagesDict } from './i18n.js';
import { useContainerDialogs } from './ContainerDialogs.js';
import { StackDownDialog } from './StackDownDialog.js';

export interface StackActionsProps {
  serverId: string;
  serverName: string;
  project: string;
  containers: readonly ContainerSummary[];
  offline: boolean;
}

const ORDER: readonly StackAction[] = ['start', 'stop', 'restart', 'update', 'down'];

/** What the confirm dialog says before an action; start runs right away. */
const CONFIRM: Partial<Record<StackAction, 'confirmStop' | 'confirmRestart' | 'confirmUpdate'>> = {
  stop: 'confirmStop',
  restart: 'confirmRestart',
  update: 'confirmUpdate',
};

/**
 * Stack actions of one compose project (SPEC 6.1b), also for projects the Zentrale
 * did not create. Hidden with a reason for game projects and projects with a
 * protected container; disabled while the agent is offline.
 */
export function StackActions({
  serverId,
  serverName,
  project,
  containers,
  offline,
}: StackActionsProps): ReactElement {
  const t = useT(containerPagesDict);
  const qc = useQueryClient();
  const dialogs = useContainerDialogs();
  const [ask, setAsk] = useState<StackAction | null>(null);
  const run = useMutation({
    mutationFn: (op: Exclude<StackAction, 'down'>) => runStackAction(serverId, project, op),
    onSuccess: (next) => {
      qc.setQueryData<ContainerSummary[]>(containersKey, (old) =>
        old ? mergeStack(old, serverId, project, next) : old,
      );
    },
  });
  // One shared query for all stacks on the page (M24 pinned stacks).
  const pinnedQ = useQuery({
    queryKey: stackPinnedKey,
    queryFn: ({ signal }) => fetchPinned(signal),
    retry: false,
    staleTime: 30_000,
  });
  const pinned = pinnedQ.data?.has(pinKey(serverId, project)) ?? false;
  const stackHref = `/containers/stacks/${encodeURIComponent(serverId)}/${encodeURIComponent(project)}`;
  const blocked = stackBlocked(containers);
  if (blocked) {
    return (
      <span className="app-stack-note" data-testid="stack-blocked">
        {blocked}
      </span>
    );
  }
  const pending = run.isPending ? run.variables : null;
  const disabled = offline || run.isPending;

  function start(op: StackAction): void {
    run.reset();
    // Down removes the group with the next inventory: the dialog lives in the host above.
    if (op === 'down' && dialogs) dialogs({ kind: 'down', serverId, serverName, project });
    else if (op === 'start') run.mutate(op);
    else setAsk(op);
  }

  const asked = ask && ask !== 'down' ? ask : null;
  const confirm = asked ? CONFIRM[asked] : undefined;
  return (
    <>
      <span className="app-stack-actions" role="toolbar" aria-label={t('stackAria', { project })}>
        {pinned ? <Badge icon="lock">{t('pinned')}</Badge> : null}
        {pending ? (
          <span className="app-foot-text" aria-live="polite">
            <StatusDot status="busy" label={STACK_PENDING[pending]} />
          </span>
        ) : null}
        {ORDER.map((op) => (
          <Button
            key={op}
            size="sm"
            variant="ghost"
            disabled={disabled}
            aria-label={t('stackOpAria', { op: STACK_LABEL[op], project })}
            onClick={() => start(op)}
          >
            {STACK_LABEL[op]}
          </Button>
        ))}
        <Link
          className="hz-btn hz-btn-ghost hz-btn-sm"
          to={stackHref}
          aria-label={t('versionsAria', { project })}
        >
          {t('versions')}
        </Link>
      </span>
      {run.error && !ask ? (
        <div className="app-ctr-error app-stack-error">
          <Alert tone="crit" title={`${project}: ${dockerErrorText(run.error)}`} />
        </div>
      ) : null}
      {run.isSuccess && !ask ? (
        <span className="hz-sr" role="status">
          {project} {STACK_DONE[run.variables]}
        </span>
      ) : null}
      {asked && confirm ? (
        <ConfirmDialog
          title={t('stackConfirmTitle', { project, op: STACK_LABEL[asked] })}
          action={STACK_LABEL[asked]}
          busy={run.isPending}
          error={run.error}
          errorTextOf={dockerErrorText}
          onClose={() => setAsk(null)}
          onConfirm={() => run.mutate(asked, { onSuccess: () => setAsk(null) })}
        >
          {t(confirm, { project })} {t('serverLine', { server: serverName })}
          {asked === 'update' && pinned ? (
            <Alert tone="warn" title={pinnedUpdateHint()}>
              <Link to={`${stackHref}?tab=images`}>{t('unpin')}</Link>
            </Alert>
          ) : null}
        </ConfirmDialog>
      ) : null}
      {ask === 'down' ? (
        <StackDownDialog
          serverId={serverId}
          serverName={serverName}
          project={project}
          onClose={() => setAsk(null)}
        />
      ) : null}
    </>
  );
}

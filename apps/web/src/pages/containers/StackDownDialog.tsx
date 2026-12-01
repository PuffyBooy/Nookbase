import type { ContainerSummary } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { containersKey } from '../../lib/containers.js';
import { dockerErrorText, mergeStack, runStackAction } from '../../lib/docker.js';
import { useT } from '../../i18n/dict.js';
import { containerPagesDict } from './i18n.js';

export interface StackDownDialogProps {
  serverId: string;
  serverName: string;
  project: string;
  onClose: () => void;
}

/** "Entfernen" of a compose project (docker compose down): type the project name. */
export function StackDownDialog({
  serverId,
  serverName,
  project,
  onClose,
}: StackDownDialogProps): ReactElement {
  const t = useT(containerPagesDict);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => runStackAction(serverId, project, 'down', project),
  });

  function close(): void {
    if (run.isSuccess) {
      qc.setQueryData<ContainerSummary[]>(containersKey, (old) =>
        old ? mergeStack(old, serverId, project, run.data) : old,
      );
      void qc.invalidateQueries({ queryKey: containersKey });
    }
    onClose();
  }

  return (
    <NameConfirmDialog
      title={t('stackRemoveTitle', { project })}
      name={project}
      label={t('projectName')}
      action={t('remove')}
      busy={run.isPending}
      error={run.error}
      errorTextOf={dockerErrorText}
      done={run.isSuccess ? t('stackRemoved', { project }) : null}
      onConfirm={() => run.mutate()}
      onClose={close}
    >
      {t('stackRemoveText', { project, server: serverName })}
    </NameConfirmDialog>
  );
}

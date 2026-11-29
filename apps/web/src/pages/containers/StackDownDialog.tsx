import type { ContainerSummary } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { containersKey } from '../../lib/containers.js';
import { dockerErrorText, mergeStack, runStackAction } from '../../lib/docker.js';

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
      title={`Stack ${project} entfernen`}
      name={project}
      label="Projektname"
      action="Entfernen"
      busy={run.isPending}
      error={run.error}
      errorTextOf={dockerErrorText}
      done={run.isSuccess ? `Stack ${project} ist entfernt. Volumes bleiben erhalten.` : null}
      onConfirm={() => run.mutate()}
      onClose={close}
    >
      Stoppt und entfernt alle Container und Netzwerke des Projekts {project} auf {serverName}{' '}
      (docker compose down). Volumes bleiben erhalten. Zum Bestätigen den Projektnamen eintippen.
    </NameConfirmDialog>
  );
}

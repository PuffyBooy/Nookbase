import type { ContainerSummary } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { containersKey } from '../../lib/containers.js';
import { dockerErrorText, removeContainer } from '../../lib/docker.js';
import { useT } from '../../i18n/dict.js';
import { containerPagesDict } from './i18n.js';

export interface RemoveContainerDialogProps {
  container: ContainerSummary;
  onClose: () => void;
}

/**
 * "Entfernen" of a stopped container (SPEC 6.1b): type the name, step-up from lib/api.
 * Anonymous volumes only on request; named volumes always stay.
 */
export function RemoveContainerDialog({
  container: c,
  onClose,
}: RemoveContainerDialogProps): ReactElement {
  const t = useT(containerPagesDict);
  const qc = useQueryClient();
  const [withVolumes, setWithVolumes] = useState(false);
  const run = useMutation({
    mutationFn: () => removeContainer(c.id, c.name, withVolumes),
    onSuccess: () => {
      qc.setQueryData<ContainerSummary[]>(containersKey, (old) =>
        old ? old.filter((x) => x.id !== c.id) : old,
      );
      void qc.invalidateQueries({ queryKey: containersKey });
    },
  });
  return (
    <NameConfirmDialog
      title={t('removeTitle', { name: c.name })}
      name={c.name}
      label={t('containerName')}
      action={t('remove')}
      busy={run.isPending}
      error={run.error}
      errorTextOf={dockerErrorText}
      done={run.isSuccess ? t('removed', { name: c.name }) : null}
      onConfirm={() => run.mutate()}
      onClose={onClose}
      extra={
        <label className="app-check app-check-line">
          <input
            type="checkbox"
            checked={withVolumes}
            disabled={run.isPending}
            onChange={(e) => setWithVolumes(e.target.checked)}
          />
          <span>{t('withVolumes')}</span>
        </label>
      }
    >
      {t('removeText', { name: c.name, server: c.serverName })}
    </NameConfirmDialog>
  );
}

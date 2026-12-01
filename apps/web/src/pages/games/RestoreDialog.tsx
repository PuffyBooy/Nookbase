import type { GameSummary } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { formatBytes, formatWhen } from '../../lib/format.js';
import { restoreBackup } from '../../lib/gameFeatures.js';
import { deleteConfirmed, gamesKey, type GameBackup } from '../../lib/games.js';
import { mergeById } from '../../lib/live.js';
import { gameErrorText } from './useGameAction.js';
import { useT } from '../../i18n/dict.js';
import { gameUiDict } from './i18n.js';

export interface RestoreDialogProps {
  game: GameSummary;
  backup: GameBackup;
  now: Date;
  /** Called once the core accepted (202). */
  onStarted: () => void;
  onClose: () => void;
}

/**
 * "Wiederherstellen" (M12): confirmed by typing the name, step-up comes from lib/api.
 * The core takes a fresh backup first, stops the game, restores and starts it again
 * if it ran before. Progress arrives on topic game:<id>.
 */
export function RestoreDialog({
  game,
  backup,
  now,
  onStarted,
  onClose,
}: RestoreDialogProps): ReactElement {
  const t = useT(gameUiDict);
  const qc = useQueryClient();
  const [typed, setTyped] = useState('');
  const match = deleteConfirmed(typed, game.name);
  const run = useMutation({
    mutationFn: () => restoreBackup(game.id, backup.id, game.name),
    onSuccess: (saved) => {
      qc.setQueryData<GameSummary[]>(gamesKey, (old) => (old ? mergeById(old, [saved]) : old));
      onStarted();
      onClose();
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (match && !run.isPending) run.mutate();
  }

  const when = formatWhen(new Date(backup.createdAt), now);
  return (
    <Dialog open onClose={onClose} title={t('restoreTitle', { when })} dismissable={false}>
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">
          {t('restoreText', {
            file: backup.fileName,
            size: formatBytes(backup.sizeBytes),
            game: game.name,
          })}
        </p>
        <Alert tone="warn" title={t('restoreWarn')}>
          {t('restoreWarnText')}
        </Alert>
        <Field
          label={t('gameName')}
          mono
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={game.name}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-autofocus=""
        />
        {run.error && !isApiError(run.error, 'step_up_required') ? (
          <FormError title={gameErrorText(run.error)} />
        ) : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button variant="danger" type="submit" disabled={!match || run.isPending}>
            {run.isPending ? t('starting') : t('restore')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

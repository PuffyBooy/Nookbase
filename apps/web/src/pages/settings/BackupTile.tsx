import { useT } from '../../i18n/dict.js';
import { settingsBackupDict } from './i18n-backup.js';
import { useMutation } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Alert, Button, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes } from '../../lib/format.js';
import { exportDatabase } from '../../lib/settings.js';

/** Settings → Backup der Zentrale (SPEC 13): SQLite snapshot as a download, step-up. */
export function BackupTile(): ReactElement {
  const t = useT(settingsBackupDict);
  const run = useMutation({ mutationFn: () => exportDatabase() });
  const err = run.error && !isApiError(run.error, 'step_up_required') ? run.error : null;
  return (
    <Tile title={t('backupTitle')} icon="cloud">
      <p className="app-text">{t('backupText')}</p>
      {err ? <FormError title={errorText(err)} /> : null}
      {run.isSuccess ? (
        <Alert tone="ok" title={t('downloaded', { name: run.data.name })}>
          {formatBytes(run.data.bytes)}
        </Alert>
      ) : null}
      <div className="hz-form-actions">
        <Button icon="cloud" onClick={() => run.mutate()} disabled={run.isPending}>
          {run.isPending ? t('exporting') : t('backupNow')}
        </Button>
      </div>
    </Tile>
  );
}

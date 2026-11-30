import {
  backupTargetResponseSchema,
  backupTargetRunStartedSchema,
  type BackupTargetError,
  type BackupTargetResponse,
  type BackupTargetRun,
  type BackupTargetServer,
  type BackupTargetSettings,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatBytes, formatDateTime, plural } from './format.js';
import { tr } from '../i18n/dict.js';
import { trLabels } from './labels.js';
import { settingsBackupDict } from '../pages/settings/i18n-backup.js';

/** M13b NAS als Backup-Ziel: GET/PUT /api/storage/backup-target, POST .../run. */
export const backupTargetKey = ['storage', 'backup-target'] as const;

export function fetchBackupTarget(signal?: AbortSignal): Promise<BackupTargetResponse> {
  return api('/api/storage/backup-target', { schema: backupTargetResponseSchema, signal });
}

export function saveBackupTarget(body: BackupTargetSettings): Promise<BackupTargetResponse> {
  return api('/api/storage/backup-target', {
    method: 'PUT',
    body,
    schema: backupTargetResponseSchema,
  });
}

export function runBackupTarget(): Promise<{ started: true }> {
  return api('/api/storage/backup-target/run', {
    method: 'POST',
    schema: backupTargetRunStartedSchema,
  });
}

export const BACKUP_TARGET_ERROR_TEXT: Record<BackupTargetError, string> = trLabels(
  settingsBackupDict,
  {
    not_mounted: 'errNotMounted',
    read_only: 'errReadOnly',
    offline: 'errOffline',
    no_space: 'errNoSpace',
    failed: 'errFailed',
  },
);

/** Status of one target server from the last answer and run (StatusDot adds the text). */
export function targetStatus(s: BackupTargetServer): Status {
  if (!s.online) return 'off';
  const st = s.status?.state;
  if (st && st !== 'mounted') return 'warn';
  if (s.lastRun && !s.lastRun.ok) return 'warn';
  if (st === 'mounted') return 'ok';
  return 'off';
}

/** "Eingebunden (cifs) · 412 GB frei" / "Nicht eingebunden". */
export function targetLine(s: BackupTargetServer): string {
  const st = s.status;
  const t = tr(settingsBackupDict);
  if (!s.online && !st) return t('errOffline');
  if (!st) return t('notChecked');
  if (st.state === 'missing') return t('folderMissing');
  if (st.state === 'not_mounted') return t('errNotMounted');
  if (st.state === 'read_only') return t('mountedReadOnly');
  const copies = st.games.reduce((n, g) => n + g.files, 0) + st.core.files;
  return [
    st.fs ? t('mountedFs', { fs: st.fs }) : t('mounted'),
    st.freeBytes !== null ? t('free', { size: formatBytes(st.freeBytes) }) : null,
    plural(copies, t('copyOne'), t('copyMany')),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Zuletzt 27.11.2026 05:00: 3 Kopien, 2,1 GB" or the error. */
export function runLine(run: BackupTargetRun | null): string {
  const t = tr(settingsBackupDict);
  if (!run) return t('noRun');
  const when = formatDateTime(new Date(run.at));
  if (!run.ok) return t('lastRun', { when, what: BACKUP_TARGET_ERROR_TEXT[run.error ?? 'failed'] });
  if (run.copied === 0) return t('lastRun', { when, what: t('allCopied') });
  return t('lastRun', {
    when,
    what: `${plural(run.copied, t('newCopyOne'), t('newCopyMany'))}, ${formatBytes(run.bytes)}`,
  });
}

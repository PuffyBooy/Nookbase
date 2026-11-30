import type { AppBackupSchedule, InstalledApp } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Button, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { appErrorText, appsKey } from '../../lib/apps.js';
import { ExceptionsNotice } from './InstallDialog.js';
import {
  appBackupsKey,
  appVersionsKey,
  backupLabel,
  backupNow,
  fetchBackups,
  fetchVersions,
  restoreApp,
  rollbackApp,
  setBackupSchedule,
} from '../../lib/appstore.js';
import { errorText } from '../../lib/errors.js';
import { formatDateTime } from '../../lib/format.js';

const text = (err: unknown): string => appErrorText(err, errorText);

const HOURS = Array.from({ length: 24 }, (_, h) => ({
  value: String(h),
  label: `${String(h).padStart(2, '0')}:00`,
}));
const KEEP = [3, 7, 14, 30].map((n) => ({ value: String(n), label: `${n} behalten` }));

/**
 * M29 "Versionen und Backups" of an installed app: earlier versions with
 * rollback (step-up, name typed again; data stays), backups of data/ with
 * "Jetzt sichern", a daily schedule and restore (step-up, name typed again).
 */
export function AppCareDialog({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}): ReactElement {
  return (
    <Dialog
      open
      onClose={onClose}
      title={`${app.name}: Versionen und Backups`}
      className="app-dialog-wide"
    >
      <AppCareBody app={app} onClose={onClose} />
    </Dialog>
  );
}

export function AppCareBody({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const versions = useQuery({
    queryKey: appVersionsKey(app.id),
    queryFn: ({ signal }) => fetchVersions(app.id, signal),
  });
  const backups = useQuery({
    queryKey: appBackupsKey(app.id),
    queryFn: ({ signal }) => fetchBackups(app.id, signal),
    refetchInterval: (q) => (q.state.data?.running ? 3_000 : false),
  });
  const [typed, setTyped] = useState('');
  const [accept, setAccept] = useState(false);
  const match = typed.trim() === app.appId;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: appsKey });
    void qc.invalidateQueries({ queryKey: appVersionsKey(app.id) });
    void qc.invalidateQueries({ queryKey: appBackupsKey(app.id) });
  };
  const rollback = useMutation({
    mutationFn: (index: number) => rollbackApp(app.id, index, typed.trim(), accept),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const now = useMutation({ mutationFn: () => backupNow(app.id), onSuccess: refresh });
  const schedule = useMutation({
    mutationFn: (s: AppBackupSchedule) => setBackupSchedule(app.id, s),
    onSuccess: (r) => qc.setQueryData(appBackupsKey(app.id), r),
  });
  const restore = useMutation({
    mutationFn: (fileName: string) => restoreApp(app.id, fileName, typed.trim()),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const err =
    shownError(rollback.error, text) ??
    shownError(restore.error, text) ??
    shownError(now.error, text) ??
    shownError(schedule.error, text);
  const loadErr = versions.error ?? backups.error;
  const s = backups.data?.schedule;
  // M29: exceptions of any earlier version (rolling back re-renders it and needs the accept).
  const rollbackExceptions = (versions.data?.history ?? [])
    .flatMap((h) => h.exceptions)
    .filter((x, i, all) => all.findIndex((y) => y.kind === x.kind && y.value === x.value) === i);
  const busy = rollback.isPending || restore.isPending || backups.data?.running === true;

  return (
    <div className="hz-dialog-body">
      {loadErr ? <FormError title={text(loadErr)} /> : null}
      <section className="app-stack" aria-label="Versionen">
        <h3 className="hz-label app-catalog-head">Versionen</h3>
        {versions.data ? (
          <>
            <p className="app-text">
              Läuft mit {versions.data.current}
              {versions.data.available && versions.data.available !== versions.data.current
                ? `, Vorlage hat ${versions.data.available} (Aktualisieren lädt sie)`
                : ''}
              .
            </p>
            {versions.data.history.length === 0 ? (
              <p className="app-empty">Noch keine frühere Version gespeichert.</p>
            ) : (
              versions.data.history.map((h) => (
                <div key={h.index} className="app-list-row">
                  <span>
                    {h.version}{' '}
                    <span className="app-text">bis {formatDateTime(new Date(h.replacedAt))}</span>
                  </span>
                  <Button
                    size="sm"
                    disabled={!match || busy || (h.exceptions.length > 0 && !accept)}
                    aria-label={`Zurück auf ${h.version} (mit Code)`}
                    onClick={() => rollback.mutate(h.index)}
                  >
                    Zurück auf diese Version
                  </Button>
                </div>
              ))
            )}
            <ExceptionsNotice
              exceptions={rollbackExceptions}
              accept={accept}
              doing="Zum Zurücksetzen"
              onAccept={(v) => {
                setAccept(v);
                rollback.reset();
              }}
            />
          </>
        ) : null}
      </section>

      <section className="app-stack" aria-label="Backups">
        <h3 className="hz-label app-catalog-head">Backups von data/</h3>
        {backups.data ? (
          <>
            <div className="app-list-row">
              <span className="app-text">
                {backups.data.lastBackupAt
                  ? `Letztes Backup ${formatDateTime(new Date(backups.data.lastBackupAt))}`
                  : 'Noch kein Backup.'}
              </span>
              <Button size="sm" disabled={busy || now.isPending} onClick={() => now.mutate()}>
                {backups.data.running ? 'Läuft …' : 'Jetzt sichern'}
              </Button>
            </div>
            {backups.data.lastError ? (
              <Alert
                tone="crit"
                title={`Letztes Backup fehlgeschlagen: ${backups.data.lastError}`}
              />
            ) : null}
            {s ? (
              <div className="app-filter-row">
                <Toggle
                  label="Täglich sichern"
                  checked={s.enabled}
                  onChange={(enabled) => schedule.mutate({ ...s, enabled })}
                />
                <SelectField
                  label="Uhrzeit"
                  value={String(s.hour)}
                  options={HOURS}
                  onChange={(e) => schedule.mutate({ ...s, hour: Number(e.target.value) })}
                />
                <SelectField
                  label="Aufbewahren"
                  value={String(s.keep)}
                  options={
                    KEEP.some((k) => k.value === String(s.keep))
                      ? KEEP
                      : [...KEEP, { value: String(s.keep), label: `${s.keep} behalten` }]
                  }
                  onChange={(e) => schedule.mutate({ ...s, keep: Number(e.target.value) })}
                />
              </div>
            ) : null}
            {backups.data.backups.map((b) => (
              <div key={b.fileName} className="app-list-row">
                <span className="hz-mono">{backupLabel(b)}</span>
                {b.restorable ? (
                  <Button
                    size="sm"
                    disabled={!match || busy}
                    aria-label={`${b.fileName} wiederherstellen (mit Code)`}
                    onClick={() => restore.mutate(b.fileName)}
                  >
                    Wiederherstellen
                  </Button>
                ) : (
                  <span
                    className="app-text"
                    title="Das Backup enthält Verknüpfungen (Symlinks oder Hardlinks)."
                  >
                    nicht wiederherstellbar
                  </span>
                )}
              </div>
            ))}
          </>
        ) : null}
      </section>

      <Field
        label="Zum Zurücksetzen oder Wiederherstellen den Ordnernamen eintippen"
        mono
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        placeholder={app.appId}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        hint="Zurücksetzen tauscht nur die Images, die Daten bleiben. Wiederherstellen stoppt die App und ersetzt data/ (die alten Daten bleiben einmal als .data-before-restore)."
      />
      {err ? <FormError title={err} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose} data-autofocus="">
          Schließen
        </Button>
      </div>
    </div>
  );
}

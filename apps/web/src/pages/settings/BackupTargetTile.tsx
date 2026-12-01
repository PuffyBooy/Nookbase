import { useT } from '../../i18n/dict.js';
import { settingsBackupDict } from './i18n-backup.js';
import type { BackupTargetSettings } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, ServiceRow, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { SelectField } from '../../components/SelectField.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import {
  backupTargetKey,
  fetchBackupTarget,
  runBackupTarget,
  runLine,
  saveBackupTarget,
  targetLine,
  targetStatus,
} from '../../lib/backup-target.js';
import { useServers } from '../../lib/data.js';
import { fetchNas, nasKey } from '../../lib/nas.js';
import { errorText } from '../../lib/errors.js';
import { formatDateTime } from '../../lib/format.js';

/**
 * Settings → Backup → "NAS als Backup-Ziel" (ROADMAP M13b). Which servers copy
 * their game backups to the share mounted at /opt/homelab/backup-target, which
 * one receives the nightly database copy, when and how many copies stay.
 */
export function BackupTargetTile(): ReactElement {
  const t = useT(settingsBackupDict);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: backupTargetKey,
    queryFn: ({ signal }) => fetchBackupTarget(signal),
    refetchInterval: (query) => (query.state.data?.running ? 3000 : 60_000),
  });
  const servers = useServers();
  const nas = useQuery({ queryKey: nasKey, queryFn: ({ signal }) => fetchNas(signal) });
  // Edits; until the first edit the form shows the saved settings.
  const [form, setForm] = useState<BackupTargetSettings | null>(null);

  const save = useMutation({
    mutationFn: (s: BackupTargetSettings) => saveBackupTarget(s),
    onSuccess: (data) => {
      qc.setQueryData(backupTargetKey, data);
      setForm(data.settings);
    },
  });
  const run = useMutation({
    mutationFn: () => runBackupTarget(),
    onSuccess: () => void qc.invalidateQueries({ queryKey: backupTargetKey }),
  });

  const data = q.data;
  const f = form ?? data?.settings ?? null;
  const list = servers.data ?? [];
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (f) save.mutate(f);
  };
  const toggleServer = (id: string, on: boolean) =>
    f &&
    setForm({
      ...f,
      serverIds: on ? [...new Set([...f.serverIds, id])] : f.serverIds.filter((x) => x !== id),
    });
  const saveErr = save.error && !isApiError(save.error, 'step_up_required') ? save.error : null;

  return (
    <Tile
      title={t('nasTarget')}
      icon="cloud"
      status={data?.settings.enabled ? (data.running ? 'busy' : undefined) : 'off'}
    >
      <p className="app-text">{t('nasText')}</p>
      {q.error ? <FormError title={errorText(q.error)} /> : null}
      {f ? (
        <form className="hz-form" onSubmit={onSubmit}>
          <Toggle
            label={t('copyNightly')}
            checked={f.enabled}
            onChange={(on) => setForm({ ...f, enabled: on })}
          />
          <SelectField
            label={t('target')}
            hint={t('targetHint')}
            options={[
              { value: '', label: t('manualMount') },
              ...(nas.data?.mounts ?? []).map((m) => ({
                value: m.name,
                label: t('nasShareOn', { name: m.name, server: m.serverName, path: m.path }),
              })),
            ]}
            value={f.nasMount ?? ''}
            onChange={(e) => setForm({ ...f, nasMount: e.target.value || null })}
          />
          {list.map((s) => (
            <div key={s.id}>
              <Toggle
                label={t('gameBackupsOf', { name: s.name })}
                hint={t('shareMountedHere')}
                checked={f.serverIds.includes(s.id)}
                onChange={(on) => toggleServer(s.id, on)}
              />
              <Toggle
                label={t('dbCopyOn', { name: s.name })}
                checked={f.dbServerId === s.id}
                onChange={(on) =>
                  setForm({
                    ...f,
                    dbServerId: on ? s.id : f.dbServerId === s.id ? null : f.dbServerId,
                  })
                }
              />
            </div>
          ))}
          <Field
            label={t('time')}
            mono
            inputMode="numeric"
            placeholder="05:00"
            pattern="([01][0-9]|2[0-3]):[0-5][0-9]"
            hint={t('timeHint')}
            value={f.time}
            onChange={(e) => setForm({ ...f, time: e.target.value })}
            required
          />
          <Field
            label={t('keep')}
            type="number"
            min={1}
            max={100}
            value={f.keep}
            hint={t('keepHint')}
            onChange={(e) =>
              setForm({ ...f, keep: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })
            }
          />
          {saveErr ? <FormError title={errorText(saveErr)} /> : null}
          {save.isSuccess ? <Alert tone="ok" title={t('saved')} /> : null}
          <div className="hz-form-actions">
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? t('saving') : t('save')}
            </Button>
          </div>
        </form>
      ) : null}
      {data && (data.servers.length > 0 || data.db.lastRun) ? (
        <div className="app-rows">
          {data.servers.map((s) => (
            <ServiceRow
              key={s.serverId}
              name={s.name}
              host={`${targetLine(s)} · ${runLine(s.lastRun)}`}
              status={targetStatus(s)}
            />
          ))}
          {data.settings.dbServerId ? (
            <ServiceRow
              name={t('database')}
              host={runLine(data.db.lastRun)}
              status={data.db.lastRun ? (data.db.lastRun.ok ? 'ok' : 'warn') : 'off'}
            />
          ) : null}
        </div>
      ) : null}
      {data?.settings.enabled ? (
        <>
          {run.error ? (
            <FormError
              title={isApiError(run.error, 'busy') ? t('alreadyRunning') : errorText(run.error)}
            />
          ) : null}
          <p className="app-text">
            {data.running
              ? t('copying')
              : data.nextRunAt
                ? t('nextRun', { when: formatDateTime(new Date(data.nextRunAt)) })
                : null}
          </p>
          <div className="hz-form-actions">
            <Button
              icon="cloud"
              onClick={() => run.mutate()}
              disabled={data.running || run.isPending}
            >
              {t('copyNow')}
            </Button>
          </div>
        </>
      ) : null}
    </Tile>
  );
}

import type { ServerSummary, Task } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Toggle } from '@hz/ui';
import { ConfirmDialog, shownError } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField, type SelectOption } from '../../components/SelectField.js';
import { useContainers } from '../../lib/data.js';
import { DAY_LONG, DAY_SHORT, toggleDay } from '../../lib/gameFeatures.js';
import {
  TASK_KINDS,
  TASK_KIND_LABELS,
  TASK_MIN_INTERVAL_MINUTES,
  createTask,
  defaultTaskName,
  deleteTask,
  draftToCreate,
  draftToUpdate,
  emptyTaskDraft,
  fetchTaskCommand,
  needsStepUp,
  taskContainers,
  taskToDraft,
  tasksKey,
  updateTask,
  type TaskDraft,
  type TaskDraftErrors,
  type TasksResponse,
} from '../../lib/tasks.js';
import { useT } from '../../i18n/dict.js';
import { automationDict } from './i18n.js';

export interface TaskDialogProps {
  servers: readonly ServerSummary[];
  /** Servers whose agent runs with HZ_AGENT_ALLOW_TASKS=1. */
  commandServers: readonly string[];
  /** Edit this task; create a new one without. */
  task?: Task | undefined;
  onClose: () => void;
}

/** Create or edit a scheduled task (M20). Command tasks need step-up (api() asks). */
export function TaskDialog(props: TaskDialogProps): ReactElement {
  const tt = useT(automationDict);
  const { task, onClose } = props;
  const qc = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const del = useMutation({
    mutationFn: () => (task ? deleteTask(task.id) : Promise.resolve()),
    onSuccess: () => {
      qc.setQueryData<TasksResponse>(tasksKey, (old) =>
        old ? { ...old, tasks: old.tasks.filter((t) => t.id !== task?.id) } : old,
      );
      onClose();
    },
  });
  return (
    <>
      <Dialog
        open
        onClose={onClose}
        title={task ? `${task.name} bearbeiten` : tt('addTask')}
        className="app-dialog-wide hz-dialog-sheet"
        dismissable={false}
      >
        <TaskForm {...props} onDelete={task ? () => setConfirmDelete(true) : undefined} />
      </Dialog>
      {confirmDelete && task ? (
        <ConfirmDialog
          title={tt('delete', { name: task.name })}
          action={tt('delete2')}
          busy={del.isPending}
          error={del.error}
          onConfirm={() => del.mutate()}
          onClose={() => setConfirmDelete(false)}
        >
          {tt('theTaskAndIts')}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

export function TaskForm({
  servers,
  commandServers,
  task,
  onClose,
  onDelete,
}: TaskDialogProps & { onDelete?: (() => void) | undefined }): ReactElement {
  const tt = useT(automationDict);
  const qc = useQueryClient();
  const containers = useContainers();
  const daysId = useId();
  const [draft, setDraft] = useState<TaskDraft>(() =>
    task ? taskToDraft(task) : emptyTaskDraft(servers[0]?.id ?? ''),
  );
  const [errors, setErrors] = useState<TaskDraftErrors>({});
  const serverName = servers.find((s) => s.id === draft.serverId)?.name ?? '';
  const canCommand = commandServers.includes(draft.serverId);

  const save = useMutation({
    mutationFn: (d: TaskDraft) => {
      if (task) {
        const res = draftToUpdate(d, task, serverName);
        if (!res.ok) throw new DraftError(res.errors);
        return updateTask(task.id, res.body);
      }
      const res = draftToCreate(d, serverName);
      if (!res.ok) throw new DraftError(res.errors);
      return createTask(res.body);
    },
    onSuccess: (saved) => {
      qc.setQueryData<TasksResponse>(tasksKey, (old) =>
        old
          ? {
              ...old,
              tasks: old.tasks.some((t) => t.id === saved.id)
                ? old.tasks.map((t) => (t.id === saved.id ? saved : t))
                : [...old.tasks, saved],
            }
          : old,
      );
      void qc.invalidateQueries({ queryKey: tasksKey });
      onClose();
    },
    onError: (err) => {
      if (err instanceof DraftError) setErrors(err.errors);
    },
  });

  const loadCommand = useMutation({
    mutationFn: () => (task ? fetchTaskCommand(task.id) : Promise.resolve('')),
    onSuccess: (command) => set('command', command),
  });

  function set<K extends keyof TaskDraft>(key: K, value: TaskDraft[K]): void {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = task ? draftToUpdate(draft, task, serverName) : draftToCreate(draft, serverName);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    setErrors({});
    save.mutate(draft);
  }

  const serverOptions: SelectOption[] = servers.map((s) => ({
    value: s.id,
    label: s.connected ? s.name : `${s.name} · offline`,
  }));
  const kindOptions: SelectOption[] = TASK_KINDS.map((k) => ({
    value: k,
    label:
      k === 'command' && !canCommand
        ? tt('onlyWithAgentTasks', { TASK_KIND_LABELS: TASK_KIND_LABELS[k] })
        : TASK_KIND_LABELS[k],
    disabled: k === 'command' && !canCommand && draft.kind !== 'command',
  }));
  const ctrList = taskContainers(containers.data ?? [], draft.serverId);
  const ctrOptions: SelectOption[] = [
    { value: '', label: ctrList.length ? tt('chooseContainer') : tt('noContainersOnThe') },
    ...ctrList.map((c) => ({ value: c.name, label: `${c.name} · ${c.image}` })),
    // Keep a saved container that is gone right now (recreated, server offline).
    ...(draft.container && !ctrList.some((c) => c.name === draft.container)
      ? [{ value: draft.container, label: tt('notFoundRightNow', { container: draft.container }) }]
      : []),
  ];
  const isContainer = draft.kind.startsWith('container.');
  const stepUp = needsStepUp(draft, task);
  const editingCommand = task?.action.kind === 'command' && draft.kind === 'command';
  const formError = save.error instanceof DraftError ? null : shownError(save.error);

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <div className="app-form-row">
        <SelectField
          label={tt('server')}
          value={draft.serverId}
          options={serverOptions}
          onChange={(e) => {
            set('serverId', e.target.value);
            set('container', '');
          }}
          disabled={!!task}
          hint={task ? tt('theServerCannotBe') : undefined}
          error={errors.serverId}
          data-autofocus=""
        />
        <SelectField
          label={tt('kind')}
          value={draft.kind}
          options={kindOptions}
          onChange={(e) => set('kind', e.target.value as TaskDraft['kind'])}
        />
      </div>

      {isContainer ? (
        <SelectField
          label={tt('container')}
          value={draft.container}
          options={ctrOptions}
          onChange={(e) => set('container', e.target.value)}
          error={errors.container}
          hint={tt('hubAndAgentHz')}
        />
      ) : null}

      {draft.kind === 'compose.update' ? (
        <Field
          label={tt('stackFolder')}
          mono
          value={draft.dir}
          onChange={(e) => set('dir', e.target.value)}
          placeholder="/opt/homelab/apps/nextcloud"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          hint={tt('folderWithComposeYml')}
          error={errors.dir}
        />
      ) : null}

      {draft.kind === 'system.cleanup' ? (
        <p className="app-text">{tt('removesStoppedContainersUnused')}</p>
      ) : null}

      {draft.kind === 'command' ? (
        <>
          <Alert tone="warn" title={tt('theCommandRunsAs')}>
            {tt('withTheAgentS')}
          </Alert>
          {!canCommand ? <FormError title={tt('theAgentOfThis')} /> : null}
          <Field
            label={tt('command')}
            mono
            value={draft.command}
            onChange={(e) => set('command', e.target.value)}
            placeholder={editingCommand ? tt('leaveEmptyTheStored') : 'df -h /'}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={2000}
            hint={
              editingCommand
                ? tt('storedAsANew', {
                    v: task.action.kind === 'command' ? task.action.commandHash : '',
                  })
                : tt('oneLineStoredEncrypted')
            }
            error={errors.command}
          />
          {editingCommand && !draft.command ? (
            <div>
              <Button
                size="sm"
                icon="lock"
                disabled={loadCommand.isPending}
                onClick={() => loadCommand.mutate()}
              >
                {tt('showCommand')}
              </Button>
            </div>
          ) : null}
          {shownError(loadCommand.error) ? (
            <FormError title={shownError(loadCommand.error) ?? ''} />
          ) : null}
          <Field
            label={tt('timeLimitInS')}
            mono
            inputMode="numeric"
            value={draft.timeoutSec}
            onChange={(e) => set('timeoutSec', e.target.value)}
            hint={tt('n5To1800Then')}
            error={errors.timeoutSec}
          />
        </>
      ) : null}

      <fieldset className="app-fieldset">
        <legend className="hz-field-label">{tt('schedule')}</legend>
        <div className="app-range" role="group" aria-label={tt('kindOfSchedule')}>
          <Button
            size="sm"
            variant={draft.scheduleType === 'weekly' ? 'secondary' : 'ghost'}
            aria-pressed={draft.scheduleType === 'weekly'}
            onClick={() => set('scheduleType', 'weekly')}
          >
            {tt('weekdaysAndTimes')}
          </Button>
          <Button
            size="sm"
            variant={draft.scheduleType === 'interval' ? 'secondary' : 'ghost'}
            aria-pressed={draft.scheduleType === 'interval'}
            onClick={() => set('scheduleType', 'interval')}
          >
            {tt('everyNMinutes')}
          </Button>
        </div>
        {draft.scheduleType === 'weekly' ? (
          <>
            <div className="hz-field">
              <span className="hz-field-label" id={daysId}>
                {tt('weekdays')}
              </span>
              <div className="app-days" role="group" aria-labelledby={daysId}>
                {DAY_SHORT.map((label, i) => {
                  const day = i + 1;
                  const on = draft.days.includes(day);
                  return (
                    <Button
                      key={label}
                      size="sm"
                      variant={on ? 'secondary' : 'ghost'}
                      aria-pressed={on}
                      title={DAY_LONG[i]}
                      onClick={() => set('days', toggleDay(draft.days, day, !on))}
                    >
                      {label}
                    </Button>
                  );
                })}
              </div>
              {errors.days ? <span className="hz-field-error">{errors.days}</span> : null}
            </div>
            <Field
              label={tt('times')}
              mono
              value={draft.times}
              onChange={(e) => set('times', e.target.value)}
              placeholder="04:00, 16:00"
              autoComplete="off"
              hint={tt('n24HourFormatUp')}
              error={errors.times}
            />
          </>
        ) : (
          <Field
            label={tt('everyMinutes')}
            mono
            inputMode="numeric"
            value={draft.minutes}
            onChange={(e) => set('minutes', e.target.value)}
            hint={tt('fromMinCountedFrom', { TASK_MIN_INTERVAL_MINUTES })}
            error={errors.minutes}
          />
        )}
      </fieldset>

      <Field
        label={tt('name')}
        value={draft.name}
        onChange={(e) => set('name', e.target.value)}
        placeholder={defaultTaskName(draft, serverName)}
        maxLength={60}
        autoComplete="off"
        hint={tt('leaveEmptyToUse')}
        error={errors.name}
      />
      <Toggle label={tt('active')} checked={draft.enabled} onChange={(on) => set('enabled', on)} />
      <Toggle
        label={tt('alertOnFailure')}
        hint={tt('warnAlertWithPush')}
        checked={draft.notifyOnFailure}
        onChange={(on) => set('notifyOnFailure', on)}
      />

      {formError ? <FormError title={formError} /> : null}
      <div className="hz-dialog-foot">
        {onDelete ? (
          <Button variant="danger" onClick={onDelete}>
            {tt('delete2')}
          </Button>
        ) : null}
        <Button onClick={onClose}>{tt('cancel')}</Button>
        <Button
          variant="primary"
          type="submit"
          icon={stepUp ? 'lock' : undefined}
          disabled={save.isPending || (draft.kind === 'command' && !canCommand)}
        >
          {save.isPending ? tt('saving') : stepUp ? tt('saveWithCode') : tt('save')}
        </Button>
      </div>
    </form>
  );
}

/** Validation errors found right before sending (mutation path). */
class DraftError extends Error {
  readonly errors: TaskDraftErrors;
  constructor(errors: TaskDraftErrors) {
    super('invalid task draft');
    this.errors = errors;
  }
}

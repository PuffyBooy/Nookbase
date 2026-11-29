import { FINANCE_IMAGE_TYPES, GOAL_PRESETS, type GoalView } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ChangeEvent, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, GoalFill } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField, type SelectOption } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  PRESET_LABEL,
  SOURCE_LABEL,
  buildGoal,
  buildGoalUpdate,
  checkGoalImage,
  createGoal,
  deleteGoal,
  deleteGoalImage,
  emptyGoalForm,
  financeGoalsKey,
  financeKey,
  goalErrorText,
  formatMoney,
  goalToForm,
  updateGoal,
  uploadGoalImage,
  useFinanceSources,
  type GoalForm,
  type GoalFormErrors,
  type GoalImageType,
  type GoalSourceKind,
} from '../../lib/finance.js';
import { bumpImageVersion } from './imageVersion.js';

/** Thrown by the image step, so the text can say what went wrong with the picture. */
class ImageStepError extends Error {
  constructor(override readonly cause: unknown) {
    super('image');
  }
}

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  if (err instanceof ImageStepError)
    return isApiError(err.cause, 'step_up_required')
      ? null
      : `Ziel gespeichert, Foto nicht: ${goalErrorText(err.cause, 'image')}`;
  return goalErrorText(err, 'save');
}

const SOURCE_KINDS: readonly GoalSourceKind[] = [
  'manual',
  'firefly_piggy',
  'firefly_account',
  'portfolio',
];

/**
 * Neues Ziel / Ziel bearbeiten: name, amount, picture (built-in or own photo), where the
 * amount comes from, deadline and monthly plan. The photo is checked here (type by magic
 * bytes, 1 MB) and again in the core, then uploaded raw after the goal is saved.
 */
export function GoalDialog({
  goal,
  sourcesOn,
  onClose,
}: {
  goal: GoalView | null;
  /** Which outside sources can feed a goal (set up, or demo data). */
  sourcesOn: { firefly: boolean; ghostfolio: boolean };
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const photoHint = useId();
  const [form, setForm] = useState<GoalForm>(() => (goal ? goalToForm(goal) : emptyGoalForm()));
  const [errors, setErrors] = useState<GoalFormErrors>({});
  const [file, setFile] = useState<{
    blob: Blob;
    name: string;
    type: GoalImageType;
    url: string;
  } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [removeImage, setRemoveImage] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const fireflyOn = sourcesOn.firefly;
  const ghostOn = sourcesOn.ghostfolio;
  const needsSources = form.sourceKind === 'firefly_piggy' || form.sourceKind === 'firefly_account';
  const sources = useFinanceSources(fireflyOn && needsSources);

  const set = <K extends keyof GoalForm>(k: K, v: GoalForm[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
  };

  const save = useMutation({
    mutationFn: async (): Promise<GoalView | null> => {
      let saved: GoalView | null = goal;
      if (goal) {
        const res = buildGoalUpdate(goal, form);
        if (res.body) saved = await updateGoal(goal.id, res.body);
      } else {
        const res = buildGoal(form);
        if (!res.body) return null;
        saved = await createGoal(res.body);
      }
      if (!saved) return null;
      try {
        if (file) {
          saved = await uploadGoalImage(saved.id, file.blob, file.type);
          bumpImageVersion(saved.id);
        } else if (removeImage && saved.hasImage) {
          saved = await deleteGoalImage(saved.id);
          bumpImageVersion(saved.id);
        }
      } catch (e) {
        throw new ImageStepError(e);
      }
      return saved;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: financeKey });
      onClose();
    },
    onError: () => void qc.invalidateQueries({ queryKey: financeGoalsKey }),
  });

  const remove = useMutation({
    mutationFn: () => (goal ? deleteGoal(goal.id) : Promise.resolve()),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: financeKey });
      onClose();
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = goal ? buildGoalUpdate(goal, form) : buildGoal(form);
    setErrors(res.errors);
    if (Object.keys(res.errors).length) return;
    if (goal && !res.body && !file && !(removeImage && goal.hasImage)) {
      onClose();
      return;
    }
    save.mutate();
  }

  async function pick(e: ChangeEvent<HTMLInputElement>): Promise<void> {
    const f = e.target.files?.[0];
    setFileError(null);
    if (!f) return;
    const r = await checkGoalImage(f);
    if (!r.ok) {
      setFileError(r.error);
      setFile(null);
      e.target.value = '';
      return;
    }
    if (file) URL.revokeObjectURL(file.url);
    // Copy the checked bytes into a new Blob with the detected type: the preview
    // never uses the picked File (or its name) directly, only a blob: URL.
    const blob = new Blob([await f.arrayBuffer()], { type: r.type });
    setFile({ blob, name: f.name, type: r.type, url: URL.createObjectURL(blob) });
    setRemoveImage(false);
  }

  const sourceOptions: SelectOption[] = SOURCE_KINDS.map((k) => ({
    value: k,
    label:
      SOURCE_LABEL[k] +
      ((k === 'firefly_piggy' || k === 'firefly_account') && !fireflyOn
        ? ' · Firefly III fehlt'
        : k === 'portfolio' && !ghostOn
          ? ' · Ghostfolio fehlt'
          : ''),
    disabled:
      ((k === 'firefly_piggy' || k === 'firefly_account') && !fireflyOn) ||
      (k === 'portfolio' && !ghostOn),
  }));

  const piggyOptions: SelectOption[] = [
    { value: '', label: sources.isPending ? 'Lade Sparschweine …' : 'Sparschwein wählen' },
    ...(sources.data?.piggyBanks ?? []).map((p) => ({
      value: p.id,
      label: `${p.name} · ${formatMoney(p.currentCents)}${p.targetCents ? ` von ${formatMoney(p.targetCents)}` : ''}`,
    })),
  ];
  const accountOptions: SelectOption[] = [
    { value: '', label: sources.isPending ? 'Lade Konten …' : 'Konto wählen' },
    ...(sources.data?.accounts ?? []).map((a) => ({
      value: a.id,
      label: `${a.name} · ${formatMoney(a.balanceCents)}`,
    })),
  ];

  const err = shownError(save.error);
  const hasImage = !!file || (!!goal?.hasImage && !removeImage);

  return (
    <>
      <Dialog
        open
        onClose={onClose}
        title={goal ? `${goal.name} bearbeiten` : 'Neues Sparziel'}
        className="app-dialog-wide"
        dismissable={false}
      >
        <form
          className="hz-dialog-body hz-form"
          onSubmit={submit}
          noValidate
          data-testid="goal-form"
        >
          <div className="app-fields">
            <Field
              label="Name"
              value={form.name}
              onChange={(e) => set('name', e.target.value)}
              placeholder="Motorrad"
              error={errors.name}
              maxLength={60}
              autoComplete="off"
              data-autofocus=""
            />
            <Field
              label="Zielbetrag €"
              mono
              inputMode="decimal"
              value={form.target}
              onChange={(e) => set('target', e.target.value)}
              placeholder="8.000"
              error={errors.target}
              autoComplete="off"
            />
          </div>

          <PresetPicker
            value={form.preset}
            onChange={(p) => set('preset', p)}
            disabled={hasImage}
          />

          <div className="app-goal-photo-row">
            <label className="hz-btn hz-btn-secondary hz-btn-sm app-file">
              <input
                type="file"
                accept={FINANCE_IMAGE_TYPES.join(',')}
                className="hz-sr"
                onChange={(e) => void pick(e)}
                aria-describedby={photoHint}
              />
              <span>{hasImage ? 'Anderes Foto wählen' : 'Eigenes Foto wählen'}</span>
            </label>
            {hasImage ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  if (file) URL.revokeObjectURL(file.url);
                  setFile(null);
                  setRemoveImage(true);
                }}
              >
                Foto entfernen
              </Button>
            ) : null}
            <span className="hz-field-hint" id={photoHint}>
              {file
                ? `${file.name} · wird beim Speichern hochgeladen`
                : 'PNG, JPEG oder WebP, höchstens 1 MB. Das Foto wird grau gezeigt und füllt sich farbig.'}
            </span>
          </div>
          {fileError ? <FormError title={fileError} /> : null}
          {file ? (
            <div className="app-goal-preview">
              <GoalFill progress={0.5} imageUrl={file.url} label="Vorschau" />
            </div>
          ) : null}

          <div className="app-fields">
            <SelectField
              label="Stand kommt von"
              value={form.sourceKind}
              options={sourceOptions}
              onChange={(e) => set('sourceKind', e.target.value as GoalSourceKind)}
              hint={
                form.sourceKind === 'manual'
                  ? 'Du trägst Einzahlungen hier ein.'
                  : form.sourceKind === 'portfolio'
                    ? 'Der ganze Depotwert aus Ghostfolio zählt.'
                    : 'Der Stand kommt alle 15 Min aus Firefly III.'
              }
            />
            {form.sourceKind === 'manual' ? (
              <Field
                label="Schon gespart €"
                mono
                inputMode="decimal"
                value={form.saved}
                onChange={(e) => set('saved', e.target.value)}
                placeholder="0"
                error={errors.saved}
                autoComplete="off"
              />
            ) : null}
            {form.sourceKind === 'firefly_piggy' ? (
              <SelectField
                label="Sparschwein"
                value={form.piggyBankId}
                options={piggyOptions}
                onChange={(e) => set('piggyBankId', e.target.value)}
                error={errors.piggyBankId}
                hint={
                  sources.data && sources.data.piggyBanks.length === 0
                    ? 'In Firefly III gibt es noch kein Sparschwein.'
                    : undefined
                }
              />
            ) : null}
            {form.sourceKind === 'firefly_account' ? (
              <SelectField
                label="Konto"
                value={form.accountId}
                options={accountOptions}
                onChange={(e) => set('accountId', e.target.value)}
                error={errors.accountId}
              />
            ) : null}
            <Field
              label="Frist (optional)"
              type="date"
              mono
              value={form.deadline}
              onChange={(e) => set('deadline', e.target.value)}
              error={errors.deadline}
              hint="Dann steht da, wie viel pro Monat noch nötig ist."
            />
            <Field
              label="Sparrate pro Monat € (optional)"
              mono
              inputMode="decimal"
              value={form.monthly}
              onChange={(e) => set('monthly', e.target.value)}
              placeholder="250"
              error={errors.monthly}
              hint="Für die Prognose, solange es noch keinen Verlauf gibt."
              autoComplete="off"
            />
          </div>
          {sources.isError && needsSources ? <FormError title={errorText(sources.error)} /> : null}
          {err ? <FormError title={err} /> : null}
          {goal?.sourceError ? (
            <Alert tone="warn" title="Quelle gerade nicht erreichbar">
              Der Stand wird wieder aktuell, sobald Firefly III oder Ghostfolio antwortet.
            </Alert>
          ) : null}
          <div className="hz-dialog-foot">
            {goal ? (
              <Button
                variant="danger"
                size="sm"
                className="app-actions-start"
                onClick={() => setConfirmDelete(true)}
              >
                Ziel löschen
              </Button>
            ) : null}
            <Button onClick={onClose}>Abbrechen</Button>
            <Button type="submit" variant="primary" disabled={save.isPending}>
              {save.isPending ? 'Wird gespeichert …' : goal ? 'Speichern' : 'Ziel anlegen'}
            </Button>
          </div>
        </form>
      </Dialog>
      {confirmDelete && goal ? (
        <ConfirmDialog
          title={`${goal.name} löschen?`}
          action="Löschen"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirmDelete(false)}
        >
          Das Ziel und sein Foto werden gelöscht. Buchungen in Firefly III bleiben unberührt.
        </ConfirmDialog>
      ) : null}
    </>
  );
}

/** Built-in pictures as a radio group (arrow keys move, like any native radio group). */
function PresetPicker({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (p: (typeof GOAL_PRESETS)[number]) => void;
  disabled: boolean;
}): ReactElement {
  const name = useId();
  return (
    <fieldset className="app-presets" disabled={disabled}>
      <legend className="hz-field-label">
        Motiv{disabled ? ' · mit eigenem Foto nicht nötig' : ''}
      </legend>
      <div className="app-presets-grid">
        {GOAL_PRESETS.map((p) => (
          <label
            key={p}
            className={value === p ? 'app-preset app-preset-on' : 'app-preset'}
            data-preset={p}
          >
            <input
              type="radio"
              name={name}
              className="hz-sr"
              value={p}
              checked={value === p}
              onChange={() => onChange(p)}
            />
            <GoalFill
              progress={value === p ? 0.6 : 0}
              preset={p}
              label={PRESET_LABEL[p]}
              decorative
            />
            <span className="app-preset-name">{PRESET_LABEL[p]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

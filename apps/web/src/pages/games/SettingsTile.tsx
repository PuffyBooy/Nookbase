import type { GameSummary } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import {
  gamesKey,
  settingsDraft,
  updateGame,
  validateSettings,
  withoutError,
  type CreateErrors,
  type GameUpdateBody,
  type SettingsDraft,
  type TemplateInfo,
} from '../../lib/games.js';
import { mergeById } from '../../lib/live.js';
import { TemplateFields } from './TemplateFields.js';
import { gameErrorText } from './useGameAction.js';
import { useT } from '../../i18n/dict.js';
import { gameUiDict } from './i18n.js';

/**
 * Basic settings (SPEC 6.3): the same generated form as for "Aufsetzen" (RAM,
 * version, server type …), saved with a restart. First section of the tab
 * "Einstellungen" (M24).
 */
export function SettingsTile({
  game,
  tpl,
  hiddenFields = [],
}: {
  game: GameSummary;
  tpl: TemplateInfo | undefined;
  /** Fields that have their own control under "Spiel-Einstellungen" (each control once). */
  hiddenFields?: readonly string[];
}): ReactElement {
  const t = useT(gameUiDict);
  return (
    <Tile title={t('basics')} icon="cpu" span={2}>
      {tpl ? (
        <SettingsForm key={game.id} game={game} tpl={tpl} hiddenFields={hiddenFields} />
      ) : (
        <p className="app-empty">{t('tplMissing', { id: game.templateId })}</p>
      )}
    </Tile>
  );
}

function SettingsForm({
  game,
  tpl,
  hiddenFields,
}: {
  game: GameSummary;
  tpl: TemplateInfo;
  hiddenFields: readonly string[];
}): ReactElement {
  const t = useT(gameUiDict);
  const qc = useQueryClient();
  const [draft, setDraft] = useState<SettingsDraft>(() => settingsDraft(game, tpl));
  const [errors, setErrors] = useState<CreateErrors>({});
  const formRef = useRef<HTMLFormElement>(null);
  const save = useMutation({
    mutationFn: (body: GameUpdateBody) => updateGame(game.id, body),
    onSuccess: (saved) => {
      qc.setQueryData<GameSummary[]>(gamesKey, (old) => (old ? mergeById(old, [saved]) : old));
      setDraft((d) => ({ ...d, externalAddress: saved.externalAddress }));
    },
  });

  function clear(key: string): void {
    setErrors((e) => withoutError(e, key));
    save.reset();
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = validateSettings(tpl, draft);
    if (!res.ok) {
      setErrors(res.errors);
      requestAnimationFrame(() =>
        formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
      );
      return;
    }
    // Hidden fields are changed under "Spiel-Einstellungen": never send a stale copy.
    const values = res.body.values
      ? Object.fromEntries(
          Object.entries(res.body.values).filter(([k]) => !hiddenFields.includes(k)),
        )
      : undefined;
    save.mutate({ ...res.body, ...(values ? { values } : {}) });
  }

  const fieldErrors: Record<string, string> = {};
  for (const [k, v] of Object.entries(errors)) {
    if (k.startsWith('field:')) fieldErrors[k.slice(6)] = v;
  }

  return (
    <form ref={formRef} className="hz-form" onSubmit={submit} noValidate>
      <TemplateFields
        fields={tpl.fields.filter((f) => !hiddenFields.includes(f.key))}
        draft={draft.fields}
        errors={fieldErrors}
        onChange={(key, value) => {
          setDraft((d) => ({ ...d, fields: { ...d.fields, [key]: value } }));
          clear(`field:${key}`);
        }}
      />
      <div className="app-fields">
        <Field
          label={t('sleepAfterLabel')}
          mono
          inputMode="numeric"
          value={draft.autoStopMinutes}
          onChange={(e) => {
            const v = e.target.value;
            setDraft((d) => ({ ...d, autoStopMinutes: v }));
            clear('autoStopMinutes');
          }}
          hint={t('sleepHint')}
          error={errors.autoStopMinutes}
          autoComplete="off"
        />
        <Field
          label={t('extAddress')}
          mono
          value={draft.externalAddress}
          onChange={(e) => {
            const v = e.target.value;
            setDraft((d) => ({ ...d, externalAddress: v }));
            clear('externalAddress');
          }}
          placeholder="mc.example.org"
          hint={t('extHint')}
          error={errors.externalAddress}
          maxLength={253}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </div>
      {tpl.wake ? (
        <Toggle
          label={t('wake')}
          hint={t('wakeHint')}
          checked={draft.wakeOnConnect}
          onChange={(on) => {
            setDraft((d) => ({ ...d, wakeOnConnect: on }));
            save.reset();
          }}
        />
      ) : null}
      {save.error ? <FormError title={gameErrorText(save.error)} /> : null}
      {save.isSuccess ? (
        <Alert tone="ok" title={t('saved')}>
          {t('restartsWith', { name: game.name })}
        </Alert>
      ) : null}
      <div className="hz-form-actions">
        <Button type="submit" icon="refresh" disabled={save.isPending || game.status === 'busy'}>
          {save.isPending ? t('saving') : t('saveRestart')}
        </Button>
      </div>
    </form>
  );
}

import type { GameSettingView, GameSummary, SettingValue } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Badge, Button, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  draftOf,
  fetchGameSettings,
  gameSettingsKey,
  groupSettings,
  optionLabel,
  parseDraft,
  saveGameSettings,
  type GameSettingsResponse,
  type SettingDraft,
} from '../../lib/gameSettings.js';
import type { TemplateInfo } from '../../lib/games.js';
import { SettingsTile } from './SettingsTile.js';
import { gameErrorText, useGameAction } from './useGameAction.js';

/**
 * M24 tab "Einstellungen": a form generated from template.json settings[]. Each
 * setting says whether it changes at once (RCON) or after a restart; saved values
 * the running game does not use yet are marked, with one restart button.
 */
export function GameSettingsTab({
  game,
  tpl,
}: {
  game: GameSummary;
  tpl: TemplateInfo | undefined;
}): ReactElement {
  const q = useQuery({
    queryKey: gameSettingsKey(game.id),
    queryFn: ({ signal }) => fetchGameSettings(game.id, signal),
  });
  return (
    <div className="hz-grid app-grid">
      <SettingsTile
        game={game}
        tpl={tpl}
        hiddenFields={(q.data?.settings ?? []).flatMap((v) =>
          v.setting.target.kind === 'field' ? [v.setting.target.field] : [],
        )}
      />
      <Tile title="Spiel-Einstellungen" icon="cpu" span={2}>
        {q.isError && !q.data ? <FormError title={errorText(q.error)} /> : null}
        {q.data ? (
          q.data.settings.length === 0 ? (
            <p className="app-empty">
              Die Vorlage {game.templateId} hat noch keine Einstellungen zum Formular.
            </p>
          ) : (
            <SettingsForm key={game.id} game={game} data={q.data} />
          )
        ) : null}
      </Tile>
    </div>
  );
}

function valueKey(v: SettingValue | null): string {
  return v === null ? '' : String(v);
}

function SettingsForm({
  game,
  data,
}: {
  game: GameSummary;
  data: GameSettingsResponse;
}): ReactElement {
  const qc = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, SettingDraft>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const restart = useGameAction();
  const save = useMutation({
    mutationFn: (values: Record<string, SettingValue>) => saveGameSettings(game.id, values),
    onSuccess: (res) => {
      qc.setQueryData(gameSettingsKey(game.id), res.view);
      setDrafts({});
    },
  });

  const draft = (v: GameSettingView): SettingDraft =>
    drafts[v.setting.key] ?? draftOf(v.setting, v.value);
  const set = (key: string, d: SettingDraft): void => {
    setDrafts((x) => ({ ...x, [key]: d }));
    setErrors((e) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== key)));
    save.reset();
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const values: Record<string, SettingValue> = {};
    const errs: Record<string, string> = {};
    for (const v of data.settings) {
      const d = drafts[v.setting.key];
      if (d === undefined) continue;
      const parsed = parseDraft(v.setting, d);
      if (!parsed.ok) errs[v.setting.key] = parsed.error;
      else if (valueKey(parsed.value) !== valueKey(v.value)) values[v.setting.key] = parsed.value;
    }
    setErrors(errs);
    if (Object.keys(errs).length > 0 || Object.keys(values).length === 0) return;
    save.mutate(values);
  }

  const changed = Object.keys(drafts).length > 0;
  const results = save.data?.results ?? [];
  const live = results.filter((r) => r.applied === 'live').length;
  const later = results.length - live;
  const saveError =
    save.error && !isApiError(save.error, 'step_up_required') ? gameErrorText(save.error) : null;

  return (
    <form className="hz-form" onSubmit={submit} noValidate>
      {!data.agentOnline ? (
        <Alert tone="warn" title="Agent offline.">
          Werte lassen sich erst ändern, wenn der Agent von {game.serverName} wieder verbunden ist.
        </Alert>
      ) : null}
      {data.restartNeeded ? (
        <Alert
          tone="warn"
          title="Neustart nötig."
          action={
            <Button
              size="sm"
              icon="refresh"
              disabled={restart.isPending || game.status === 'busy'}
              onClick={() =>
                restart.mutate(
                  { id: game.id, action: 'restart' },
                  {
                    onSuccess: () =>
                      void qc.invalidateQueries({ queryKey: gameSettingsKey(game.id) }),
                  },
                )
              }
            >
              {restart.isPending ? 'Startet neu …' : 'Jetzt neu starten'}
            </Button>
          }
        >
          Gespeicherte Werte wirken erst nach einem Neustart von {game.name}.
        </Alert>
      ) : null}
      {restart.error ? <FormError title={gameErrorText(restart.error)} /> : null}
      {groupSettings(data.settings).map((g) => (
        <div key={g.group} className="app-settings-group">
          <h3 className="hz-label">{g.group}</h3>
          <div className="app-fields">
            {g.items.map((v) => (
              <SettingInput
                key={v.setting.key}
                view={v}
                draft={draft(v)}
                error={errors[v.setting.key]}
                disabled={save.isPending || v.unavailable !== null || !data.agentOnline}
                onChange={(d) => set(v.setting.key, d)}
              />
            ))}
          </div>
        </div>
      ))}
      {saveError ? <FormError title={saveError} /> : null}
      {save.isSuccess && results.length > 0 ? (
        <Alert tone="ok" title="Gespeichert.">
          {live > 0 ? `${live} sofort aktiv. ` : ''}
          {later > 0 ? `${later} wirkt nach Neustart.` : ''}
        </Alert>
      ) : null}
      <div className="hz-form-actions">
        <Button
          type="submit"
          variant="primary"
          disabled={!changed || save.isPending || game.status === 'busy'}
        >
          {save.isPending ? 'Speichert …' : 'Speichern'}
        </Button>
      </div>
    </form>
  );
}

/** Same meaning as LiveBadge, as text (the toggle hint is plain text). */
export function liveText(view: GameSettingView): string {
  if (view.pending) return 'Wartet auf Neustart';
  if (view.setting.live !== 'restart')
    return view.liveNow ? 'Sofort' : 'Sofort bei laufendem Server';
  return 'Wirkt nach Neustart';
}

function LiveBadge({ view }: { view: GameSettingView }): ReactElement {
  if (view.pending) return <Badge tone="warn">wartet auf Neustart</Badge>;
  if (view.setting.live !== 'restart') {
    return view.liveNow ? (
      <Badge tone="ok">sofort</Badge>
    ) : (
      <Badge tone="info">sofort bei laufendem Server</Badge>
    );
  }
  return <Badge>wirkt nach Neustart</Badge>;
}

function SettingInput({
  view,
  draft,
  error,
  disabled,
  onChange,
}: {
  view: GameSettingView;
  draft: SettingDraft;
  error: string | undefined;
  disabled: boolean;
  onChange: (d: SettingDraft) => void;
}): ReactElement {
  const s = view.setting;
  const hint = (
    <>
      <LiveBadge view={view} /> {s.stepUp ? <Badge>mit TOTP</Badge> : null} {s.description}
      {view.unavailable ? ` ${view.unavailable}.` : ''}
    </>
  );
  switch (s.type) {
    case 'boolean':
      return (
        <div className="app-fields-wide">
          <Toggle
            label={s.label}
            hint={`${liveText(view)}${s.stepUp ? ' · mit TOTP' : ''} · ${s.description}${view.unavailable ? ` ${view.unavailable}.` : ''}`}
            checked={draft === true}
            disabled={disabled}
            onChange={(on) => onChange(on)}
          />
        </div>
      );
    case 'select':
      return (
        <SelectField
          label={s.label}
          value={String(draft)}
          options={s.options.map((o) => ({ value: o, label: optionLabel(s, o) }))}
          onChange={(e) => onChange(e.target.value)}
          hint={hint}
          error={error}
          disabled={disabled}
          name={s.key}
        />
      );
    case 'number':
      return (
        <Field
          label={s.label}
          mono
          inputMode="numeric"
          value={String(draft)}
          onChange={(e) => onChange(e.target.value)}
          hint={hint}
          error={error}
          disabled={disabled}
          autoComplete="off"
          name={s.key}
        />
      );
    case 'text':
      return (
        <div className="app-fields-wide">
          <Field
            label={s.label}
            value={String(draft)}
            onChange={(e) => onChange(e.target.value)}
            hint={hint}
            error={error}
            disabled={disabled}
            maxLength={s.maxLength}
            autoComplete="off"
            spellCheck={false}
            name={s.key}
          />
        </div>
      );
  }
}

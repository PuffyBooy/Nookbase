import type { RecipePreview } from '@hz/shared';
import { useMutation } from '@tanstack/react-query';
import { useState, type ChangeEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { TextareaField } from '../../components/TextareaField.js';
import { errorText } from '../../lib/errors.js';
import {
  applyRecipeStep,
  countsText,
  downloadText,
  fetchRecipe,
  previewRecipe,
  ramText,
  recipeTooLarge,
} from '../../lib/recipes.js';

/**
 * Server-Rezept (M24 extra 3): "Rezept exportieren" saves apps, games, tasks, self-heal
 * rules and priorities as YAML, without any secret. "Rezept anwenden" shows the steps
 * first and then runs them one by one, each through the route used by hand.
 */
export function RecipeTile({
  serverId,
  serverName,
}: {
  serverId: string;
  serverName: string;
}): ReactElement {
  const [importing, setImporting] = useState(false);
  const exp = useMutation({
    mutationFn: () => fetchRecipe(serverId),
    onSuccess: (r) => downloadText(r.yaml, r.fileName),
  });
  return (
    <Tile title="Server-Rezept" icon="copy" span={2}>
      <div className="app-stack" data-testid="recipe-tile">
        <p className="app-text">
          Ein Rezept beschreibt Apps, Spiele, Aufgaben und Automatik dieses Servers als YAML-Datei.
          Passwörter und Tokens kommen nicht mit, sie werden auf dem neuen Server neu erzeugt.
        </p>
        {exp.data ? (
          <p className="app-alert-meta" role="status">
            Gespeichert: {exp.data.fileName} ({countsText(exp.data.counts)})
          </p>
        ) : null}
        {exp.error ? <FormError title={errorText(exp.error)} /> : null}
        <div className="app-actions">
          <Button size="sm" disabled={exp.isPending} onClick={() => exp.mutate()}>
            {exp.isPending ? 'Läuft …' : 'Rezept exportieren'}
          </Button>
          <Button size="sm" onClick={() => setImporting(true)}>
            Rezept anwenden …
          </Button>
        </div>
      </div>
      {importing ? (
        <RecipeImportDialog
          serverId={serverId}
          serverName={serverName}
          onClose={() => setImporting(false)}
        />
      ) : null}
    </Tile>
  );
}

type StepState =
  { state: 'wait' } | { state: 'ok'; message: string } | { state: 'fail'; error: string };

const STEP_STATUS = {
  wait: { status: 'off', label: 'OFFEN' },
  ok: { status: 'ok', label: 'OK' },
  fail: { status: 'crit', label: 'FEHLER' },
} as const;

function RecipeImportDialog({
  serverId,
  serverName,
  onClose,
}: {
  serverId: string;
  serverName: string;
  onClose: () => void;
}): ReactElement {
  const [yaml, setYaml] = useState('');
  const [readError, setReadError] = useState<string | null>(null);
  const [steps, setSteps] = useState<Record<number, StepState>>({});
  const [running, setRunning] = useState(false);
  const preview = useMutation({
    mutationFn: () => previewRecipe(serverId, yaml),
    onSuccess: () => setSteps({}),
  });
  const p: RecipePreview | undefined = preview.data;

  const onFile = (e: ChangeEvent<HTMLInputElement>): void => {
    const f = e.target.files?.[0];
    setReadError(null);
    if (!f) return;
    void f.text().then(
      (t) => {
        setYaml(t);
        preview.reset();
      },
      () => setReadError('Datei konnte nicht gelesen werden.'),
    );
  };

  async function runAll(): Promise<void> {
    if (!p) return;
    setRunning(true);
    for (const step of p.steps) {
      if (steps[step.index]?.state === 'ok') continue;
      try {
        const r = await applyRecipeStep(serverId, yaml, step.index);
        setSteps((s) => ({ ...s, [step.index]: { state: 'ok', message: r.message } }));
      } catch (err) {
        setSteps((s) => ({ ...s, [step.index]: { state: 'fail', error: errorText(err) } }));
        // Later steps may depend on this one (a template before its app): stop here.
        break;
      }
    }
    setRunning(false);
  }

  const done = p
    ? p.steps.length > 0 && p.steps.every((s) => steps[s.index]?.state === 'ok')
    : false;
  const tooLarge = recipeTooLarge(yaml);

  return (
    <Dialog open onClose={onClose} title={`Rezept auf ${serverName} anwenden`} dismissable={false}>
      <div className="hz-dialog-body app-stack" data-testid="recipe-import">
        {!p ? (
          <>
            <label className="hz-field">
              <span className="hz-field-label">Datei wählen</span>
              <input
                className="hz-input"
                type="file"
                accept=".yaml,.yml,application/yaml,text/yaml"
                onChange={onFile}
              />
            </label>
            <TextareaField
              label="oder YAML einfügen"
              rows={10}
              spellCheck={false}
              value={yaml}
              onChange={(e) => {
                setYaml(e.target.value);
                preview.reset();
              }}
              error={tooLarge ? 'Das Rezept ist zu groß.' : readError}
            />
            {preview.error ? <FormError title={errorText(preview.error)} /> : null}
          </>
        ) : (
          <>
            <p className="app-text">
              Von {p.sourceName}, {ramText(p)}.
            </p>
            {!p.arch.ok ? (
              <Alert
                tone="warn"
                title={`Andere Architektur: ${p.arch.source ?? '?'} auf ${p.arch.target ?? '?'}. Nicht jedes Image läuft dort.`}
              />
            ) : null}
            {p.ramFreeMb != null && p.ramNeedMb > p.ramFreeMb ? (
              <Alert
                tone="warn"
                title="Der Server hat weniger freien RAM als das Rezept braucht."
              />
            ) : null}
            {p.stacks.length ? (
              <p className="app-alert-meta">
                Stacks werden nicht mit angelegt: {p.stacks.join(', ')}
              </p>
            ) : null}
            {p.steps.length === 0 ? (
              <p className="app-empty">Das Rezept enthält nichts zum Anlegen.</p>
            ) : null}
            <ol className="app-recipe-steps" aria-label="Schritte">
              {p.steps.map((st) => {
                const s = steps[st.index] ?? { state: 'wait' as const };
                const dot = STEP_STATUS[s.state];
                return (
                  <li key={st.index} className="hz-row" data-testid="recipe-step">
                    <div className="hz-row-main">
                      <span className="hz-row-name">{st.title}</span>
                      <span className="hz-row-sub">
                        {[...st.notes, ...st.problems].join(' · ')}
                        {s.state === 'ok' ? ` ${s.message}` : ''}
                        {s.state === 'fail' ? ` ${s.error}` : ''}
                      </span>
                    </div>
                    <div className="hz-row-meta">
                      <StatusDot status={dot.status} label={dot.label} pulse={false} />
                    </div>
                  </li>
                );
              })}
            </ol>
          </>
        )}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} disabled={running} data-autofocus="">
            {done ? 'Fertig' : 'Schließen'}
          </Button>
          {!p ? (
            <Button
              variant="primary"
              disabled={!yaml.trim() || tooLarge || preview.isPending}
              onClick={() => preview.mutate()}
            >
              {preview.isPending ? 'Prüfe …' : 'Vorschau'}
            </Button>
          ) : !done && p.steps.length > 0 ? (
            <Button variant="primary" disabled={running} onClick={() => void runAll()}>
              {running ? 'Läuft …' : 'Schritte ausführen'}
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}

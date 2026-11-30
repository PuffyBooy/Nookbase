import { ruleRamGb, type CatalogEntry } from '@hz/shared';
import { useMutation } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Button, Tile, cx } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { ramAdvice } from '../../lib/gamePlus.js';
import { parseNumber, type TemplateInfo } from '../../lib/games.js';
import { CatalogArt, runsOnText } from './CatalogGrid.js';

type Preset = CatalogEntry['presets'][number];

/** The RAM choices of the template (MEMORY select), e.g. ["4G", "6G", "8G"]. */
export function ramOptions(tpl: Pick<TemplateInfo, 'fields'>): string[] {
  const f = tpl.fields.find((x) => x.key === 'MEMORY');
  return f?.type === 'select' ? f.options : [];
}

/**
 * M27 game page (Nitrado-like): pick a profile, check the RAM advice, order.
 * "Bestellen" submits the full form below, so validation, ports and the
 * Azure order stay one path.
 */
export function QuickOrderTile({
  entry,
  tpl,
  presetId,
  ram,
  aiOn,
  pending,
  blocked = false,
  onPreset,
  onRam,
  onOrder,
}: {
  entry: CatalogEntry;
  tpl: TemplateInfo;
  presetId: string | null;
  /** Current MEMORY value of the form ("6G"), null without RAM field. */
  ram: string | null;
  aiOn: boolean;
  pending: boolean;
  /** Azure order not confirmed yet (the confirmation sits in the form below). */
  blocked?: boolean;
  onPreset: (p: Preset | null) => void;
  onRam: (value: string) => void;
  onOrder: () => void;
}): ReactElement {
  const [players, setPlayers] = useState(String(entry.players));
  const [mods, setMods] = useState('0');
  const options = ramOptions(tpl);
  const p = parseNumber(players);
  const m = parseNumber(mods);
  const inputsOk = Number.isInteger(p) && p >= 1 && p <= 200 && Number.isInteger(m) && m >= 0;
  const rule = inputsOk
    ? ruleRamGb({
        recommendedGb: entry.ramRecommendedGb,
        typicalPlayers: entry.players,
        players: p,
        mods: Math.min(m, 500),
        options,
      })
    : null;
  const ai = useMutation({
    mutationFn: () =>
      ramAdvice({ templateId: entry.id, players: p, mods: Math.min(m, 500), useAi: true }),
    onSuccess: (r) => {
      if (options.includes(`${r.ramGb}G`)) onRam(`${r.ramGb}G`);
    },
  });
  const runs = runsOnText(entry);
  const suggested = rule && options.includes(`${rule.ramGb}G`) ? `${rule.ramGb}G` : null;

  return (
    <Tile title={entry.name} icon="gamepad" span={4} count={`${entry.players} Spieler`}>
      <div className="app-order" data-testid="quick-order">
        <div className="app-order-head">
          <CatalogArt id={entry.id} name={entry.name} />
          <div className="app-stack">
            <p className="app-text">{entry.summary}</p>
            <p className={runs.fits ? 'app-text' : 'app-order-warn'}>
              {`Empfohlen ${entry.ramRecommendedGb} GB RAM · ${runs.text}`}
            </p>
          </div>
        </div>

        {entry.presets.length ? (
          <div className="app-profiles" role="radiogroup" aria-label="Profil">
            {entry.presets.map((x) => (
              <button
                key={x.id}
                type="button"
                role="radio"
                aria-checked={presetId === x.id}
                className={cx('app-profile', presetId === x.id && 'app-profile-on')}
                onClick={() => onPreset(presetId === x.id ? null : x)}
              >
                <span className="app-profile-name">{x.name}</span>
                <span className="app-profile-text">{x.description}</span>
                <span className="app-profile-meta">
                  {[x.ramGb ? `${x.ramGb} GB RAM` : null, x.backupText].filter(Boolean).join(' · ')}
                </span>
              </button>
            ))}
          </div>
        ) : null}

        {options.length ? (
          <fieldset className="app-fieldset">
            <legend className="hz-label">Arbeitsspeicher</legend>
            <div className="app-form-row">
              <Field
                label="Spieler gleichzeitig"
                mono
                inputMode="numeric"
                value={players}
                onChange={(e) => setPlayers(e.target.value)}
                autoComplete="off"
              />
              <Field
                label="Anzahl Mods"
                mono
                inputMode="numeric"
                value={mods}
                onChange={(e) => setMods(e.target.value)}
                hint="0 für ein Spiel ohne Mods"
                autoComplete="off"
              />
            </div>
            <p className="app-text" data-testid="ram-advice">
              {rule ? rule.text : 'Spieler 1–200 und Mods ab 0 eingeben.'}
              {ram ? ` Gewählt: ${ram.slice(0, -1)} GB.` : ''}
            </p>
            {ai.data ? (
              <p className="app-text" data-testid="ram-ai">
                {ai.data.text}
              </p>
            ) : null}
            {ai.error ? <FormError title={errorText(ai.error)} /> : null}
            <div className="app-actions">
              <Button
                size="sm"
                disabled={!suggested || suggested === ram}
                onClick={() => suggested && onRam(suggested)}
              >
                Vorschlag übernehmen
              </Button>
              {aiOn ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!inputsOk || ai.isPending}
                  onClick={() => ai.mutate()}
                >
                  {ai.isPending ? 'KI rechnet …' : 'KI fragen (optional)'}
                </Button>
              ) : null}
            </div>
          </fieldset>
        ) : null}

        <div className="hz-form-actions">
          <span className="app-foot-text">
            {blocked
              ? 'Neuer Azure-Server: unten Größe und Kosten bestätigen, dann bestellen.'
              : 'Alle Werte stehen unten und lassen sich vor dem Bestellen ändern.'}
          </span>
          <Button variant="primary" icon="play" disabled={pending || blocked} onClick={onOrder}>
            {pending ? 'Wird bestellt …' : 'Bestellen'}
          </Button>
        </div>
      </div>
    </Tile>
  );
}

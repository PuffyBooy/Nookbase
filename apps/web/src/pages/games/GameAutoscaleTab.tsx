import {
  AUTOSCALE_BLOCK_TEXT,
  autoscaleRuleSchema,
  type AutoscaleResponse,
  type AutoscaleRule,
  type GameSummary,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { autoscaleKey, fetchAutoscale, saveAutoscale } from '../../lib/gamePlus.js';

const POSITION_TEXT = {
  small: 'Läuft auf dem normalen Server.',
  big: 'Läuft auf dem großen Server.',
  other: 'Läuft auf keinem der beiden Server: die Regel wartet.',
} as const;

interface Draft {
  enabled: boolean;
  upPlayers: string;
  upTpsBelow: string;
  upMinutes: string;
  downPlayersBelow: string;
  downMinutes: string;
  bigServerId: string;
  smallServerId: string;
  moveWhen: 'empty' | 'time';
  moveTime: string;
  announce: boolean;
}

function draftOf(r: AutoscaleRule | null, game: GameSummary, big: string): Draft {
  return {
    enabled: r?.enabled ?? true,
    upPlayers: r ? (r.upPlayers === null ? '' : String(r.upPlayers)) : '5',
    upTpsBelow: r ? (r.upTpsBelow === null ? '' : String(r.upTpsBelow)) : '15',
    upMinutes: String(r?.upMinutes ?? 5),
    downPlayersBelow: String(r?.downPlayersBelow ?? 2),
    downMinutes: String(r?.downMinutes ?? 30),
    bigServerId: r?.bigServerId ?? big,
    smallServerId: r?.smallServerId ?? game.serverId,
    moveWhen: r?.moveWhen ?? 'empty',
    moveTime: r?.moveTime ?? '04:00',
    announce: r?.announce ?? true,
  };
}

const num = (s: string): number | null => (s.trim() === '' ? null : Number(s.replace(',', '.')));

/** Draft to rule; the zod schema gives the German messages. */
export function ruleOf(d: Draft): { ok: true; rule: AutoscaleRule } | { ok: false; error: string } {
  const res = autoscaleRuleSchema.safeParse({
    enabled: d.enabled,
    upPlayers: num(d.upPlayers),
    upTpsBelow: num(d.upTpsBelow),
    upMinutes: num(d.upMinutes),
    downPlayersBelow: num(d.downPlayersBelow),
    downMinutes: num(d.downMinutes),
    bigServerId: d.bigServerId,
    smallServerId: d.smallServerId,
    moveWhen: d.moveWhen,
    moveTime: d.moveWhen === 'time' ? d.moveTime : null,
    announce: d.announce,
  });
  if (res.success) return { ok: true, rule: res.data };
  const issue = res.error.issues[0];
  const where = issue?.path.join('.') ?? '';
  return {
    ok: false,
    error: issue?.code === 'custom' ? issue.message : `Wert prüfen: ${where || 'Regel'}.`,
  };
}

/**
 * M27 auto scaling: move to a bigger Azure machine when many play or the TPS drop,
 * back when it is quiet. Never over budget, never without confirmed prices and
 * only when nobody plays (or at the set time, announced first).
 */
export function GameAutoscaleTab({ game }: { game: GameSummary }): ReactElement {
  const q = useQuery({
    queryKey: autoscaleKey(game.id),
    queryFn: ({ signal }) => fetchAutoscale(game.id, signal),
  });
  if (q.isError && !q.data) return <FormError title={errorText(q.error)} />;
  if (!q.data) return <div className="hz-grid app-grid" />;
  return <AutoscaleForm key={JSON.stringify(q.data.rule)} game={game} data={q.data} />;
}

function AutoscaleForm({
  game,
  data,
}: {
  game: GameSummary;
  data: AutoscaleResponse;
}): ReactElement {
  const qc = useQueryClient();
  const servers = useServers();
  const [draft, setDraft] = useState<Draft>(() =>
    draftOf(data.rule, game, data.machines[0]?.serverId ?? ''),
  );
  const [invalid, setInvalid] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (rule: AutoscaleRule | null) => saveAutoscale(game.id, rule),
    onSuccess: (res) => qc.setQueryData(autoscaleKey(game.id), res),
  });
  const set = <K extends keyof Draft>(k: K, v: Draft[K]): void => {
    setDraft((d) => ({ ...d, [k]: v }));
    setInvalid(null);
  };
  function submit(e: FormEvent): void {
    e.preventDefault();
    const r = ruleOf(draft);
    if (!r.ok) {
      setInvalid(r.error);
      return;
    }
    save.mutate(r.rule);
  }
  const st = data.state;
  const noMachine = data.machines.length === 0;

  return (
    <div className="hz-grid app-grid">
      <Tile title="Auto-Skalierung" icon="cloud" span={4}>
        <div className="app-stack" data-testid="autoscale">
          {data.rule ? (
            <p className="app-text" data-testid="autoscale-state">
              {[
                POSITION_TEXT[st.position],
                st.pending === 'up'
                  ? `Umzug nach oben fällig${st.since ? ` seit ${formatWhen(new Date(st.since))}` : ''}.`
                  : st.pending === 'down'
                    ? `Zurück fällig${st.since ? ` seit ${formatWhen(new Date(st.since))}` : ''}.`
                    : null,
                st.blocked ? AUTOSCALE_BLOCK_TEXT[st.blocked] : null,
                st.lastText && st.lastMoveAt
                  ? `Zuletzt ${formatWhen(new Date(st.lastMoveAt))}: ${st.lastText}`
                  : null,
              ]
                .filter(Boolean)
                .join(' ')}
            </p>
          ) : (
            <p className="app-text">
              Viele Spieler oder niedrige TPS: der Server zieht auf eine größere Azure-Maschine um,
              mit Backup vorher. Die Adresse für Freunde bleibt über das Relay gleich. Nie über dem
              Budget und nie ohne bestätigte Preise.
            </p>
          )}
          {noMachine ? (
            <Alert tone="info" title="Noch keine Azure-Maschine.">
              Unter Cloud eine Maschine bestellen, dann hier als großen Server wählen.
            </Alert>
          ) : (
            <form className="hz-form" onSubmit={submit} noValidate>
              <Toggle
                label="Regel eingeschaltet"
                checked={draft.enabled}
                onChange={(on) => set('enabled', on)}
              />
              <div className="app-form-row">
                <SelectField
                  label="Großer Server (Azure)"
                  value={draft.bigServerId}
                  onChange={(e) => set('bigServerId', e.target.value)}
                  options={data.machines.map((m) => ({
                    value: m.serverId,
                    label: `${m.name} · ${m.size}`,
                  }))}
                />
                <SelectField
                  label="Normaler Server"
                  value={draft.smallServerId}
                  onChange={(e) => set('smallServerId', e.target.value)}
                  options={(servers.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
                />
              </div>
              <div className="app-form-row">
                <Field
                  label="Hoch ab … Spielern"
                  mono
                  inputMode="numeric"
                  value={draft.upPlayers}
                  hint="Leer: keine Spieler-Regel"
                  onChange={(e) => set('upPlayers', e.target.value)}
                />
                <Field
                  label="oder TPS unter"
                  mono
                  inputMode="decimal"
                  value={draft.upTpsBelow}
                  hint="Leer: keine TPS-Regel"
                  onChange={(e) => set('upTpsBelow', e.target.value)}
                />
                <Field
                  label="für … Minuten"
                  mono
                  inputMode="numeric"
                  value={draft.upMinutes}
                  onChange={(e) => set('upMinutes', e.target.value)}
                />
              </div>
              <div className="app-form-row">
                <Field
                  label="Zurück unter … Spielern"
                  mono
                  inputMode="numeric"
                  value={draft.downPlayersBelow}
                  onChange={(e) => set('downPlayersBelow', e.target.value)}
                />
                <Field
                  label="für … Minuten"
                  mono
                  inputMode="numeric"
                  value={draft.downMinutes}
                  onChange={(e) => set('downMinutes', e.target.value)}
                />
              </div>
              <div className="app-form-row">
                <SelectField
                  label="Umziehen"
                  value={draft.moveWhen}
                  onChange={(e) => set('moveWhen', e.target.value === 'time' ? 'time' : 'empty')}
                  options={[
                    { value: 'empty', label: 'nur wenn niemand spielt' },
                    { value: 'time', label: 'auch zur festen Uhrzeit' },
                  ]}
                />
                {draft.moveWhen === 'time' ? (
                  <Field
                    label="Uhrzeit"
                    mono
                    value={draft.moveTime}
                    placeholder="04:00"
                    hint="Spieler werden vorher angekündigt."
                    onChange={(e) => set('moveTime', e.target.value)}
                  />
                ) : null}
              </div>
              <Toggle
                label="Vorher ankündigen"
                hint="Im Spiel-Chat und auf Discord, wenn eingerichtet."
                checked={draft.announce}
                onChange={(on) => set('announce', on)}
              />
              {invalid ? <FormError title={invalid} /> : null}
              {save.error ? <FormError title={errorText(save.error)} /> : null}
              <div className="hz-form-actions">
                {data.rule ? (
                  <Button disabled={save.isPending} onClick={() => save.mutate(null)}>
                    Regel löschen
                  </Button>
                ) : null}
                <Button variant="primary" type="submit" disabled={save.isPending}>
                  {save.isPending ? 'Wird gespeichert …' : 'Regel speichern'}
                </Button>
              </div>
            </form>
          )}
        </div>
      </Tile>
    </div>
  );
}

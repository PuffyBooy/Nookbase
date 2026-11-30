import type { CloudMachine, CloudMachineUpdateRequest, GameSummary } from '@hz/shared';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, ServiceRow, Tile, Toggle } from '@hz/ui';
import {
  formatEur,
  formatEurHour,
  formatEurMonth,
  idleMinutesError,
  isTransitional,
  machineStateText,
  machineStatus,
  providerLabel,
  regionLabel,
  shortSize,
  sizeSpec,
} from '../../lib/cloud.js';
import { formatNumber, plural } from '../../lib/format.js';
import { parseNumber } from '../../lib/games.js';
import { autoOffText, BILLED_WHILE_OFF_TEXT, offAtError } from '../../lib/cloud-providers.js';
import { AutoOffFields } from './AutoOffFields.js';

export type MachineAction = 'start' | 'stop' | 'delete';

export interface MachinesTileProps {
  machines: readonly CloudMachine[];
  games: readonly Pick<GameSummary, 'id' | 'name'>[] | undefined;
  /** Highlighted machine (just ordered). */
  focusId?: string | null | undefined;
  /** Machine with a running action. */
  pendingId?: string | null | undefined;
  rowError?: { id: string; text: string } | null | undefined;
  onAction: (m: CloudMachine, action: MachineAction) => void;
  onIdle: (m: CloudMachine, minutes: number) => void;
  /** M33: auto-off and deletion protection (switching it off asks for a code). */
  onUpdate?: ((m: CloudMachine, body: CloudMachineUpdateRequest) => void) | undefined;
}

/** "Läuft", "Wird eingerichtet" … with shape and short tag (ServiceRow), costs and games. */
export function MachinesTile({
  machines,
  games,
  focusId,
  pendingId,
  rowError,
  onAction,
  onIdle,
  onUpdate,
}: MachinesTileProps): ReactElement {
  const running = machines.filter((m) => m.state === 'running').length;
  return (
    <Tile
      title="Cloud-Server"
      icon="cloud"
      count={`${running} von ${machines.length} laufen`}
      span={4}
      flush
      footer={
        <span className="app-foot-text">
          Kosten sind Schätzungen · Löschen braucht einen Code und den Namen
        </span>
      }
    >
      {machines.length === 0 ? (
        <p className="app-empty app-pad">
          Noch kein Cloud-Server. Bestell einen unten oder beim Anlegen eines Gameservers mit dem
          Ziel „Neuer Azure-Server“.
        </p>
      ) : (
        machines.map((m) => (
          <MachineRow
            key={m.id}
            machine={m}
            games={games}
            focused={focusId === m.id}
            pending={pendingId === m.id}
            disabled={pendingId != null}
            error={rowError?.id === m.id ? rowError.text : null}
            onAction={(a) => onAction(m, a)}
            onIdle={(n) => onIdle(m, n)}
            {...(onUpdate ? { onUpdate: (b: CloudMachineUpdateRequest) => onUpdate(m, b) } : {})}
          />
        ))
      )}
    </Tile>
  );
}

export interface MachineRowProps {
  machine: CloudMachine;
  games: readonly Pick<GameSummary, 'id' | 'name'>[] | undefined;
  focused?: boolean;
  pending?: boolean;
  disabled?: boolean;
  error?: string | null;
  onAction: (action: MachineAction) => void;
  onIdle: (minutes: number) => void;
  onUpdate?: ((body: CloudMachineUpdateRequest) => void) | undefined;
}

export function MachineRow({
  machine: m,
  games,
  focused,
  pending,
  disabled,
  error,
  onAction,
  onIdle,
  onUpdate,
}: MachineRowProps): ReactElement {
  const busy = isTransitional(m.state);
  const off = disabled || pending || busy;
  const linked = m.gameIds.map((id) => ({
    id,
    name: games?.find((g) => g.id === id)?.name ?? id,
  }));
  const hasGames = m.gameIds.length > 0;

  return (
    <div
      className="app-machine"
      data-testid="cloud-machine"
      data-focused={focused ? '' : undefined}
      aria-busy={busy || undefined}
    >
      <ServiceRow
        name={m.name}
        host={[
          ...(m.provider === 'azure' ? [] : [providerLabel(m.provider)]),
          shortSize(m.size),
          sizeSpec(m),
          regionLabel(m.region),
        ].join(' · ')}
        status={machineStatus(m.state)}
        meta={<span className="app-machine-state">{machineStateText(m)}</span>}
        actions={
          <span className="app-guest-actions">
            {m.state === 'deallocated' || m.state === 'failed' ? (
              <Button
                size="sm"
                icon="play"
                disabled={off || (m.state === 'failed' && m.serverId === null)}
                onClick={() => onAction('start')}
              >
                Starten
              </Button>
            ) : null}
            {m.state === 'running' ? (
              <Button size="sm" icon="stop" disabled={off} onClick={() => onAction('stop')}>
                Schlafen legen
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              disabled={off || hasGames || m.protected || m.state === 'deleting'}
              title={
                m.protected
                  ? 'Löschschutz ist an'
                  : hasGames
                    ? 'Erst die Gameserver darauf löschen'
                    : 'Löschen'
              }
              onClick={() => onAction('delete')}
            >
              Löschen
            </Button>
          </span>
        }
      />
      <div className="app-machine-body">
        <dl className="app-kv">
          <dt>Öffentliche IP</dt>
          <dd>{m.publicIp ?? (m.state === 'creating' ? 'wird vergeben' : 'keine')}</dd>
          <dt>Kosten</dt>
          <dd>
            läuft {formatEurHour(m.cost.runningEurPerHour)} · schläft{' '}
            {formatEurMonth(m.cost.sleepingEurPerMonth)}
          </dd>
          <dt>Diesen Monat</dt>
          <dd>
            {formatNumber(m.monthHours)} h · {formatEur(m.monthEur)}
          </dd>
          <dt>Ausschalten</dt>
          <dd>{autoOffText(m.autoOff)}</dd>
          <dt>Löschschutz</dt>
          <dd>{m.protected ? 'an' : 'aus'}</dd>
          <dt>Gameserver</dt>
          <dd>
            {linked.length
              ? linked.map((g, i) => (
                  <span key={g.id}>
                    {i ? ', ' : ''}
                    <Link to={`/games/${encodeURIComponent(g.id)}`}>{g.name}</Link>
                  </span>
                ))
              : m.pendingGameName
                ? `${m.pendingGameName} (wird angelegt, sobald der Server bereit ist)`
                : 'keine'}
          </dd>
        </dl>
        {m.billedWhileOff ? <p className="app-foot-text">{BILLED_WHILE_OFF_TEXT}</p> : null}
        {m.budgetExempt ? (
          <p className="app-foot-text">
            Über dem Budget mit Code gestartet: die harte Grenze lässt ihn diesen Monat laufen.
          </p>
        ) : null}
        <IdleForm machine={m} disabled={off} onSave={onIdle} />
        {onUpdate ? (
          <>
            <Toggle
              label="Löschschutz"
              hint={
                m.protected
                  ? 'Ausschalten braucht einen Code.'
                  : 'An: der Server lässt sich nicht löschen.'
              }
              checked={m.protected}
              disabled={disabled || pending || m.state === 'deleting'}
              onChange={(v) => onUpdate({ protected: v })}
            />
            <AutoOffForm machine={m} disabled={off} onSave={onUpdate} />
          </>
        ) : null}
        {m.protected && m.state !== 'deleting' ? (
          <p className="app-foot-text">Löschen geht erst ohne Löschschutz.</p>
        ) : null}
        {hasGames && m.state !== 'deleting' ? (
          <p className="app-foot-text">
            Löschen geht erst ohne Gameserver (
            {plural(m.gameIds.length, 'Gameserver', 'Gameserver')} darauf).
          </p>
        ) : null}
      </div>
      {m.error ? (
        <div className="app-ctr-error">
          <Alert tone="crit" title={`${m.name}: ${m.error}`}>
            {m.state === 'failed'
              ? `Details im Log des Core. Löschen räumt alles bei ${providerLabel(m.provider)} weg.`
              : undefined}
          </Alert>
        </div>
      ) : null}
      {error ? (
        <div className="app-ctr-error">
          <Alert tone="crit" title={`${m.name}: ${error}`} />
        </div>
      ) : null}
    </div>
  );
}

function IdleForm({
  machine: m,
  disabled,
  onSave,
}: {
  machine: CloudMachine;
  disabled: boolean;
  onSave: (minutes: number) => void;
}): ReactElement {
  const [value, setValue] = useState(String(m.idleMinutes));
  const [err, setErr] = useState<string | null>(null);
  const dirty = value.trim() !== String(m.idleMinutes);

  function submit(e: FormEvent): void {
    e.preventDefault();
    const e1 = idleMinutesError(value);
    setErr(e1);
    if (e1 || !dirty) return;
    onSave(parseNumber(value));
  }

  return (
    <form className="app-inline-field" onSubmit={submit} noValidate>
      <label className="hz-field-label" htmlFor={`idle-${m.id}`}>
        Schlafen nach … Min ohne Spiel
      </label>
      <input
        id={`idle-${m.id}`}
        className="hz-input hz-input-mono app-machine-idle"
        inputMode="numeric"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setErr(null);
        }}
        aria-invalid={err ? true : undefined}
        autoComplete="off"
      />
      <Button size="sm" type="submit" disabled={disabled || !dirty}>
        Speichern
      </Button>
      {err ? <span className="hz-field-error">{err}</span> : null}
    </form>
  );
}

function AutoOffForm({
  machine: m,
  disabled,
  onSave,
}: {
  machine: CloudMachine;
  disabled: boolean;
  onSave: (body: CloudMachineUpdateRequest) => void;
}): ReactElement {
  const [offAt, setOffAt] = useState(m.autoOff.offAt ?? '');
  const [offDays, setOffDays] = useState<number[]>([...m.autoOff.offDays]);
  const [err, setErr] = useState<string | null>(null);
  const dirty =
    offAt.trim() !== (m.autoOff.offAt ?? '') || offDays.join(',') !== m.autoOff.offDays.join(',');

  function submit(e: FormEvent): void {
    e.preventDefault();
    const e1 = offAtError(offAt);
    setErr(e1);
    if (e1 || !dirty) return;
    onSave({ offAt: offAt.trim() || null, offDays });
  }

  return (
    <form className="app-stack" onSubmit={submit} noValidate data-testid="cloud-auto-off">
      <AutoOffFields
        offAt={offAt}
        offDays={offDays}
        error={err}
        disabled={disabled}
        onChange={(v) => {
          if (v.offAt !== undefined) setOffAt(v.offAt);
          if (v.offDays !== undefined) setOffDays(v.offDays);
          setErr(null);
        }}
      />
      <div className="hz-form-actions">
        <Button size="sm" type="submit" disabled={disabled || !dirty}>
          Ausschalten speichern
        </Button>
      </div>
    </form>
  );
}

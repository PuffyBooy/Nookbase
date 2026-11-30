import type { SwitchbotCommand, SwitchbotDevice, SwitchbotEvent, SwitchbotState } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import {
  commandLabel,
  deviceStatus,
  deviceSummary,
  eventStatus,
  eventTitle,
  fetchSwitchbot,
  fetchSwitchbotEvents,
  lockLabel,
  refKey,
  sendSwitchbotCommand,
  switchbotErrorText,
  switchbotEventsKey,
  switchbotKey,
} from '../../lib/switchbot.js';
import { SwitchbotSettingsTile } from './SwitchbotSettingsTile.js';

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/**
 * /switchbot (module switchbot): the locks on top (Zusperren directly, Aufsperren with
 * confirm and code), then the other devices with their fixed commands, the history and
 * the settings (token and secret, HA locks, the lock of the guest door link).
 */
export function SwitchbotPage(): ReactElement | null {
  const state = useQuery({
    queryKey: switchbotKey,
    queryFn: ({ signal }) => fetchSwitchbot(signal),
    refetchInterval: 15_000,
  });
  const events = useQuery({
    queryKey: switchbotEventsKey,
    queryFn: ({ signal }) => fetchSwitchbotEvents(signal),
    refetchInterval: 30_000,
  });
  const [unlock, setUnlock] = useState<SwitchbotDevice | null>(null);

  if (state.isError && !state.data) return <FormError title={errorText(state.error)} />;
  const s = state.data;
  if (!s) return null;
  const locks = s.devices.filter((d) => d.kind === 'lock');
  const others = s.devices.filter((d) => d.kind !== 'lock');
  const empty = s.cloud === 'not_configured' && s.devices.length === 0;

  return (
    <>
      <div className="hz-grid app-grid" data-testid="switchbot">
        <StatusAlerts state={s} />
        {locks.map((d) => (
          <LockTile key={refKey(d)} device={d} onUnlock={() => setUnlock(d)} />
        ))}
        {others.length > 0 ? <DevicesTile devices={others} /> : null}
        {!empty ? (
          <HistoryTile
            events={events.data}
            error={events.isError ? errorText(events.error) : null}
          />
        ) : null}
        <SwitchbotSettingsTile state={s} guideOpen={empty} />
      </div>
      {unlock ? <UnlockDialog device={unlock} onClose={() => setUnlock(null)} /> : null}
    </>
  );
}

function StatusAlerts({ state: s }: { state: SwitchbotState }): ReactElement | null {
  const items: ReactElement[] = [];
  if (s.cloud === 'error' && s.error) {
    items.push(
      <Alert key="cloud" tone="warn" title={`SwitchBot-Cloud: ${switchbotErrorText(s.error)}.`}>
        {s.error === 'unauthorized'
          ? 'Token und Secret in der SwitchBot-App neu holen und unten eintragen.'
          : 'Die Zentrale versucht es regelmäßig wieder.'}
      </Alert>,
    );
  }
  if (s.haOff) {
    items.push(
      <Alert key="ha" tone="warn" title="Home Assistant ist nicht verbunden.">
        Die Schlösser aus Home Assistant sind gerade nicht erreichbar.{' '}
        <Link to="/settings#ha">Einstellungen → Home Assistant</Link>
      </Alert>,
    );
  }
  if (items.length === 0) return null;
  return <div className="hz-span-4 app-stack">{items}</div>;
}

function LockTile({
  device: d,
  onUnlock,
}: {
  device: SwitchbotDevice;
  onUnlock: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const lock = useMutation({
    mutationFn: () => sendSwitchbotCommand(d, 'lock'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: switchbotKey });
      void qc.invalidateQueries({ queryKey: switchbotEventsKey });
    },
  });
  const err = shownError(lock.error);
  return (
    <Tile span={2} title={d.name} icon="lock" status={deviceStatus(d)} statusLabel={lockLabel(d)}>
      <div className="app-stack" data-testid="switchbot-lock">
        <dl className="app-kv">
          <dt>Zustand</dt>
          <dd>{deviceSummary(d) || '—'}</dd>
          <dt>Über</dt>
          <dd>{d.source === 'ha' ? 'Home Assistant' : `SwitchBot-Cloud · ${d.type}`}</dd>
          {d.guestLock ? (
            <>
              <dt>Gast-Link</dt>
              <dd>sperrt auch dieses Schloss auf</dd>
            </>
          ) : null}
        </dl>
        <p className="app-text">
          Aufsperren braucht eine Bestätigung und den Code aus der Authenticator-App. Bei jedem
          Aufsperren kommt ein Push, auch wenn es am Schloss oder in der App passiert.
        </p>
        {err ? <FormError title={err} /> : null}
        <div className="hz-form-actions">
          <Button
            icon="lock"
            disabled={!d.online || lock.isPending}
            onClick={() => lock.mutate()}
            data-testid="switchbot-lock-btn"
          >
            {lock.isPending ? 'Läuft …' : 'Zusperren'}
          </Button>
          <Button
            icon="door"
            disabled={!d.online}
            onClick={onUnlock}
            data-testid="switchbot-unlock-btn"
          >
            Aufsperren
          </Button>
        </div>
      </div>
    </Tile>
  );
}

function UnlockDialog({
  device: d,
  onClose,
}: {
  device: SwitchbotDevice;
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const unlock = useMutation({
    mutationFn: () => sendSwitchbotCommand(d, 'unlock'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: switchbotKey });
      void qc.invalidateQueries({ queryKey: switchbotEventsKey });
      onClose();
    },
  });
  return (
    <ConfirmDialog
      title={`${d.name}: aufsperren?`}
      action="Aufsperren"
      busy={unlock.isPending}
      error={unlock.error}
      onConfirm={() => unlock.mutate()}
      onClose={() => !unlock.isPending && onClose()}
    >
      Das Schloss wird aufgesperrt. Danach fragt die Zentrale nach dem Code, wenn er älter als 15
      Minuten ist. Du bekommst einen Push.
    </ConfirmDialog>
  );
}

function DevicesTile({ devices }: { devices: SwitchbotDevice[] }): ReactElement {
  return (
    <Tile span={4} title="Geräte" icon="plug" count={devices.length} flush>
      <ul className="app-door-events" aria-label="SwitchBot-Geräte">
        {devices.map((d) => (
          <DeviceRow key={refKey(d)} device={d} />
        ))}
      </ul>
    </Tile>
  );
}

function DeviceRow({ device: d }: { device: SwitchbotDevice }): ReactElement {
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: (c: SwitchbotCommand) => sendSwitchbotCommand(d, c),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: switchbotKey });
      void qc.invalidateQueries({ queryKey: switchbotEventsKey });
    },
  });
  const err = shownError(run.error);
  return (
    <li className="hz-row app-sb-device" data-testid="switchbot-device">
      <StatusDot status={deviceStatus(d)} hideLabel />
      <span className="hz-row-main">
        <span className="hz-row-name">{d.name}</span>
        <span className="hz-row-sub">
          {d.type}
          {deviceSummary(d) ? ` · ${deviceSummary(d)}` : ''}
          {err ? ` · ${err}` : ''}
        </span>
      </span>
      {d.commands.length > 0 ? (
        <span className="hz-row-actions">
          {d.commands.map((c) => (
            <Button
              key={c}
              size="sm"
              disabled={!d.online || run.isPending}
              onClick={() => run.mutate(c)}
            >
              {commandLabel(c)}
            </Button>
          ))}
        </span>
      ) : null}
    </li>
  );
}

function HistoryTile({
  events,
  error,
}: {
  events: SwitchbotEvent[] | undefined;
  error: string | null;
}): ReactElement {
  return (
    <Tile span={4} title="Verlauf" icon="bell" count={events?.length} flush>
      {error ? (
        <div className="app-pad">
          <FormError title={error} />
        </div>
      ) : !events ? (
        <p className="app-empty app-pad">Lade Verlauf …</p>
      ) : events.length === 0 ? (
        <p className="app-empty app-pad">Noch nichts passiert.</p>
      ) : (
        <ul className="app-door-events" aria-label="Letzte 50 Ereignisse">
          {events.map((e) => (
            <li key={e.id} className="hz-row app-door-event" data-testid="switchbot-event">
              <StatusDot status={eventStatus(e)} hideLabel />
              <span className="hz-row-main">
                <span className="hz-row-name">{eventTitle(e)}</span>
                <span className="hz-row-sub">
                  {formatWhen(new Date(e.at))}
                  {e.reason ? ` · ${e.reason}` : ''}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

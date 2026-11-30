import type { DoorEvent, DoorState } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactElement } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import {
  doorCameraUrl,
  doorEventStatus,
  doorEventTitle,
  doorEventsKey,
  doorImageUrl,
  doorKey,
  fetchDoor,
  fetchDoorEvents,
  openDoor,
  secondsLeft,
} from '../../lib/door.js';
import { errorText } from '../../lib/errors.js';
import { formatTime, formatWhen } from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';
import { DoorSettingsTile } from './DoorSettingsTile.js';

/**
 * /door (M31, module door): the ring (with snapshot and a countdown of the wall window),
 * the door with "Tür öffnen" (confirm, then step-up: api() asks for the code), a live
 * image when a camera is set, the last 50 events with their images and the settings.
 * `?open=1` (from the arrival push "Tür öffnen?") opens the confirm dialog, nothing more.
 */
export function DoorPage(): ReactElement | null {
  const now = useNow(1000);
  const location = useLocation();
  const navigate = useNavigate();
  const state = useQuery({
    queryKey: doorKey,
    queryFn: ({ signal }) => fetchDoor(signal),
    refetchInterval: 3_000,
  });
  const events = useQuery({
    queryKey: doorEventsKey,
    queryFn: ({ signal }) => fetchDoorEvents(signal),
    refetchInterval: 10_000,
  });
  const fromArrival = new URLSearchParams(location.search).get('open') === '1';
  const [confirm, setConfirm] = useState(fromArrival);
  const [shown, setShown] = useState<string | null>(null);

  // The question comes once: ?open=1 leaves the address bar.
  useEffect(() => {
    if (fromArrival) void navigate('/door', { replace: true });
  }, [fromArrival, navigate]);

  if (state.isError && !state.data) return <FormError title={errorText(state.error)} />;
  const s = state.data;
  if (!s) return null;

  return (
    <>
      <div className="hz-grid app-grid" data-testid="door">
        {s.status === 'ha_off' ? (
          <div className="hz-span-4">
            <Alert tone="warn" title="Home Assistant ist nicht verbunden.">
              Die Tür läuft über Home Assistant.{' '}
              <Link to="/settings#ha">Einstellungen → Home Assistant</Link>
            </Alert>
          </div>
        ) : null}
        {s.ring ? <RingTile state={s} now={now} onOpen={() => setConfirm(true)} /> : null}
        <DoorTile state={s} onOpen={() => setConfirm(true)} />
        {s.camera ? <CameraTile /> : null}
        <HistoryTile
          events={events.data}
          error={events.isError ? errorText(events.error) : null}
          onImage={setShown}
        />
        <DoorSettingsTile />
      </div>
      {confirm ? <OpenDialog state={s} onClose={() => setConfirm(false)} /> : null}
      {shown ? (
        <Dialog open onClose={() => setShown(null)} title="Bild beim Klingeln">
          <div className="hz-dialog-body">
            <img className="app-door-img" src={doorImageUrl(shown)} alt="Bild der Kamera" />
            <div className="hz-dialog-foot">
              <Button onClick={() => setShown(null)} data-autofocus="">
                Schließen
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

function RingTile({
  state: s,
  now,
  onOpen,
}: {
  state: DoorState;
  now: Date;
  onOpen: () => void;
}): ReactElement | null {
  const ring = s.ring;
  if (!ring) return null;
  const left = secondsLeft(ring.until, now);
  return (
    <Tile
      span={2}
      title="Es klingelt"
      icon="bell"
      status="warn"
      statusLabel={`${formatTime(new Date(ring.at))}`}
    >
      <div className="app-stack" data-testid="door-ring">
        {ring.imageId ? (
          <img className="app-door-img" src={doorImageUrl(ring.imageId)} alt="Bild beim Klingeln" />
        ) : (
          <p className="app-text">Kein Bild (keine Kamera oder Kamera nicht erreichbar).</p>
        )}
        <p className="app-text">
          {left > 0
            ? `Wandgeräte mit Freigabe können noch ${left} s öffnen.`
            : 'Das Fenster für Wandgeräte ist vorbei.'}
        </p>
        {s.opener ? (
          <div className="hz-form-actions">
            <Button variant="primary" icon="door" onClick={onOpen} disabled={!s.opener.available}>
              Tür öffnen
            </Button>
          </div>
        ) : null}
      </div>
    </Tile>
  );
}

function DoorTile({ state: s, onOpen }: { state: DoorState; onOpen: () => void }): ReactElement {
  const o = s.opener;
  const status = s.status !== 'ready' || !o ? 'off' : o.available ? 'ok' : 'warn';
  return (
    <Tile
      span={s.ring ? 2 : s.camera ? 2 : 4}
      title={o?.label ?? 'Haustür'}
      icon="door"
      status={status}
      statusLabel={
        !o
          ? 'kein Türöffner'
          : status === 'ok'
            ? 'bereit'
            : status === 'warn'
              ? 'nicht verfügbar'
              : 'aus'
      }
    >
      <div className="app-stack">
        <dl className="app-kv">
          <dt>Zuletzt geklingelt</dt>
          <dd>{s.lastRingAt ? formatWhen(new Date(s.lastRingAt)) : 'noch nie'}</dd>
          <dt>Zuletzt geöffnet</dt>
          <dd>{s.lastOpenAt ? formatWhen(new Date(s.lastOpenAt)) : 'noch nie'}</dd>
        </dl>
        <p className="app-text">
          Öffnen braucht immer eine Bestätigung und den Code aus der Authenticator-App. Sprache,
          Automatik und Freunde-Links können die Tür nie öffnen.
        </p>
        {o && !s.ring ? (
          <div className="hz-form-actions">
            <Button icon="door" onClick={onOpen} disabled={!o.available} data-testid="door-open">
              Tür öffnen
            </Button>
          </div>
        ) : null}
      </div>
    </Tile>
  );
}

function OpenDialog({
  state: s,
  onClose,
}: {
  state: DoorState;
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const open = useMutation({
    mutationFn: openDoor,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: doorKey });
      void qc.invalidateQueries({ queryKey: doorEventsKey });
      onClose();
    },
  });
  return (
    <ConfirmDialog
      title={`${s.opener?.label ?? 'Haustür'}: Tür öffnen?`}
      action="Tür öffnen"
      busy={open.isPending}
      error={open.error}
      onConfirm={() => open.mutate()}
      onClose={() => !open.isPending && onClose()}
    >
      {s.opener
        ? 'Der Türöffner wird einmal betätigt. Danach fragt die Zentrale nach dem Code, wenn er älter als 15 Minuten ist.'
        : 'Es ist noch kein Türöffner eingestellt.'}
    </ConfirmDialog>
  );
}

/** Live image only on request (button), never in the background. */
function CameraTile(): ReactElement {
  const [n, setN] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  return (
    <Tile
      span={2}
      title="Kamera"
      icon="door"
      actions={
        <Button
          size="sm"
          onClick={() => {
            setFailed(false);
            setN(Date.now());
          }}
        >
          {n === null ? 'Live-Bild' : 'Neu laden'}
        </Button>
      }
    >
      {n === null ? (
        <p className="app-text">Das Bild kommt über Home Assistant und wird nicht gespeichert.</p>
      ) : failed ? (
        <p className="app-text">Kamerabild nicht verfügbar.</p>
      ) : (
        <img
          className="app-door-img"
          src={doorCameraUrl(n)}
          alt="Live-Bild der Kamera"
          onError={() => setFailed(true)}
        />
      )}
    </Tile>
  );
}

function HistoryTile({
  events,
  error,
  onImage,
}: {
  events: DoorEvent[] | undefined;
  error: string | null;
  onImage: (id: string) => void;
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
            <li key={e.id} className="hz-row app-door-event" data-testid="door-event">
              <StatusDot status={doorEventStatus(e)} hideLabel />
              <span className="hz-row-main">
                <span className="hz-row-name">{doorEventTitle(e)}</span>
                <span className="hz-row-sub">
                  {formatWhen(new Date(e.at))}
                  {e.reason ? ` · ${e.reason}` : ''}
                </span>
              </span>
              {e.imageId ? (
                <button
                  type="button"
                  className="app-door-thumb"
                  onClick={() => e.imageId && onImage(e.imageId)}
                  aria-label={`Bild von ${formatTime(new Date(e.at))} ansehen`}
                >
                  <Thumb id={e.imageId} />
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Tile>
  );
}

/** A deleted snapshot (older than the retention) leaves no broken image behind. */
function Thumb({ id }: { id: string }): ReactElement {
  const [gone, setGone] = useState(false);
  if (gone) return <span className="app-door-gone">Bild gelöscht</span>;
  return <img src={doorImageUrl(id)} alt="" loading="lazy" onError={() => setGone(true)} />;
}

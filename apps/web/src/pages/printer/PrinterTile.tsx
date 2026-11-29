import { hmsText, type PrinterSpeed } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Button, Metric, Tile, UsageBar } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { PrinterCamera } from './PrinterCamera.js';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  canControl,
  controlPrinter,
  finishText,
  formatMinutes,
  isActive,
  printersKey,
  printerStatus,
  SPEED_TEXT,
  stopPrinter,
  tempPair,
  type PrinterView,
} from '../../lib/printer.js';

const SPEEDS = (Object.keys(SPEED_TEXT) as PrinterSpeed[]).map((s) => ({
  value: s,
  label: SPEED_TEXT[s],
}));

/** Filament color as an SVG swatch (no inline style); text label next to it. */
function Swatch({ color }: { color: string | null }): ReactElement {
  return (
    <svg className="app-printer-swatch" viewBox="0 0 12 12" aria-hidden="true">
      <rect x="0.5" y="0.5" width="11" height="11" fill={color ?? 'none'} stroke="currentColor" />
    </svg>
  );
}

/**
 * Tile "3D-Drucker": status (shape + text), file, progress, remaining and finish time,
 * layer, temperatures, AMS, camera and the controls. Cancel needs the name and a code.
 */
export function PrinterTile({ p }: { p: PrinterView }): ReactElement {
  const qc = useQueryClient();
  const [live, setLive] = useState(false);
  const [stopping, setStopping] = useState(false);
  const st = printerStatus(p);
  const l = p.live;
  const control = useMutation({
    mutationFn: (body: Parameters<typeof controlPrinter>[1]) => controlPrinter(p.id, body),
    onSettled: () => void qc.invalidateQueries({ queryKey: printersKey }),
  });
  const stop = useMutation({
    mutationFn: (name: string) => stopPrinter(p.id, name),
    onSettled: () => void qc.invalidateQueries({ queryKey: printersKey }),
  });
  const enabled = canControl(p) && !control.isPending;
  const err =
    control.error && !isApiError(control.error, 'step_up_required')
      ? errorText(control.error)
      : null;
  const finish = l ? finishText(l.finishAt) : null;

  return (
    <Tile title={p.name} icon="plug" status={st.status} statusLabel={st.label} span={2}>
      <div className="app-printer" data-testid="printer-tile">
        <div className="app-printer-main">
          <p className="app-text">
            {l?.fileName ? <strong>{l.fileName}</strong> : 'Kein Druck'}
            {l && l.layer !== null && l.totalLayers ? ` · Schicht ${l.layer}/${l.totalLayers}` : ''}
          </p>
          {l && l.progress !== null && isActive(p) ? (
            <UsageBar
              label="Fortschritt"
              value={l.progress}
              detail={`${l.progress} %`}
              warnAt={101}
              critAt={101}
            />
          ) : null}
          <div className="app-printer-metrics">
            <Metric
              label="Restzeit"
              value={isActive(p) ? formatMinutes(l?.remainingMin) : '–'}
              hint={finish ?? undefined}
            />
            <Metric label="Düse" value={tempPair(l?.nozzle ?? null)} />
            <Metric label="Bett" value={tempPair(l?.bed ?? null)} />
            {l?.chamber !== null && l?.chamber !== undefined ? (
              <Metric label="Kammer" value={tempPair({ current: l.chamber, target: 0 })} />
            ) : null}
          </div>
          {l?.ams.length ? (
            <ul className="app-printer-ams" aria-label="AMS">
              {l.ams.flatMap((u) =>
                u.trays.map((tr) => (
                  <li key={`${u.unit}-${tr.slot}`} className="app-printer-tray">
                    <Swatch color={tr.color} />
                    <span>
                      {`A${u.unit + 1}-${tr.slot + 1}`} {tr.type ?? 'leer'}
                      {tr.remain !== null ? ` · ${tr.remain} %` : ''}
                      {tr.active ? ' · aktiv' : ''}
                    </span>
                  </li>
                )),
              )}
            </ul>
          ) : null}
          {l?.hms.length ? (
            <p className="app-text">Meldung vom Drucker: {l.hms.map(hmsText).join(', ')}</p>
          ) : null}
        </div>
        {p.camera !== 'none' &&
        p.pins.camera &&
        p.problem === null &&
        l?.cameraState === 'ready' ? (
          <div className="app-printer-side">
            <PrinterCamera
              src={`/api/printer/${p.id}/camera`}
              everyMs={live ? 2_000 : 10_000}
              label={`Kamerabild ${p.name}`}
            />
            <Button size="sm" variant="ghost" onClick={() => setLive((v) => !v)}>
              {live ? 'Live aus' : 'Live (alle 2 s)'}
            </Button>
          </div>
        ) : l?.cameraState === 'no_ffmpeg' ? (
          <p className="app-text app-printer-side">
            Kamera braucht ffmpeg im Agent. Den Agent mit ffmpeg bauen (siehe deploy/README.md).
          </p>
        ) : p.camera !== 'none' && !p.pins.camera && p.pins.mqtt ? (
          <p className="app-text app-printer-side">
            Kamera-Zertifikat noch nicht bestätigt (Einstellungen, Zertifikat erneut prüfen).
          </p>
        ) : null}
      </div>
      {p.controlEnabled ? null : (
        <p className="app-text">
          Steuern ist aus. Dafür am Drucker LAN-Modus und Entwicklermodus einschalten und es in den
          Einstellungen unten freigeben.
        </p>
      )}
      <div className="app-actions">
        {l?.state === 'paused' ? (
          <Button
            icon="play"
            disabled={!enabled}
            onClick={() => control.mutate({ kind: 'resume' })}
          >
            Fortsetzen
          </Button>
        ) : (
          <Button
            icon="stop"
            disabled={!enabled || l?.state !== 'printing'}
            onClick={() => control.mutate({ kind: 'pause' })}
          >
            Pause
          </Button>
        )}
        <Button
          disabled={!enabled || l?.light === null}
          onClick={() => control.mutate({ kind: 'light', on: !l?.light })}
        >
          {l?.light ? 'Licht aus' : 'Licht an'}
        </Button>
        <SelectField
          label="Geschwindigkeit"
          value={l?.speed ?? 'standard'}
          disabled={!enabled || !isActive(p)}
          options={SPEEDS}
          onChange={(e) => control.mutate({ kind: 'speed', level: e.target.value as PrinterSpeed })}
        />
        <Button
          variant="danger"
          disabled={!enabled || !isActive(p)}
          onClick={() => setStopping(true)}
        >
          Abbrechen
        </Button>
      </div>
      {err ? <FormError title={err} /> : null}
      {stopping ? (
        <NameConfirmDialog
          title={`Druck auf ${p.name} abbrechen`}
          name={p.name}
          label="Druckername"
          action="Druck abbrechen"
          busy={stop.isPending}
          error={stop.error}
          done={stop.isSuccess ? 'Druck abgebrochen.' : null}
          onConfirm={() => stop.mutate(p.name)}
          onClose={() => {
            setStopping(false);
            stop.reset();
          }}
        >
          Der laufende Druck {l?.fileName ?? ''} wird abgebrochen und kann nicht fortgesetzt werden.
          Zum Bestätigen den Druckernamen eintippen, danach fragt die Zentrale nach dem Code aus der
          App.
        </NameConfirmDialog>
      ) : null}
    </Tile>
  );
}

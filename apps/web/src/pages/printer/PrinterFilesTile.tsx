import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ChangeEvent, type ReactElement } from 'react';
import { Alert, Button, ServiceRow, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';
import {
  canControl,
  deletePrinterFile,
  fetchPrinterFiles,
  isActive,
  printerFilesKey,
  printersKey,
  startPrint,
  uploadNameError,
  uploadPrinterFile,
  type PrinterView,
} from '../../lib/printer.js';

const shown = (err: unknown): string | null =>
  err && !isApiError(err, 'step_up_required') ? errorText(err) : null;

/**
 * Files on the printer storage (FTPS through the agent): upload .3mf/.gcode, start a
 * print (plate, AMS, bed leveling; code needed), delete only what the Zentrale uploaded.
 */
export function PrinterFilesTile({ p }: { p: PrinterView }): ReactElement {
  const qc = useQueryClient();
  const ready = p.problem === null && p.pins.ftps !== null;
  const files = useQuery({
    queryKey: printerFilesKey(p.id),
    queryFn: ({ signal }) => fetchPrinterFiles(p.id, signal),
    enabled: ready,
    retry: false,
  });
  const [pickError, setPickError] = useState<string | null>(null);
  const [printing, setPrinting] = useState<string | null>(null);
  const upload = useMutation({
    mutationFn: (f: File) => uploadPrinterFile(p.id, f),
    onSuccess: (data) => qc.setQueryData(printerFilesKey(p.id), data),
  });
  const remove = useMutation({
    mutationFn: (name: string) => deletePrinterFile(p.id, name),
    onSettled: () => void qc.invalidateQueries({ queryKey: printerFilesKey(p.id) }),
  });

  const onPick = (e: ChangeEvent<HTMLInputElement>): void => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    const why = uploadNameError(f);
    setPickError(why);
    if (!why) upload.mutate(f);
  };

  const err = pickError ?? shown(upload.error) ?? shown(remove.error) ?? shown(files.error);
  return (
    <Tile title="Dateien auf dem Drucker" icon="container" span={2}>
      {!ready ? (
        <p className="app-text">Erst Zugangscode und Zertifikat einrichten.</p>
      ) : (
        <>
          <div className="app-rows">
            {(files.data?.files ?? []).map((f) => (
              <ServiceRow
                key={f.name}
                name={f.name}
                host={`${formatBytes(f.bytes)}${f.modifiedAt ? ` · ${formatDateTime(new Date(f.modifiedAt))}` : ''}${f.ours ? ' · von der Zentrale' : ''}`}
                actions={
                  <div className="app-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon="play"
                      disabled={!canControl(p) || isActive(p)}
                      onClick={() => setPrinting(f.name)}
                    >
                      Drucken
                    </Button>
                    {f.ours ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={remove.isPending}
                        onClick={() => remove.mutate(f.name)}
                      >
                        Löschen
                      </Button>
                    ) : null}
                  </div>
                }
              />
            ))}
            {files.data && files.data.files.length === 0 ? (
              <p className="app-text">Keine .3mf- oder .gcode-Dateien auf dem Speicher.</p>
            ) : null}
          </div>
          <label className="app-check app-check-line">
            <span>
              {upload.isPending
                ? 'Wird hochgeladen …'
                : 'Datei hochladen (.3mf oder .gcode, höchstens 200 MB)'}
            </span>
            <input
              type="file"
              accept=".3mf,.gcode"
              disabled={upload.isPending}
              onChange={onPick}
              data-testid="printer-upload"
            />
          </label>
        </>
      )}
      {err ? <FormError title={err} /> : null}
      {printing ? (
        <PrintDialog
          p={p}
          file={printing}
          onClose={() => {
            setPrinting(null);
            void qc.invalidateQueries({ queryKey: printersKey });
          }}
        />
      ) : null}
    </Tile>
  );
}

function PrintDialog({
  p,
  file,
  onClose,
}: {
  p: PrinterView;
  file: string;
  onClose: () => void;
}): ReactElement {
  const [plate, setPlate] = useState('1');
  const [useAms, setUseAms] = useState(true);
  const [bedLeveling, setBedLeveling] = useState(true);
  const [mapping, setMapping] = useState('');
  const run = useMutation({
    mutationFn: () =>
      startPrint(p.id, {
        file,
        plate: Number(plate),
        useAms,
        amsMapping: mapping
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '')
          .map(Number),
        bedLeveling,
        timelapse: false,
      }),
  });
  const plateOk = /^\d{1,2}$/.test(plate) && Number(plate) >= 1 && Number(plate) <= 32;
  const mappingOk = /^\s*(-?\d{1,2}\s*(,\s*-?\d{1,2}\s*)*)?$/.test(mapping);
  return (
    <Dialog open onClose={onClose} title={`${file} drucken`}>
      <div className="hz-dialog-body">
        {run.isSuccess ? (
          <Alert tone="ok" title="Druck gestartet." />
        ) : (
          <>
            <p className="hz-dialog-text">
              Vorher prüfen: Druckplatte leer und sauber? Der Start heizt Düse und Bett auf und
              braucht einen Code aus der App.
            </p>
            <div className="app-fields">
              <Field
                label="Platte"
                inputMode="numeric"
                value={plate}
                onChange={(e) => setPlate(e.target.value)}
                error={plateOk ? null : '1 bis 32'}
              />
              <Field
                label="AMS-Zuordnung"
                mono
                value={mapping}
                onChange={(e) => setMapping(e.target.value)}
                hint="Fach pro Filament, z. B. 0,2 (A1-1 = 0, A1-3 = 2). Leer = wie in der Datei."
                error={mappingOk ? null : 'Zahlen mit Komma getrennt'}
              />
            </div>
            <label className="app-check app-check-line">
              <input
                type="checkbox"
                checked={useAms}
                onChange={(e) => setUseAms(e.target.checked)}
              />
              <span>AMS benutzen</span>
            </label>
            <label className="app-check app-check-line">
              <input
                type="checkbox"
                checked={bedLeveling}
                onChange={(e) => setBedLeveling(e.target.checked)}
              />
              <span>Bett vorher vermessen (Bed Leveling)</span>
            </label>
            {shown(run.error) ? <FormError title={shown(run.error) ?? ''} /> : null}
          </>
        )}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            {run.isSuccess ? 'Schließen' : 'Abbrechen'}
          </Button>
          {run.isSuccess ? null : (
            <Button
              variant="primary"
              icon="play"
              disabled={run.isPending || !plateOk || !mappingOk}
              onClick={() => run.mutate()}
            >
              {run.isPending ? 'Wird gestartet …' : 'Druck starten'}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

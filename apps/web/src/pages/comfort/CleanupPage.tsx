import { useMutation } from '@tanstack/react-query';
import { useEffect, useState, type ReactElement } from 'react';
import { useSearchParams } from 'react-router';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import {
  EMPTY_SELECTION,
  fetchTidyPreview,
  runTidy,
  selectionBytes,
  selectionCount,
  selectionEntries,
  selectionRequest,
  TIDY_OUTCOME,
  toggleIn,
  type TidyGroup,
  type TidyPreviewResponse,
  type TidyRunResponse,
  type TidySelection,
} from '../../lib/comfort.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatWhen } from '../../lib/format.js';

/**
 * M39 Aufräumen (docs/M39-KOMFORT-PLAN.md): one server at a time. The preview lists only
 * what is free (images and volumes without containers, stopped containers that are not
 * protected and no game, system rests); nothing is selected at the start. Removing asks
 * once more with the list and needs step-up; the core checks again right before.
 */
export function CleanupPage(): ReactElement {
  const servers = useServers();
  const [params, setParams] = useSearchParams();
  const list = servers.data ?? [];
  const serverId = params.get('server') ?? list.find((s) => s.connected)?.id ?? list[0]?.id ?? '';
  return (
    <div className="app-stack">
      <div className="hz-grid app-grid">
        <Tile title="Aufräumen" icon="container" span={4}>
          <SelectField
            label="Server"
            value={serverId}
            options={list.map((s) => ({
              value: s.id,
              label: s.connected ? s.name : `${s.name} (offline)`,
            }))}
            onChange={(e) => setParams({ server: e.target.value })}
          />
          <p className="app-text">
            Nichts ist vorausgewählt. Benutzte Volumes und Images, geschützte Container und
            Gameserver werden nie entfernt.
          </p>
        </Tile>
      </div>
      {serverId ? <CleanupBody key={serverId} serverId={serverId} /> : null}
    </div>
  );
}

/** Preview, selection and removal of one server (keyed by the server: a switch starts fresh). */
function CleanupBody({ serverId }: { serverId: string }): ReactElement {
  const [sel, setSel] = useState<TidySelection>(EMPTY_SELECTION);
  const [confirming, setConfirming] = useState(false);
  const preview = useMutation({ mutationFn: (id: string) => fetchTidyPreview(id) });
  const { mutate: load } = preview;
  const run = useMutation({
    mutationFn: (args: { id: string; p: TidyPreviewResponse; s: TidySelection }) =>
      runTidy(args.id, selectionRequest(args.p, args.s)),
    onSuccess: () => {
      setConfirming(false);
      setSel(EMPTY_SELECTION);
      load(serverId);
    },
  });

  useEffect(() => {
    load(serverId);
  }, [serverId, load]);

  const data = preview.data;
  const count = selectionCount(sel);
  return (
    <>
      {preview.isPending ? (
        <p className="app-empty" role="status">
          Vorschau läuft …
        </p>
      ) : null}
      {preview.error ? <FormError title={errorText(preview.error)} /> : null}
      {run.data ? <TidyResult r={run.data} /> : null}
      {data ? (
        <TidyChoice
          data={data}
          sel={sel}
          onToggle={(g, ref, on) => setSel((s) => toggleIn(s, g, ref, on))}
        />
      ) : null}
      {data ? (
        <div className="app-actions">
          <Button onClick={() => load(serverId)} disabled={preview.isPending}>
            Neu prüfen
          </Button>
          <Button variant="primary" disabled={count === 0} onClick={() => setConfirming(true)}>
            {count === 0
              ? 'Auswahl entfernen'
              : `${count} ${count === 1 ? 'Eintrag' : 'Einträge'} entfernen (${formatBytes(selectionBytes(data, sel))})`}
          </Button>
        </div>
      ) : null}
      {data && confirming ? (
        <Dialog open onClose={() => setConfirming(false)} title={`${data.serverName} aufräumen?`}>
          <div className="hz-dialog-body" data-testid="tidy-confirm">
            <p className="hz-dialog-text">
              Was passiert: Die Zentrale prüft die Listen auf {data.serverName} noch einmal und
              entfernt dann nur die {count} ausgewählten Einträge (etwa{' '}
              {formatBytes(selectionBytes(data, sel))}). Was inzwischen benutzt wird, bleibt.
              Entfernte Images werden beim nächsten Start neu geladen; Volumes und ihre Daten sind
              danach weg.
            </p>
            <ul className="app-stack" aria-label="Wird entfernt" data-testid="tidy-confirm-list">
              {selectionEntries(data, sel).map((line) => (
                <li key={line} className="app-text">
                  {line}
                </li>
              ))}
            </ul>
            {run.error ? <FormError title={errorText(run.error)} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={() => setConfirming(false)} data-autofocus="">
                Abbrechen
              </Button>
              <Button
                variant="primary"
                disabled={run.isPending}
                onClick={() => run.mutate({ id: serverId, p: data, s: sel })}
              >
                {run.isPending ? 'Läuft …' : 'Entfernen'}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

/** Pure view of the preview with one switch per entry (tested in comfort/m39.test.tsx). */
export function TidyChoice({
  data,
  sel,
  onToggle,
}: {
  data: TidyPreviewResponse;
  sel: TidySelection;
  onToggle: (group: TidyGroup, ref: string, on: boolean) => void;
}): ReactElement {
  const empty =
    data.images.length + data.volumes.length + data.containers.length + data.system.length === 0;
  return (
    <div className="hz-grid app-grid" data-testid="tidy-preview">
      <Tile
        title={`Was frei werden kann auf ${data.serverName}`}
        span={4}
        count={formatBytes(data.totalBytes)}
      >
        {empty ? <p className="app-empty">Nichts zum Aufräumen.</p> : null}
        <table className="app-table app-cleanup" aria-label="Was frei werden kann">
          <tbody>
            {data.images.map((i) => (
              <Row
                key={i.id}
                label={`Image ${i.label}`}
                hint={`ungenutzt, erstellt ${formatWhen(new Date(i.createdAt))}`}
                bytes={i.sizeBytes}
                checked={sel.images.has(i.id)}
                onChange={(on) => onToggle('images', i.id, on)}
              />
            ))}
            {data.volumes.map((v) => (
              <Row
                key={v.name}
                label={`Volume ${v.name}`}
                hint={
                  v.composeProject
                    ? `kein Container, Projekt ${v.composeProject}`
                    : 'kein Container'
                }
                bytes={v.sizeBytes}
                checked={sel.volumes.has(v.name)}
                onChange={(on) => onToggle('volumes', v.name, on)}
              />
            ))}
            {data.containers.map((c) => (
              <Row
                key={c.id}
                label={`Container ${c.name}`}
                hint={`gestoppt, ${c.image}`}
                bytes={null}
                checked={sel.containers.has(c.id)}
                onChange={(on) => onToggle('containers', c.id, on)}
              />
            ))}
            {data.system.map((s) => (
              <Row
                key={s.kind}
                label={s.label}
                hint="System"
                bytes={s.bytes}
                checked={sel.system.has(s.kind)}
                onChange={(on) => onToggle('system', s.kind, on)}
              />
            ))}
          </tbody>
        </table>
        {data.automatic.map((line) => (
          <p className="app-text" key={line}>
            {line}
          </p>
        ))}
      </Tile>
    </div>
  );
}

function Row({
  label,
  hint,
  bytes,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  bytes: number | null;
  checked: boolean;
  onChange: (on: boolean) => void;
}): ReactElement {
  return (
    <tr data-testid="tidy-item">
      <th scope="row">
        <Toggle label={label} hint={hint} checked={checked} onChange={onChange} />
      </th>
      <td>{bytes === null ? '—' : formatBytes(bytes)}</td>
    </tr>
  );
}

function TidyResult({ r }: { r: TidyRunResponse }): ReactElement {
  const done = r.results.filter((x) => x.outcome === 'done').length;
  const kept = r.results.filter((x) => x.outcome !== 'done');
  return (
    <Alert
      tone={kept.some((x) => x.outcome === 'failed') ? 'warn' : 'ok'}
      title={`${done} entfernt, etwa ${formatBytes(r.freedBytes)} frei.`}
    >
      {kept.length ? (
        <ul className="app-stack" aria-label="Nicht entfernt">
          {kept.map((x) => (
            <li key={`${x.kind}:${x.ref}`} className="hz-row">
              <StatusDot
                status={TIDY_OUTCOME[x.outcome].status}
                label={TIDY_OUTCOME[x.outcome].label}
              />
              <span className="hz-row-name">
                {x.kind === 'image' ? x.ref.slice(7, 19) : x.ref}: {TIDY_OUTCOME[x.outcome].label}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </Alert>
  );
}

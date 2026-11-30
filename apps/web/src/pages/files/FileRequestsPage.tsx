import type {
  FileRequestCreated,
  FileRequestLink,
  FileRequestsResponse,
  FileUpload,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  canRelease,
  canRescan,
  createFileRequest,
  emptyDraft,
  EXPIRY_OPTIONS,
  fetchFileRequests,
  fileRequestsKey,
  folderFromLabel,
  linkState,
  revokeFileRequest,
  SIZE_OPTIONS,
  toggleType,
  TYPE_OPTIONS,
  typesText,
  uploadAction,
  uploadState,
  validateDraft,
  type DraftErrors,
  type FileRequestDraft,
  type UploadAction,
} from '../../lib/fileRequests.js';
import { formatBytes, formatWhen } from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';

const REFRESH_MS = 10_000;

/**
 * /files (M40, module filerequest): Datei-Sammel-Links. Create a link (step-up, shown
 * once), list and revoke links, see incoming files with their scan state, release a file
 * from quarantine (step-up) or delete it.
 */
export function FileRequestsPage(): ReactElement | null {
  const now = useNow(30_000);
  const data = useQuery({
    queryKey: fileRequestsKey,
    queryFn: ({ signal }) => fetchFileRequests(signal),
    refetchInterval: REFRESH_MS,
  });
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<FileRequestLink | null>(null);

  if (data.isError && !data.data) return <FormError title={errorText(data.error)} />;
  const d = data.data;
  if (!d) return null;
  const active = d.links.filter((l) => l.state === 'active').length;
  const waiting = d.uploads.filter((u) => u.state === 'quarantine').length;

  return (
    <>
      <div className="hz-grid app-grid" data-testid="file-requests">
        {!d.gateway ? (
          <div className="hz-span-4">
            <Alert tone="info" title="Das Share-Gateway ist aus.">
              Links funktionieren dann nur im Tailnet. Für Leute ohne Tailscale:{' '}
              <Link to="/settings#share-gateway">Einstellungen → Share-Gateway</Link>.
            </Alert>
          </div>
        ) : null}
        <Tile
          title="Sammel-Links"
          icon="link"
          count={String(active)}
          span={4}
          flush
          actions={
            <Button variant="primary" size="sm" icon="plus" onClick={() => setCreating(true)}>
              Link erstellen
            </Button>
          }
        >
          {d.links.length === 0 ? (
            <p className="app-empty app-pad">
              Noch kein Link. Wer den Link hat, kann nur hochladen und sieht sonst nichts.
            </p>
          ) : null}
          {d.links.map((l) => (
            <LinkRow key={l.id} link={l} now={now} onRevoke={() => setRevoking(l)} />
          ))}
        </Tile>
        <UploadsTile data={d} now={now} waiting={waiting} />
        <Tile title="Virenscan und Ablage" icon="lock" span={4}>
          <dl className="app-kv">
            <dt>Virenscanner</dt>
            <dd>
              {d.scanner === 'clamav'
                ? 'ClamAV: saubere Dateien werden automatisch abgelegt.'
                : 'keiner (HZ_CLAMAV_ADDR fehlt): jede Datei bleibt in Quarantäne, bis du sie freigibst.'}
            </dd>
            <dt>Quarantäne</dt>
            <dd>höchstens 14 Tage, danach wird eine nicht freigegebene Datei gelöscht</dd>
            <dt>Ablage</dt>
            <dd className="hz-mono">{d.root}</dd>
            <dt>Druck-Warteschlange</dt>
            <dd>
              {d.printQueue ? 'verbunden' : 'noch nicht verfügbar (kommt mit dem 3D-Drucker-Modul)'}
            </dd>
          </dl>
        </Tile>
      </div>
      {creating ? (
        <CreateDialog printQueue={d.printQueue} onClose={() => setCreating(false)} />
      ) : null}
      {revoking ? <RevokeDialog link={revoking} onClose={() => setRevoking(null)} /> : null}
    </>
  );
}

function LinkRow({
  link: l,
  now,
  onRevoke,
}: {
  link: FileRequestLink;
  now: Date;
  onRevoke: () => void;
}): ReactElement {
  const st = linkState(l, now);
  return (
    <div className="hz-row" data-testid="file-request">
      <div className="hz-row-main">
        <span className="hz-row-name">{l.label}</span>
        <div className="hz-row-sub">
          {typesText(l.types)} · höchstens {formatBytes(l.maxMb * 1024 * 1024)} · Ordner{' '}
          <span className="hz-mono">{l.folder}</span>
          {l.printQueue ? ' · Druck-Warteschlange' : ''}
        </div>
        <div className="hz-row-sub">
          {st.when} · {l.uploads} von {l.maxUploads} Dateien
        </div>
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      <div className="hz-row-actions">
        {l.state === 'revoked' ? null : (
          <Button size="sm" variant="danger" onClick={onRevoke}>
            Widerrufen
          </Button>
        )}
      </div>
    </div>
  );
}

function UploadsTile({
  data: d,
  now,
  waiting,
}: {
  data: FileRequestsResponse;
  now: Date;
  waiting: number;
}): ReactElement {
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: UploadAction }) => uploadAction(id, action),
    onSuccess: () => void qc.invalidateQueries({ queryKey: fileRequestsKey }),
  });
  const busy = (u: FileUpload): boolean => act.isPending && act.variables?.id === u.id;
  const [deleting, setDeleting] = useState<FileUpload | null>(null);
  return (
    <Tile
      title="Eingegangene Dateien"
      icon="check"
      count={String(d.uploads.length)}
      span={4}
      flush
      footer={
        <span className="app-foot-text">
          {waiting > 0 ? `${waiting} in Quarantäne` : 'Nichts in Quarantäne'} · Freigeben ohne Scan
          braucht einen Code aus der App
        </span>
      }
    >
      {act.error && !isApiError(act.error, 'step_up_required') ? (
        <div className="app-pad">
          <FormError title={errorText(act.error)} />
        </div>
      ) : null}
      {d.uploads.length === 0 ? (
        <p className="app-empty app-pad">Noch keine Datei angekommen.</p>
      ) : null}
      {d.uploads.map((u) => {
        const st = uploadState(u);
        return (
          <div key={u.id} className="hz-row" data-testid="file-upload">
            <div className="hz-row-main">
              <span className="hz-row-name">{u.name}</span>
              <div className="hz-row-sub">
                {u.linkLabel} · {formatBytes(u.size)} · {formatWhen(new Date(u.uploadedAt), now)}
              </div>
              <div className="hz-row-sub">{st.text}</div>
            </div>
            <div className="hz-row-meta">
              <StatusDot status={st.status} label={st.tag} />
            </div>
            <div className="hz-row-actions">
              {canRescan(u, d.scanner) ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon="refresh"
                  disabled={busy(u)}
                  onClick={() => act.mutate({ id: u.id, action: 'rescan' })}
                >
                  Neu prüfen
                </Button>
              ) : null}
              {canRelease(u) ? (
                <Button
                  size="sm"
                  disabled={busy(u)}
                  onClick={() => act.mutate({ id: u.id, action: 'release' })}
                  aria-label={`${u.name} freigeben`}
                >
                  Freigeben
                </Button>
              ) : null}
              {u.state === 'quarantine' ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy(u)}
                  onClick={() => setDeleting(u)}
                  aria-label={`${u.name} löschen`}
                >
                  Löschen
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
      {deleting ? <DeleteDialog upload={deleting} onClose={() => setDeleting(null)} /> : null}
    </Tile>
  );
}

function DeleteDialog({
  upload,
  onClose,
}: {
  upload: FileUpload;
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => uploadAction(upload.id, 'delete'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fileRequestsKey });
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title={`„${upload.name}“ löschen`} dismissable={false}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          Die Datei wird aus der Quarantäne gelöscht und kann nicht wiederhergestellt werden.
        </p>
        {del.error ? <FormError title={errorText(del.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            Abbrechen
          </Button>
          <Button variant="danger" onClick={() => del.mutate()} disabled={del.isPending}>
            Löschen
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function RevokeDialog({
  link,
  onClose,
}: {
  link: FileRequestLink;
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeFileRequest(link.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fileRequestsKey });
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title={`„${link.label}“ widerrufen`} dismissable={false}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          Der Link funktioniert sofort nicht mehr, auch ein laufender Upload wird nicht mehr
          angenommen. Angekommene Dateien bleiben.
        </p>
        {revoke.error ? <FormError title={errorText(revoke.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>Abbrechen</Button>
          <Button
            variant="danger"
            onClick={() => revoke.mutate()}
            disabled={revoke.isPending}
            data-autofocus=""
          >
            Widerrufen
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function CreateDialog({
  printQueue,
  onClose,
}: {
  printQueue: boolean;
  onClose: () => void;
}): ReactElement {
  const [created, setCreated] = useState<FileRequestCreated | null>(null);
  return (
    <Dialog
      open
      onClose={onClose}
      title={created ? `Link für „${created.link.label}“` : 'Sammel-Link erstellen'}
      className="app-dialog-wide"
      dismissable={false}
    >
      {created ? (
        <Created created={created} onClose={onClose} />
      ) : (
        <CreateForm printQueue={printQueue} onClose={onClose} onCreated={setCreated} />
      )}
    </Dialog>
  );
}

function CreateForm({
  printQueue,
  onClose,
  onCreated,
}: {
  printQueue: boolean;
  onClose: () => void;
  onCreated: (c: FileRequestCreated) => void;
}): ReactElement {
  const qc = useQueryClient();
  const [draft, setDraft] = useState<FileRequestDraft>(emptyDraft);
  const [errors, setErrors] = useState<DraftErrors>({});
  const create = useMutation({
    mutationFn: createFileRequest,
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: fileRequestsKey });
      onCreated(res);
    },
  });
  const set = <K extends keyof FileRequestDraft>(key: K, value: FileRequestDraft[K]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { errors: errs, body } = validateDraft(draft);
    setErrors(errs);
    if (body && !create.isPending) create.mutate(body);
  }

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">
        Wer den Link hat, kann nur Dateien hochladen: keine Liste, kein Download. Jede Datei kommt
        zuerst in Quarantäne. Erstellen braucht einen frischen Code aus der App.
      </p>
      <Field
        label="Titel"
        value={draft.label}
        onChange={(e) => {
          const label = e.target.value;
          setDraft((d) => ({
            ...d,
            label,
            folder: d.folderTouched ? d.folder : folderFromLabel(label),
          }));
          setErrors((er) => ({ ...er, label: undefined, folder: undefined }));
        }}
        placeholder="z. B. Druckdateien für Max"
        maxLength={60}
        autoComplete="off"
        hint="Sieht die Person, die hochlädt."
        error={errors.label}
        data-autofocus=""
      />
      <Field
        label="Ordner"
        mono
        value={draft.folder}
        onChange={(e) => {
          set('folder', e.target.value);
          set('folderTouched', true);
        }}
        maxLength={48}
        autoComplete="off"
        hint="Unterordner in der Ablage, dorthin kommen freigegebene Dateien."
        error={errors.folder}
      />
      <fieldset
        className="app-fieldset"
        aria-describedby={errors.types ? 'fr-types-err' : undefined}
      >
        <legend className="hz-label">Erlaubte Dateitypen</legend>
        {TYPE_OPTIONS.map((t) => (
          <Toggle
            key={t.id}
            label={t.label}
            hint={t.exts}
            checked={draft.types.includes(t.id)}
            onChange={(on) => set('types', toggleType(draft.types, t.id, on))}
          />
        ))}
        {errors.types ? (
          <span className="hz-field-error" id="fr-types-err" role="alert">
            {errors.types}
          </span>
        ) : null}
      </fieldset>
      <div className="app-form-row">
        <SelectField
          label="Höchstgröße pro Datei"
          value={draft.maxMb}
          onChange={(e) => set('maxMb', e.target.value)}
          options={SIZE_OPTIONS}
          error={errors.maxMb}
        />
        <Field
          label="Höchstens Dateien"
          mono
          inputMode="numeric"
          value={draft.maxUploads}
          onChange={(e) => set('maxUploads', e.target.value.replace(/\s/g, ''))}
          maxLength={3}
          error={errors.maxUploads}
        />
        <SelectField
          label="Läuft ab nach"
          value={draft.expires}
          onChange={(e) => set('expires', e.target.value as FileRequestDraft['expires'])}
          options={EXPIRY_OPTIONS}
        />
      </div>
      <Toggle
        label="Direkt in die Druck-Warteschlange"
        hint={
          printQueue
            ? 'Freigegebene 3MF-, STL- und G-Code-Dateien landen auch in der Warteschlange.'
            : 'Kommt mit dem 3D-Drucker-Modul.'
        }
        checked={draft.printQueue}
        disabled={!printQueue}
        onChange={(on) => set('printQueue', on)}
      />
      {create.error && !isApiError(create.error, 'step_up_required') ? (
        <FormError title={errorText(create.error)} />
      ) : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>Abbrechen</Button>
        <Button variant="primary" type="submit" icon="link" disabled={create.isPending}>
          {create.isPending ? 'Erstellt …' : 'Link erstellen'}
        </Button>
      </div>
    </form>
  );
}

function Created({
  created,
  onClose,
}: {
  created: FileRequestCreated;
  onClose: () => void;
}): ReactElement {
  const { link, urls } = created;
  return (
    <div className="hz-dialog-body">
      <Alert tone="warn" title="Der Link wird nur jetzt angezeigt.">
        Gespeichert ist nur ein Hash. Kopier ihn jetzt. Verloren? Dann widerrufen und neu erstellen.
      </Alert>
      {urls.public ? (
        <CopyBlock label="Link (öffentlich, über das Gateway)" text={urls.public} inline />
      ) : null}
      <CopyBlock
        label={urls.public ? 'Link im Tailnet' : 'Link (nur im Tailnet)'}
        text={urls.tailnet}
        inline
      />
      <dl className="app-kv">
        <dt>Dateitypen</dt>
        <dd>{typesText(link.types)}</dd>
        <dt>Höchstgröße</dt>
        <dd>{formatBytes(link.maxMb * 1024 * 1024)}</dd>
        <dt>Dateien</dt>
        <dd>höchstens {link.maxUploads}</dd>
        <dt>Ablauf</dt>
        <dd>{formatWhen(new Date(link.expiresAt))}</dd>
      </dl>
      <div className="hz-dialog-foot">
        <Button variant="primary" onClick={onClose} data-autofocus="">
          Fertig
        </Button>
      </div>
    </div>
  );
}

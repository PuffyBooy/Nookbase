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
  expiryOptions,
  fetchFileRequests,
  fileRequestsKey,
  folderFromLabel,
  linkState,
  revokeFileRequest,
  SIZE_OPTIONS,
  toggleType,
  typeOptions,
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
import { useT } from '../../i18n/dict.js';
import { filesDict } from './i18n.js';

const REFRESH_MS = 10_000;

/**
 * /files (M40, module filerequest): Datei-Sammel-Links. Create a link (step-up, shown
 * once), list and revoke links, see incoming files with their scan state, release a file
 * from quarantine (step-up) or delete it.
 */
export function FileRequestsPage(): ReactElement | null {
  const t = useT(filesDict);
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
            <Alert tone="info" title={t('gatewayOffTitle')}>
              {t('gatewayOffBody')} <Link to="/settings#share-gateway">{t('gatewayLink')}</Link>.
            </Alert>
          </div>
        ) : null}
        <Tile
          title={t('links')}
          icon="link"
          count={String(active)}
          span={4}
          flush
          actions={
            <Button variant="primary" size="sm" icon="plus" onClick={() => setCreating(true)}>
              {t('createLink')}
            </Button>
          }
        >
          {d.links.length === 0 ? <p className="app-empty app-pad">{t('noLink')}</p> : null}
          {d.links.map((l) => (
            <LinkRow key={l.id} link={l} now={now} onRevoke={() => setRevoking(l)} />
          ))}
        </Tile>
        <UploadsTile data={d} now={now} waiting={waiting} />
        <Tile title={t('scanTitle')} icon="lock" span={4}>
          <dl className="app-kv">
            <dt>{t('scanner')}</dt>
            <dd>{d.scanner === 'clamav' ? t('scannerClam') : t('scannerNone')}</dd>
            <dt>{t('quarantine')}</dt>
            <dd>{t('quarantineText')}</dd>
            <dt>{t('storage')}</dt>
            <dd className="hz-mono">{d.root}</dd>
            <dt>{t('printQueue')}</dt>
            <dd>{d.printQueue ? t('printConnected') : t('printLater')}</dd>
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
  const t = useT(filesDict);
  const st = linkState(l, now);
  return (
    <div className="hz-row" data-testid="file-request">
      <div className="hz-row-main">
        <span className="hz-row-name">{l.label}</span>
        <div className="hz-row-sub">
          {t('linkSub', { types: typesText(l.types), size: formatBytes(l.maxMb * 1024 * 1024) })}{' '}
          <span className="hz-mono">{l.folder}</span>
          {l.printQueue ? t('linkPrint') : ''}
        </div>
        <div className="hz-row-sub">
          {t('linkCount', { when: st.when, n: l.uploads, max: l.maxUploads })}
        </div>
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      <div className="hz-row-actions">
        {l.state === 'revoked' ? null : (
          <Button size="sm" variant="danger" onClick={onRevoke}>
            {t('revoke')}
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
  const t = useT(filesDict);
  const qc = useQueryClient();
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: UploadAction }) => uploadAction(id, action),
    onSuccess: () => void qc.invalidateQueries({ queryKey: fileRequestsKey }),
  });
  const busy = (u: FileUpload): boolean => act.isPending && act.variables?.id === u.id;
  const [deleting, setDeleting] = useState<FileUpload | null>(null);
  return (
    <Tile
      title={t('uploads')}
      icon="check"
      count={String(d.uploads.length)}
      span={4}
      flush
      footer={
        <span className="app-foot-text">
          {waiting > 0 ? t('inQuarantine', { n: waiting }) : t('noneQuarantine')} ·{' '}
          {t('footRelease')}
        </span>
      }
    >
      {act.error && !isApiError(act.error, 'step_up_required') ? (
        <div className="app-pad">
          <FormError title={errorText(act.error)} />
        </div>
      ) : null}
      {d.uploads.length === 0 ? <p className="app-empty app-pad">{t('noUpload')}</p> : null}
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
                  {t('rescan')}
                </Button>
              ) : null}
              {canRelease(u) ? (
                <Button
                  size="sm"
                  disabled={busy(u)}
                  onClick={() => act.mutate({ id: u.id, action: 'release' })}
                  aria-label={t('releaseLabel', { name: u.name })}
                >
                  {t('release')}
                </Button>
              ) : null}
              {u.state === 'quarantine' ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy(u)}
                  onClick={() => setDeleting(u)}
                  aria-label={t('deleteLabel', { name: u.name })}
                >
                  {t('delete')}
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
  const t = useT(filesDict);
  const qc = useQueryClient();
  const del = useMutation({
    mutationFn: () => uploadAction(upload.id, 'delete'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fileRequestsKey });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('deleteTitle', { name: upload.name })}
      dismissable={false}
    >
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">{t('deleteText')}</p>
        {del.error ? <FormError title={errorText(del.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button variant="danger" onClick={() => del.mutate()} disabled={del.isPending}>
            {t('delete')}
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
  const t = useT(filesDict);
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeFileRequest(link.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: fileRequestsKey });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('revokeTitle', { name: link.label })}
      dismissable={false}
    >
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">{t('revokeText')}</p>
        {revoke.error ? <FormError title={errorText(revoke.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button
            variant="danger"
            onClick={() => revoke.mutate()}
            disabled={revoke.isPending}
            data-autofocus=""
          >
            {t('revoke')}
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
  const t = useT(filesDict);
  const [created, setCreated] = useState<FileRequestCreated | null>(null);
  return (
    <Dialog
      open
      onClose={onClose}
      title={created ? t('createdTitle', { name: created.link.label }) : t('createTitle')}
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
  const t = useT(filesDict);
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
      <p className="hz-dialog-text">{t('createText')}</p>
      <Field
        label={t('title')}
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
        placeholder={t('titlePlaceholder')}
        maxLength={60}
        autoComplete="off"
        hint={t('titleHint')}
        error={errors.label}
        data-autofocus=""
      />
      <Field
        label={t('folder')}
        mono
        value={draft.folder}
        onChange={(e) => {
          set('folder', e.target.value);
          set('folderTouched', true);
        }}
        maxLength={48}
        autoComplete="off"
        hint={t('folderHint')}
        error={errors.folder}
      />
      <fieldset
        className="app-fieldset"
        aria-describedby={errors.types ? 'fr-types-err' : undefined}
      >
        <legend className="hz-label">{t('types')}</legend>
        {typeOptions().map((o) => (
          <Toggle
            key={o.id}
            label={o.label}
            hint={o.exts}
            checked={draft.types.includes(o.id)}
            onChange={(on) => set('types', toggleType(draft.types, o.id, on))}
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
          label={t('maxSize')}
          value={draft.maxMb}
          onChange={(e) => set('maxMb', e.target.value)}
          options={SIZE_OPTIONS}
          error={errors.maxMb}
        />
        <Field
          label={t('maxFiles')}
          mono
          inputMode="numeric"
          value={draft.maxUploads}
          onChange={(e) => set('maxUploads', e.target.value.replace(/\s/g, ''))}
          maxLength={3}
          error={errors.maxUploads}
        />
        <SelectField
          label={t('expires')}
          value={draft.expires}
          onChange={(e) => set('expires', e.target.value as FileRequestDraft['expires'])}
          options={expiryOptions()}
        />
      </div>
      <Toggle
        label={t('toPrintQueue')}
        hint={printQueue ? t('toPrintHint') : t('toPrintLater')}
        checked={draft.printQueue}
        disabled={!printQueue}
        onChange={(on) => set('printQueue', on)}
      />
      {create.error && !isApiError(create.error, 'step_up_required') ? (
        <FormError title={errorText(create.error)} />
      ) : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" type="submit" icon="link" disabled={create.isPending}>
          {create.isPending ? t('creating') : t('createLink')}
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
  const t = useT(filesDict);
  const { link, urls } = created;
  return (
    <div className="hz-dialog-body">
      <Alert tone="warn" title={t('onceTitle')}>
        {t('onceText')}
      </Alert>
      {urls.public ? <CopyBlock label={t('linkPublic')} text={urls.public} inline /> : null}
      <CopyBlock
        label={urls.public ? t('linkTailnet') : t('linkTailnetOnly')}
        text={urls.tailnet}
        inline
      />
      <dl className="app-kv">
        <dt>{t('fileTypes')}</dt>
        <dd>{typesText(link.types)}</dd>
        <dt>{t('maxSizeShort')}</dt>
        <dd>{formatBytes(link.maxMb * 1024 * 1024)}</dd>
        <dt>{t('files')}</dt>
        <dd>{t('atMost', { n: link.maxUploads })}</dd>
        <dt>{t('expiry')}</dt>
        <dd>{formatWhen(new Date(link.expiresAt))}</dd>
      </dl>
      <div className="hz-dialog-foot">
        <Button variant="primary" onClick={onClose} data-autofocus="">
          {t('done')}
        </Button>
      </div>
    </div>
  );
}

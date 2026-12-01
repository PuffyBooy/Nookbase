import {
  APP_IMPORT_CONFIG_MAX_BYTES,
  type AppException,
  type AppParam,
  type AppParamsUpdateRequest,
  type InstalledApp,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ChangeEvent, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, ServiceRow, Tile, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import {
  APP_STATUS,
  BIND_SHORT,
  appAction,
  appErrorText,
  appStatus,
  appStatusText,
  appTemplateKey,
  appsKey,
  buildParamsUpdate,
  editableParams,
  fetchAppSecrets,
  fetchAppTemplate,
  paramsToForm,
  updateAppParams,
  useAppTemplates,
  portsText,
  removeApp,
  setAppHttps,
  uploadImportConfig,
  sortApps,
  type AppAction,
  type AppSecrets,
  type ParamValue,
} from '../../lib/apps.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen, plural } from '../../lib/format.js';
import { AppCareDialog } from './AppCareDialog.js';
import { ExceptionsNotice, ParamField } from './InstallDialog.js';
import { useT } from '../../i18n/dict.js';
import { installedDict } from './i18n.js';

const text = (err: unknown): string => appErrorText(err, errorText);

const ACTION_PENDING = {
  start: 'pStart',
  stop: 'pStop',
  restart: 'pRestart',
  update: 'pUpdate',
} as const satisfies Record<AppAction, keyof typeof installedDict.en>;

/** Installed apps with status (shape + text), ports, "Öffnen" and the actions. */
export function InstalledAppsTile({ apps }: { apps: readonly InstalledApp[] }): ReactElement {
  const t = useT(installedDict);
  const list = sortApps(apps);
  const bad = list.filter((a) => ['crit', 'warn'].includes(appStatus(a))).length;
  return (
    <Tile
      title={t('title')}
      className="app-wrap-tile"
      icon="container"
      count={
        bad
          ? t('countProblems', {
              n: list.length,
              problems: plural(bad, t('problemOne'), t('problemMany')),
            })
          : String(list.length)
      }
      span={4}
      flush
      footer={<span className="app-foot-text">{t('footer')}</span>}
    >
      {list.length === 0 ? (
        <p className="app-empty app-pad">{t('none')}</p>
      ) : (
        list.map((a) => <AppRow key={a.id} app={a} />)
      )}
    </Tile>
  );
}

export function AppRow({ app: a }: { app: InstalledApp }): ReactElement {
  const t = useT(installedDict);
  const qc = useQueryClient();
  const [secrets, setSecrets] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [caring, setCaring] = useState(false);
  const [updating, setUpdating] = useState(false);
  const templates = useAppTemplates();
  // M29: exceptions of the template the update renders (built-in only, the list says so).
  const exceptions =
    templates.data?.find((x) => x.id === a.templateId && x.source === a.source)?.exceptions ?? [];
  const act = useMutation({
    mutationFn: (action: AppAction) => appAction(a.id, action),
    onSuccess: (next) =>
      qc.setQueryData<InstalledApp[]>(appsKey, (old) =>
        old?.map((x) => (x.id === next.id ? next : x)),
      ),
  });
  const busy = act.isPending || APP_STATUS[a.status] === 'busy';
  const running = a.status === 'running';
  const err = shownError(act.error, text);
  const host = [
    a.serverName,
    `${a.templateName} ${a.version}`.trim(),
    BIND_SHORT[a.bind],
    portsText(a.ports),
  ].join(' · ');

  return (
    <>
      <ServiceRow
        name={a.name}
        host={host}
        status={act.isPending ? 'busy' : appStatus(a)}
        meta={act.isPending ? t(ACTION_PENDING[act.variables]) : appStatusText(a)}
        actions={
          <>
            {a.url && running ? (
              <a
                className="hz-btn hz-btn-ghost hz-btn-sm"
                href={a.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t('openLabel', { name: a.name })}
              >
                <span>{t('open')}</span>
              </a>
            ) : null}
            {running ? (
              <Button
                size="sm"
                variant="ghost"
                icon="stop"
                aria-label={t('stopLabel', { name: a.name })}
                title={t('stop')}
                disabled={busy}
                onClick={() => act.mutate('stop')}
              />
            ) : (
              <Button
                size="sm"
                variant="ghost"
                icon="play"
                aria-label={t('startLabel', { name: a.name })}
                title={t('start')}
                disabled={busy}
                onClick={() => act.mutate('start')}
              />
            )}
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              aria-label={t('restartLabel', { name: a.name })}
              title={t('restart')}
              disabled={busy || !running}
              onClick={() => act.mutate('restart')}
            />
            <Button
              size="sm"
              variant="ghost"
              icon="cloud"
              aria-label={t('updateLabel', { name: a.name })}
              title={t('updateTitle')}
              disabled={busy}
              onClick={() => (exceptions.length ? setUpdating(true) : act.mutate('update'))}
            />
            {a.hasSecrets ? (
              <Button
                size="sm"
                variant="ghost"
                icon="lock"
                aria-label={t('secretsLabel', { name: a.name })}
                title={t('secretsTitle')}
                onClick={() => setSecrets(true)}
              />
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('editLabel', { name: a.name })}
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              {t('edit')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('careLabel', { name: a.name })}
              onClick={() => setCaring(true)}
            >
              {t('backups')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('removeLabel', { name: a.name })}
              disabled={a.status === 'removing'}
              onClick={() => setRemoving(true)}
            >
              {t('remove')}
            </Button>
          </>
        }
      />
      {a.https.map((h) => (
        <HttpsShare key={h.key} app={a} share={h} />
      ))}
      {a.importConfigs ? <ImportConfigs app={a} files={a.importConfigs.files} /> : null}
      {a.lastError ? (
        <div className="app-ctr-error">
          <Alert tone="crit" title={t('nameError', { name: a.name, error: a.lastError })} />
        </div>
      ) : null}
      {err ? (
        <div className="app-ctr-error">
          <Alert tone="crit" title={t('nameError', { name: a.name, error: err })} />
        </div>
      ) : null}
      {secrets ? <SecretsDialog app={a} onClose={() => setSecrets(false)} /> : null}
      {removing ? <RemoveAppDialog app={a} onClose={() => setRemoving(false)} /> : null}
      {editing ? <ParamsDialog app={a} onClose={() => setEditing(false)} /> : null}
      {caring ? <AppCareDialog app={a} onClose={() => setCaring(false)} /> : null}
      {updating ? (
        <UpdateAppDialog app={a} exceptions={exceptions} onClose={() => setUpdating(false)} />
      ) : null}
    </>
  );
}

/**
 * M43: a loopback-only port of the app (e.g. the Firefly Data Importer) shared as
 * HTTPS on the tailnet by button, with its address (and e.g. the bank redirect URL)
 * ready to copy. Both directions ask for the code (api() handles step_up_required).
 */
function HttpsShare({
  app: a,
  share: h,
}: {
  app: InstalledApp;
  share: InstalledApp['https'][number];
}): ReactElement {
  const t = useT(installedDict);
  const qc = useQueryClient();
  const set = useMutation({
    mutationFn: (enable: boolean) => setAppHttps(a.id, h.key, enable),
    onSuccess: (next) =>
      qc.setQueryData<InstalledApp[]>(appsKey, (old) =>
        old?.map((x) => (x.id === next.id ? next : x)),
      ),
  });
  const running = a.status === 'running';
  const err = shownError(set.error, text);
  return (
    <div className="app-ctr-error app-stack" data-testid={`app-https-${h.key}`}>
      <p className="app-text">
        <strong>{t('httpsTitle', { label: h.label })}</strong>{' '}
        {h.enabled ? t('httpsOn', { port: String(h.httpsPort) }) : t('httpsOff')}
      </p>
      {h.enabled && h.url ? <CopyBlock inline label={t('httpsAddress')} text={h.url} /> : null}
      {h.enabled && h.link ? <CopyBlock inline label={h.link.label} text={h.link.url} /> : null}
      {h.enabled && !h.url ? <Alert tone="warn" title={t('httpsNoName')} /> : null}
      <div>
        {h.enabled ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('httpsDisableLabel', { label: h.label, name: a.name })}
            disabled={set.isPending}
            onClick={() => set.mutate(false)}
          >
            {t('httpsDisable')}
          </Button>
        ) : (
          <Button
            size="sm"
            aria-label={t('httpsEnableLabel', { label: h.label, name: a.name })}
            disabled={set.isPending || !running}
            title={running ? undefined : t('httpsNeedsRun')}
            onClick={() => set.mutate(true)}
          >
            {t('httpsEnable')}
          </Button>
        )}
      </div>
      {err ? <Alert tone="crit" title={err} /> : null}
    </div>
  );
}

/** Import configurations (template importConfigs): upload a JSON, the app imports it nightly. */
function ImportConfigs({
  app: a,
  files,
}: {
  app: InstalledApp;
  files: NonNullable<InstalledApp['importConfigs']>['files'];
}): ReactElement {
  const t = useT(installedDict);
  const qc = useQueryClient();
  const [local, setLocal] = useState<string | null>(null);
  const up = useMutation({
    mutationFn: (f: { name: string; content: string }) =>
      uploadImportConfig(a.id, f.name, f.content),
    onSuccess: (r) =>
      qc.setQueryData<InstalledApp[]>(appsKey, (old) =>
        old?.map((x) => (x.id === r.app.id ? r.app : x)),
      ),
  });
  async function pick(e: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    up.reset();
    if (file.size > APP_IMPORT_CONFIG_MAX_BYTES) {
      setLocal(t('importTooLarge'));
      return;
    }
    setLocal(null);
    up.mutate({ name: file.name, content: await file.text() });
  }
  const err = local ?? shownError(up.error, text);
  const last = up.data ? up.data.app.importConfigs?.files.at(-1)?.name : undefined;
  return (
    <div className="app-ctr-error app-stack" data-testid="app-import-configs">
      <p className="app-text">
        <strong>{t('importTitle')}</strong> {t('importText')}
      </p>
      {files.length ? (
        <ul className="app-import-files">
          {files.map((f) => (
            <li key={f.name} className="hz-mono">
              {t('importFile', { name: f.name, when: formatWhen(new Date(f.at)) })}
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-text">{t('importNone')}</p>
      )}
      <div>
        <label className="hz-btn hz-btn-secondary hz-btn-sm app-file">
          <input
            type="file"
            accept=".json,application/json"
            className="hz-sr"
            aria-label={t('importUploadLabel', { name: a.name })}
            disabled={up.isPending}
            onChange={(e) => void pick(e)}
          />
          <span>{up.isPending ? t('importUploading') : t('importUpload')}</span>
        </label>
      </div>
      {up.isSuccess && last ? <Alert tone="ok" title={t('importDone', { name: last })} /> : null}
      {up.data?.rangeFixed ? <Alert tone="info" title={t('importRangeFixed')} /> : null}
      {err ? <Alert tone="crit" title={err} /> : null}
    </div>
  );
}

/** M29: update of an app whose template has exceptions: accept them, then a code. */
export function UpdateAppDialog({
  app,
  exceptions,
  onClose,
}: {
  app: InstalledApp;
  exceptions: readonly AppException[];
  onClose: () => void;
}): ReactElement {
  const t = useT(installedDict);
  const qc = useQueryClient();
  const [accept, setAccept] = useState(false);
  const run = useMutation({
    mutationFn: () => appAction(app.id, 'update', true),
    onSuccess: (next) => {
      qc.setQueryData<InstalledApp[]>(appsKey, (old) =>
        old?.map((x) => (x.id === next.id ? next : x)),
      );
      onClose();
    },
  });
  const err = shownError(run.error, text);
  return (
    <Dialog open onClose={onClose} title={t('updateDialog', { name: app.name })}>
      <div className="hz-dialog-body" data-testid="app-update">
        <p className="hz-dialog-text">
          {t('updateText', { name: app.name, server: app.serverName })}
        </p>
        <ExceptionsNotice
          exceptions={exceptions}
          accept={accept}
          doing={t('doingUpdate')}
          onAccept={(v) => {
            setAccept(v);
            run.reset();
          }}
        />
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button
            variant="primary"
            icon="lock"
            disabled={!accept || run.isPending}
            onClick={() => run.mutate()}
          >
            {run.isPending ? t('starting') : t('updateWithCode')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Passwords of the app; the request needs step-up (api() asks). */
export function SecretsDialog({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}): ReactElement {
  const t = useT(installedDict);
  return (
    <Dialog open onClose={onClose} title={t('secretsDialog', { name: app.name })}>
      <SecretsBody app={app} onClose={onClose} />
    </Dialog>
  );
}

function SecretsBody({ app, onClose }: { app: InstalledApp; onClose: () => void }): ReactElement {
  const t = useT(installedDict);
  const load = useMutation({ mutationFn: () => fetchAppSecrets(app.id) });
  const { mutate } = load;
  useEffect(() => mutate(), [mutate]);
  const cancelled = isApiError(load.error, 'step_up_required');
  const err = shownError(load.error, text);
  const values: AppSecrets['values'] = load.data?.values ?? {};
  const keys = Object.keys(values).sort();
  return (
    <div className="hz-dialog-body">
      {load.isPending ? <p className="hz-dialog-text">{t('waitingCode')}</p> : null}
      {cancelled ? <p className="hz-dialog-text">{t('noCode')}</p> : null}
      {err ? <FormError title={err} /> : null}
      {load.data && keys.length === 0 ? <p className="hz-dialog-text">{t('noSecrets')}</p> : null}
      {keys.map((k) => (
        <CopyBlock key={k} label={k} text={values[k] ?? ''} inline />
      ))}
      {load.data ? <p className="app-text">{t('dontShare')}</p> : null}
      <div className="hz-dialog-foot">
        {cancelled ? (
          <Button icon="lock" onClick={() => load.mutate()}>
            {t('showWithCode')}
          </Button>
        ) : null}
        <Button onClick={onClose} data-autofocus="">
          {t('close')}
        </Button>
      </div>
    </div>
  );
}

/** Remove with step-up and the folder name typed again; data only on request. */
export function RemoveAppDialog({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}): ReactElement {
  const t = useT(installedDict);
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('removeDialog', { name: app.name })}
      dismissable={false}
    >
      <RemoveForm app={app} onClose={onClose} />
    </Dialog>
  );
}

export function RemoveForm({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}): ReactElement {
  const t = useT(installedDict);
  const qc = useQueryClient();
  const [typed, setTyped] = useState('');
  const [deleteData, setDeleteData] = useState(false);
  const match = typed.trim() === app.appId;
  const del = useMutation({
    mutationFn: () => removeApp(app.id, app.appId, deleteData),
    onSuccess: () => {
      qc.setQueryData<InstalledApp[]>(appsKey, (old) =>
        old?.map((x) => (x.id === app.id ? { ...x, status: 'removing' as const } : x)),
      );
      void qc.invalidateQueries({ queryKey: appsKey });
      onClose();
    },
  });
  function submit(e: FormEvent): void {
    e.preventDefault();
    if (match && !del.isPending) del.mutate();
  }
  const err = shownError(del.error, text);
  const dir = `/opt/homelab/apps/${app.appId}/`;
  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">
        {t('removeTextA', { name: app.name, server: app.serverName })}
        <code>{app.appId}</code>
        {t('removeTextB')}
      </p>
      <Field
        label={t('folderName')}
        mono
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        placeholder={app.appId}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        data-autofocus=""
      />
      <Toggle
        label={t('deleteData')}
        hint={t('deleteDataHint', { dir })}
        checked={deleteData}
        onChange={setDeleteData}
      />
      {deleteData ? (
        <Alert tone="crit" title={t('dataLost', { dir })}>
          {t('dataLostText')}
        </Alert>
      ) : (
        <p className="app-text">{t('dataKept', { dir })}</p>
      )}
      {err ? <FormError title={err} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="danger" type="submit" icon="lock" disabled={!match || del.isPending}>
          {del.isPending ? t('removing') : deleteData ? t('removeWithData') : t('removeWithCode')}
        </Button>
      </div>
    </form>
  );
}

/**
 * „Werte ändern“: the non-port parameters of an installed app, e.g. an API token or a
 * key created after the install. Password fields stay empty („unverändert“); saving
 * needs a code (api() asks), then the app redeploys and shows „wird aktualisiert“.
 */
export function ParamsDialog({
  app,
  onClose,
}: {
  app: InstalledApp;
  onClose: () => void;
}): ReactElement {
  const t = useT(installedDict);
  const q = useQuery({
    queryKey: appTemplateKey(app.templateId),
    queryFn: ({ signal }) => fetchAppTemplate(app.templateId, signal),
    staleTime: 60_000,
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('paramsDialog', { name: app.name })}
      className="app-dialog-wide"
      dismissable={false}
    >
      {q.data ? (
        <ParamsForm
          app={app}
          params={q.data.meta.params}
          exceptions={
            q.data.source === 'builtin' && q.data.source === app.source
              ? q.data.meta.exceptions
              : []
          }
          onClose={onClose}
        />
      ) : (
        <div className="hz-dialog-body">
          {q.isError ? (
            <FormError title={text(q.error)} />
          ) : (
            <p className="hz-dialog-text">{t('loadingTemplate')}</p>
          )}
          <div className="hz-dialog-foot">
            <Button onClick={onClose}>{t('close')}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function ParamsForm({
  app,
  params,
  exceptions = [],
  onClose,
}: {
  app: InstalledApp;
  params: readonly AppParam[];
  /** M29: exceptions of the template; saving re-renders the app and needs the accept. */
  exceptions?: readonly AppException[];
  onClose: () => void;
}): ReactElement {
  const t = useT(installedDict);
  const [accept, setAccept] = useState(false);
  const qc = useQueryClient();
  const fields = editableParams(params);
  const [form, setForm] = useState<Record<string, ParamValue>>(() =>
    paramsToForm(params, app.params),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: AppParamsUpdateRequest) => updateAppParams(app.id, body),
    onSuccess: (next) => {
      qc.setQueryData<InstalledApp[]>(appsKey, (old) =>
        old?.map((x) => (x.id === next.id ? next : x)),
      );
      void qc.invalidateQueries({ queryKey: appsKey });
      onClose();
    },
  });
  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = buildParamsUpdate(params, app.params, form);
    if (!res.ok) {
      setErrors(res.errors);
      return;
    }
    setErrors({});
    if (!res.body) {
      setNotice(t('nothingChanged'));
      return;
    }
    save.mutate({ ...res.body, acceptExceptions: exceptions.length > 0 && accept });
  }
  const err = shownError(save.error, text);
  return (
    <form className="hz-dialog-body hz-form" onSubmit={submit} noValidate data-testid="app-params">
      <p className="hz-dialog-text">
        {t('paramsText', { name: app.name, server: app.serverName })}
      </p>
      {fields.length ? (
        <div className="app-fields">
          {fields.map((p) => (
            <ParamField
              key={p.key}
              p={p}
              keep
              value={form[p.key]}
              error={errors[p.key]}
              onChange={(v) => {
                setForm((f) => ({ ...f, [p.key]: v }));
                setErrors(({ [p.key]: _drop, ...rest }) => rest);
                setNotice(null);
              }}
            />
          ))}
        </div>
      ) : (
        <p className="app-empty">{t('noParams')}</p>
      )}
      <ExceptionsNotice
        exceptions={exceptions}
        accept={accept}
        doing={t('doingSave')}
        onAccept={(v) => {
          setAccept(v);
          save.reset();
        }}
      />
      {notice ? <Alert tone="ok" title={notice} /> : null}
      {err ? <FormError title={err} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button
          variant="primary"
          type="submit"
          icon="lock"
          disabled={save.isPending || fields.length === 0 || (exceptions.length > 0 && !accept)}
        >
          {save.isPending ? t('saving') : t('saveWithCode')}
        </Button>
      </div>
    </form>
  );
}

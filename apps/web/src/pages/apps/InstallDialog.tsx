import type {
  AppBind,
  AppParam,
  AppPreviewResponse,
  AppTemplateDetail,
  InstalledApp,
  ServerSummary,
} from '@hz/shared';
import { appExceptionTitle, type AppException } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { TextareaField } from '../../components/TextareaField.js';
import {
  BIND_OPTIONS,
  appErrorText,
  appTemplateKey,
  appsKey,
  draftToInstall,
  fetchAppTemplate,
  installApp,
  paramDefaults,
  passwordHint,
  previewApp,
  serverChoice,
  suggestAppId,
  type InstallDraft,
  type InstallErrors,
  type ParamValue,
} from '../../lib/apps.js';
import { errorText } from '../../lib/errors.js';
import { useT } from '../../i18n/dict.js';
import { installDict } from './i18n.js';

export interface InstallDialogProps {
  templateId: string;
  servers: readonly ServerSummary[];
  apps: readonly InstalledApp[];
  onClose: () => void;
}

/** Install a template: server, name, folder, bind address, parameters, preview (M21). */
export function InstallDialog(props: InstallDialogProps): ReactElement {
  const t = useT(installDict);
  const q = useQuery({
    queryKey: appTemplateKey(props.templateId),
    queryFn: ({ signal }) => fetchAppTemplate(props.templateId, signal),
  });
  return (
    <Dialog
      open
      onClose={props.onClose}
      title={q.data ? t('title', { name: q.data.meta.name }) : t('titleApp')}
      className="app-dialog-wide hz-dialog-sheet"
      dismissable={false}
    >
      {q.data ? (
        <InstallForm {...props} tpl={q.data} />
      ) : (
        <div className="hz-dialog-body">
          {q.error ? (
            <FormError title={errorText(q.error)} />
          ) : (
            <p className="hz-dialog-text">{t('loading')}</p>
          )}
          <div className="hz-dialog-foot">
            <Button onClick={props.onClose}>{t('cancel')}</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function InstallForm({
  tpl,
  servers,
  apps,
  onClose,
}: InstallDialogProps & { tpl: AppTemplateDetail }): ReactElement {
  const t = useT(installDict);
  const qc = useQueryClient();
  const choices = servers.map((s) => serverChoice(s, tpl.meta));
  const first = choices.find((c) => !c.disabled)?.value ?? '';
  const [draft, setDraft] = useState<InstallDraft>(() => ({
    serverId: first,
    appId: suggestAppId(tpl.meta.id, first, apps),
    name: tpl.meta.name,
    bind: 'tailnet',
    params: paramDefaults(tpl.meta.params),
  }));
  const [errors, setErrors] = useState<InstallErrors>({});
  /** The preview belongs to this exact draft; any change drops it. */
  const [preview, setPreview] = useState<AppPreviewResponse | null>(null);
  /** M29: exceptions of a built-in template must be accepted (and need step-up). */
  const exceptions = tpl.source === 'builtin' ? tpl.meta.exceptions : [];
  const [accept, setAccept] = useState(false);
  const blocked = tpl.problems ?? [];

  const check = useMutation({ mutationFn: previewApp, onSuccess: setPreview });
  const install = useMutation({
    mutationFn: installApp,
    onSuccess: (app) => {
      qc.setQueryData<InstalledApp[]>(appsKey, (old) => [...(old ?? []), app]);
      void qc.invalidateQueries({ queryKey: appsKey });
      onClose();
    },
  });

  function change(patch: Partial<InstallDraft>): void {
    setDraft((d) => {
      const next = { ...d, ...patch };
      // Folder follows the server while the user did not type one.
      if (patch.serverId && d.appId === suggestAppId(tpl.meta.id, d.serverId, apps)) {
        next.appId = suggestAppId(tpl.meta.id, patch.serverId, apps);
      }
      return next;
    });
    setErrors({});
    setPreview(null);
    check.reset();
    install.reset();
  }

  const setParam = (key: string, value: ParamValue): void =>
    change({ params: { ...draft.params, [key]: value } });

  function body(): ReturnType<typeof draftToInstall> {
    const res = draftToInstall(draft, tpl);
    if (!res.ok) setErrors(res.errors);
    return res;
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = body();
    if (res.ok) install.mutate({ ...res.body, acceptExceptions: accept });
  }

  const problems = preview?.problems ?? [];
  const err = shownError(install.error, (x) => appErrorText(x, errorText));
  const previewErr = shownError(check.error, (x) => appErrorText(x, errorText));

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">{tpl.meta.description}</p>
      {tpl.origin ? (
        <p className="app-text">
          {t('importedA', { name: tpl.origin.name, license: tpl.origin.license })}
          <span className="hz-mono">{tpl.origin.commit.slice(0, 7)}</span>
          {t('importedB', { path: tpl.origin.path })}
        </p>
      ) : null}
      {blocked.length ? (
        <Alert tone="crit" title={t('blocked')}>
          {blocked.slice(0, 6).map((p) => (
            <span key={p} className="app-alert-line">
              {p}
            </span>
          ))}
        </Alert>
      ) : null}
      <ExceptionsNotice
        exceptions={exceptions}
        accept={accept}
        doing={t('doingInstall')}
        onAccept={(v) => {
          setAccept(v);
          install.reset();
        }}
      />
      {tpl.meta.steps.length ? (
        <Alert tone="info" title={t('afterInstall')}>
          {tpl.meta.steps.map((s, i) => (
            <span key={s} className="app-alert-line">
              {i + 1}. {s}
            </span>
          ))}
        </Alert>
      ) : null}
      {tpl.meta.related.length ? (
        <p className="app-text">{t('related', { list: tpl.meta.related.join(', ') })}</p>
      ) : null}
      {tpl.meta.changelog ? (
        <p className="app-text">
          {t('newIn', { version: tpl.meta.version, text: tpl.meta.changelog })}
        </p>
      ) : null}
      {tpl.meta.hints.length ? (
        <Alert tone="info" title={t('beforeInstall')}>
          {tpl.meta.hints.map((h) => (
            <span key={h} className="app-alert-line">
              {h}
            </span>
          ))}
        </Alert>
      ) : null}
      <div className="app-form-row">
        <SelectField
          label={t('server')}
          value={draft.serverId}
          options={choices.length ? choices : [{ value: '', label: t('noServer'), disabled: true }]}
          onChange={(e) => change({ serverId: e.target.value })}
          hint={t('serverHint', {
            arch: tpl.meta.arch.join(t('and')),
            ram: tpl.meta.minRamMb,
          })}
          error={errors.serverId}
          data-autofocus=""
        />
        <Field
          label={t('name')}
          value={draft.name}
          onChange={(e) => change({ name: e.target.value })}
          maxLength={60}
          autoComplete="off"
          error={errors.name}
        />
      </div>
      <div className="app-form-row">
        <Field
          label={t('folder')}
          mono
          value={draft.appId}
          onChange={(e) => change({ appId: e.target.value.trim().toLowerCase() })}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={32}
          hint={t('folderHint', { id: draft.appId || '…' })}
          error={errors.appId}
        />
        <SelectField
          label={t('reachable')}
          value={draft.bind}
          options={BIND_OPTIONS}
          onChange={(e) => change({ bind: e.target.value as AppBind })}
        />
      </div>
      {draft.bind === 'all' ? (
        <Alert tone="warn" title={t('allNetsTitle')}>
          {t('allNetsText')}
        </Alert>
      ) : null}

      {tpl.meta.params.length ? (
        <fieldset className="app-fieldset">
          <legend className="hz-field-label">{t('settings')}</legend>
          <div className="app-fields">
            {tpl.meta.params.map((p) => (
              <ParamField
                key={p.key}
                p={p}
                value={draft.params[p.key]}
                error={errors.params?.[p.key]}
                onChange={(v) => setParam(p.key, v)}
              />
            ))}
          </div>
        </fieldset>
      ) : null}

      {preview ? (
        problems.length ? (
          <Alert tone="crit" title={t('previewProblems')}>
            {problems.map((p) => (
              <span key={p} className="app-alert-line" data-testid="preview-problem">
                {p}
              </span>
            ))}
          </Alert>
        ) : (
          <Alert tone="ok" title={t('previewOk')} />
        )
      ) : null}
      {preview ? (
        <>
          <CopyBlock label="compose.yml" text={preview.compose} />
          <CopyBlock label={t('envHidden')} text={preview.env} />
        </>
      ) : null}
      {previewErr ? <FormError title={previewErr} /> : null}
      {err ? <FormError title={err} /> : null}

      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button
          disabled={check.isPending}
          onClick={() => {
            const res = body();
            if (res.ok) check.mutate(res.body);
          }}
        >
          {check.isPending ? t('checking') : t('preview')}
        </Button>
        <Button
          variant="primary"
          type="submit"
          disabled={
            install.isPending ||
            problems.length > 0 ||
            !draft.serverId ||
            blocked.length > 0 ||
            (exceptions.length > 0 && !accept)
          }
        >
          {install.isPending ? t('installing') : t('install')}
        </Button>
      </div>
    </form>
  );
}

/** One template parameter as a field. `keep`: password fields of an installed app. */
export function ParamField({
  p,
  value,
  error,
  onChange,
  keep = false,
}: {
  p: AppParam;
  value: ParamValue | undefined;
  error: string | undefined;
  onChange: (v: ParamValue) => void;
  keep?: boolean;
}): ReactElement {
  const t = useT(installDict);
  const text = typeof value === 'string' ? value : '';
  switch (p.type) {
    case 'bool':
      return <Toggle label={p.label} checked={value === true} onChange={onChange} />;
    case 'select':
      return (
        <SelectField
          label={p.label}
          value={text}
          options={p.options}
          onChange={(e) => onChange(e.target.value)}
          error={error}
        />
      );
    case 'password':
      return p.multiline ? (
        <TextareaField
          label={p.label}
          className="app-fields-wide"
          value={text}
          onChange={(e) => onChange(e.target.value)}
          placeholder={keep ? t('unchanged') : '-----BEGIN PRIVATE KEY-----'}
          hint={passwordHint(p, keep)}
          error={error}
          rows={5}
          spellCheck={false}
          autoComplete="off"
          maxLength={p.maxLength ?? 200}
        />
      ) : (
        <Field
          label={p.label}
          mono
          type="password"
          value={text}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="new-password"
          placeholder={keep ? t('unchanged') : undefined}
          hint={passwordHint(p, keep)}
          error={error}
          maxLength={p.length ?? p.maxLength ?? 200}
        />
      );
    case 'port':
      return (
        <Field
          label={p.label}
          mono
          inputMode="numeric"
          value={text}
          onChange={(e) => onChange(e.target.value)}
          hint={t('portHint', { proto: p.protocol.toUpperCase(), web: p.web ? t('webUi') : '' })}
          error={error}
        />
      );
    case 'number':
      return (
        <Field
          label={p.label}
          mono
          inputMode="numeric"
          value={text}
          onChange={(e) => onChange(e.target.value)}
          hint={t('range', { min: p.min, max: p.max })}
          error={error}
        />
      );
    case 'string':
      return (
        <Field
          label={p.label}
          value={text}
          onChange={(e) => onChange(e.target.value)}
          autoComplete="off"
          hint={p.required ? undefined : t('optional')}
          error={error}
        />
      );
  }
}

/**
 * M29: the exceptions of a built-in template with the accept toggle. Install,
 * update, "Werte ändern" and rollback re-render the app and need it (plus a code).
 */
export function ExceptionsNotice({
  exceptions,
  accept,
  onAccept,
  doing,
}: {
  exceptions: readonly AppException[];
  accept: boolean;
  onAccept: (v: boolean) => void;
  /** "Zum Installieren", "Zum Aktualisieren" … */
  doing: string;
}): ReactElement | null {
  const t = useT(installDict);
  if (exceptions.length === 0) return null;
  return (
    <>
      <Alert tone="warn" title={t('exceptionsTitle')}>
        {exceptions.map((x) => (
          <span key={appExceptionTitle(x)} className="app-alert-line">
            {appExceptionTitle(x)}: {x.reason}
          </span>
        ))}
        <span className="app-alert-line">{t('exceptionsText', { doing })}</span>
      </Alert>
      <Toggle label={t('exceptionsAccept')} checked={accept} onChange={onAccept} />
    </>
  );
}

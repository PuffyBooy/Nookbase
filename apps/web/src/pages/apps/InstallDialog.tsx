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
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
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
  bestServer,
  appTemplateKey,
  appsKey,
  draftToInstall,
  fetchAppTemplate,
  installApp,
  movedPortsText,
  needsAnswer,
  onlyPortProblems,
  paramDefaults,
  passwordGenerated,
  passwordHint,
  plainProblem,
  previewApp,
  refreshAuto,
  selfUrl,
  serverChoice,
  withFreePorts,
  suggestAppId,
  type InstallDraft,
  type InstallErrors,
  type ParamValue,
} from '../../lib/apps.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes } from '../../lib/format.js';
import { useT } from '../../i18n/dict.js';
import { installDict } from './i18n.js';

export interface InstallDialogProps {
  templateId: string;
  servers: readonly ServerSummary[];
  apps: readonly InstalledApp[];
  onClose: () => void;
}

/** Install a template as a wizard (M21, 2026-11-30): see InstallForm. */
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

type WizardStep = 'about' | 'setup' | 'check' | 'done';

const STEP_TITLE: Record<Exclude<WizardStep, 'done'>, 'stepAbout' | 'stepSetup' | 'stepCheck'> = {
  about: 'stepAbout',
  setup: 'stepSetup',
  check: 'stepCheck',
};
const STEP_NO: Record<Exclude<WizardStep, 'done'>, number> = { about: 1, setup: 2, check: 3 };

/** How often the check step moves taken ports by itself before it asks. */
const MAX_PORT_MOVES = 3;

/**
 * Install wizard (M21, reworked 2026-11-30): 1. what the app is and what the Zentrale
 * does for you, 2. only the questions it cannot answer itself (everything else filled
 * in, under "Erweitert"), 3. automatic check that moves taken ports, then install,
 * 4. what to do next.
 */
export function InstallForm({
  tpl,
  servers,
  apps,
  onClose,
  initialStep = 'about',
}: InstallDialogProps & { tpl: AppTemplateDetail; initialStep?: WizardStep }): ReactElement {
  const t = useT(installDict);
  const qc = useQueryClient();
  const choices = servers.map((s) => serverChoice(s, tpl.meta));
  const ipOf = (id: string): string | null => servers.find((s) => s.id === id)?.tailscaleIp ?? null;
  const [draft, setDraft] = useState<InstallDraft>(() => {
    const serverId = bestServer(servers, tpl.meta);
    const defaults = paramDefaults(tpl.meta.params);
    return {
      serverId,
      appId: suggestAppId(tpl.meta.id, serverId, apps),
      name: tpl.meta.name,
      bind: 'tailnet',
      params: refreshAuto(tpl.meta.params, defaults, defaults, null, ipOf(serverId)),
    };
  });
  const [step, setStep] = useState<WizardStep>(initialStep);
  /** Step heading: gets the focus on every step change (the clicked button is gone). */
  const stepRef = useRef<HTMLDivElement | null>(null);
  const firstStep = useRef(true);
  useEffect(() => {
    if (firstStep.current) {
      firstStep.current = false;
      return;
    }
    stepRef.current?.focus();
  }, [step]);
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState<InstallErrors>({});
  /** The preview belongs to this exact draft; any change drops it. */
  const [preview, setPreview] = useState<AppPreviewResponse | null>(null);
  const [moved, setMoved] = useState<string[]>([]);
  const [done, setDone] = useState<InstalledApp | null>(null);
  /** M29: exceptions of a built-in template must be accepted (and need step-up). */
  const exceptions = tpl.source === 'builtin' ? tpl.meta.exceptions : [];
  const [accept, setAccept] = useState(false);
  const blocked = tpl.problems ?? [];
  /** 2026-12-01: the same template is already installed (a second copy is rarely meant). */
  const already = apps.filter((a) => a.templateId === tpl.meta.id && a.source === tpl.source);

  const check = useMutation({ mutationFn: previewApp });
  const install = useMutation({
    mutationFn: installApp,
    onSuccess: (app) => {
      qc.setQueryData<InstalledApp[]>(appsKey, (old) => [...(old ?? []), app]);
      void qc.invalidateQueries({ queryKey: appsKey });
      setDone(app);
      setStep('done');
    },
  });

  function change(patch: Partial<InstallDraft>): void {
    setDraft((d) => {
      const next = { ...d, ...patch };
      // Folder follows the server while the user did not type one.
      if (patch.serverId && d.appId === suggestAppId(tpl.meta.id, d.serverId, apps)) {
        next.appId = suggestAppId(tpl.meta.id, patch.serverId, apps);
      }
      // The app's own address follows server and web port.
      next.params = refreshAuto(
        tpl.meta.params,
        d.params,
        next.params,
        ipOf(d.serverId),
        ipOf(next.serverId),
      );
      return next;
    });
    setErrors({});
    setPreview(null);
    setMoved([]);
    check.reset();
    install.reset();
  }

  const setParam = (key: string, value: ParamValue): void =>
    change({ params: { ...draft.params, [key]: value } });

  function body(d: InstallDraft = draft): ReturnType<typeof draftToInstall> {
    const res = draftToInstall(d, tpl);
    if (!res.ok) setErrors(res.errors);
    return res;
  }

  /** Runs the check; taken ports move to the next free ones by themselves. */
  function runCheck(d: InstallDraft, movesLeft: number, notes: string[]): void {
    const res = body(d);
    if (!res.ok) return;
    check.mutate(res.body, {
      onSuccess: (p) => {
        const free = p.freePorts ?? {};
        if (movesLeft > 0 && onlyPortProblems(p.problems) && Object.keys(free).length > 0) {
          // The app's own address moves with its web port.
          const ip = ipOf(d.serverId);
          const params = refreshAuto(
            tpl.meta.params,
            d.params,
            withFreePorts(d.params, free),
            ip,
            ip,
          );
          const next = { ...d, params };
          const more = [...notes, ...movedPortsText(tpl.meta.params, d.params, free)];
          setDraft(next);
          setMoved(more);
          runCheck(next, movesLeft - 1, more);
          return;
        }
        setMoved(notes);
        setPreview(p);
      },
    });
  }

  /** Fixed when the wizard opens, so a field does not jump away while typing. */
  const [askKeys] = useState(
    () =>
      new Set(tpl.meta.params.filter((p) => needsAnswer(p, draft.params[p.key])).map((p) => p.key)),
  );
  const askFields = tpl.meta.params.filter((p) => askKeys.has(p.key));
  const moreFields = tpl.meta.params.filter((p) => !askKeys.has(p.key));
  const generated = tpl.meta.params.some((p) => p.type === 'password' && passwordGenerated(p));

  function toCheck(e?: FormEvent): void {
    e?.preventDefault();
    const res = body();
    if (!res.ok) {
      // A wrong value under "Erweitert" must be visible.
      const hidden =
        res.errors.appId ||
        res.errors.name ||
        Object.keys(res.errors.params ?? {}).some((k) => !askKeys.has(k));
      if (hidden) setAdvanced(true);
      return;
    }
    setStep('check');
    setPreview(null);
    runCheck(draft, MAX_PORT_MOVES, []);
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (step === 'setup') {
      toCheck();
      return;
    }
    if (step !== 'check') return;
    const res = body();
    if (res.ok) install.mutate({ ...res.body, acceptExceptions: accept });
  }

  const problems = preview?.problems ?? [];
  const err = shownError(install.error, (x) => appErrorText(x, errorText));
  const previewErr = shownError(check.error, (x) => appErrorText(x, errorText));
  const server = servers.find((s) => s.id === draft.serverId);
  const url = selfUrl(tpl.meta.params, draft.params, server?.tailscaleIp ?? null);

  if (step === 'done' && done) {
    return (
      <div className="hz-dialog-body">
        <div className="app-steps app-wizard-step" ref={stepRef} tabIndex={-1}>
          {t('done')}
        </div>
        <Alert tone="ok" title={t('doneTitle', { name: done.name, server: done.serverName })}>
          <span className="app-alert-line">{t('doneText')}</span>
        </Alert>
        {tpl.meta.steps.length || generated ? (
          <section className="app-stack" aria-label={t('nextSteps')}>
            <h3 className="hz-label">{t('nextSteps')}</h3>
            <ol className="app-wizard-list">
              {done.url ? (
                <li>
                  {t('openA')}
                  <span className="hz-mono">{done.url}</span>
                  {t('openB')}
                </li>
              ) : null}
              {tpl.meta.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
              {generated ? <li>{t('passwordsMade')}</li> : null}
            </ol>
          </section>
        ) : null}
        <div className="hz-dialog-foot">
          {done.url ? (
            <a
              className="hz-btn hz-btn-secondary hz-btn-md"
              href={done.url}
              target="_blank"
              rel="noreferrer noopener"
            >
              {t('open')}
            </a>
          ) : null}
          <Button variant="primary" onClick={onClose} data-autofocus="">
            {t('done')}
          </Button>
        </div>
      </div>
    );
  }

  const shown = step === 'done' ? 'check' : step;
  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <div className="app-steps app-wizard-step" ref={stepRef} tabIndex={-1}>
        {t('stepOf', { n: STEP_NO[shown], title: t(STEP_TITLE[shown]) })}
      </div>

      {step === 'about' ? (
        <>
          <p className="hz-dialog-text">{tpl.meta.description}</p>
          {tpl.origin ? (
            <p className="app-text">
              {t('importedA', { name: tpl.origin.name, license: tpl.origin.license })}
              <span className="hz-mono">{tpl.origin.commit.slice(0, 7)}</span>
              {t('importedB', { path: tpl.origin.path })}
            </p>
          ) : null}
          {already.length ? (
            <Alert
              tone="info"
              title={t('alreadyInstalled', {
                name: tpl.meta.name,
                where: already.map((a) => `${a.serverName} (${a.appId})`).join(', '),
              })}
            >
              <span className="app-alert-line">{t('alreadyText')}</span>
              {already[0]?.url && already[0].status === 'running' ? (
                <a
                  className="hz-btn hz-btn-ghost hz-btn-sm"
                  href={already[0].url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <span>{t('alreadyOpen', { name: tpl.meta.name })}</span>
                </a>
              ) : null}
            </Alert>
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
          <section className="app-stack" aria-label={t('hubDoes')}>
            <h3 className="hz-label">{t('hubDoesHead')}</h3>
            <ul className="app-wizard-list">
              <li>{t('doesServer')}</li>
              <li>
                {t('doesPorts')}
                {generated ? t('doesPasswords') : ''}
              </li>
              <li>{t('doesTailnet')}</li>
              <li>{t('doesStart')}</li>
            </ul>
          </section>
          {tpl.meta.hints.length ? (
            <Alert tone="info" title={t('goodToKnow')}>
              {tpl.meta.hints.map((h) => (
                <span key={h} className="app-alert-line">
                  {h}
                </span>
              ))}
            </Alert>
          ) : null}
          <p className="app-text">
            {t('needsRam', { ram: formatBytes(tpl.meta.minRamMb * 1024 * 1024) })}
            {tpl.meta.related.length
              ? `. ${t('related', { list: tpl.meta.related.join(', ') })}`
              : ''}
            {tpl.meta.changelog
              ? `. ${t('newIn', { version: tpl.meta.version, text: tpl.meta.changelog })}`
              : ''}
            .
          </p>
          <div className="hz-dialog-foot">
            <Button onClick={onClose}>{t('cancel')}</Button>
            <Button
              variant="primary"
              disabled={blocked.length > 0}
              onClick={() => setStep('setup')}
              data-autofocus=""
            >
              {t('next')}
            </Button>
          </div>
        </>
      ) : null}

      {step === 'setup' ? (
        <>
          <p className="hz-dialog-text">
            {askFields.length
              ? askFields.length === 1
                ? t('prefilledOne')
                : t('prefilledMany', { n: askFields.length })
              : t('prefilledAll')}
          </p>
          <SelectField
            label={t('server')}
            value={draft.serverId}
            options={
              choices.length ? choices : [{ value: '', label: t('noServer'), disabled: true }]
            }
            onChange={(e) => change({ serverId: e.target.value })}
            hint={choices.length ? t('serverPicked') : t('connectFirst')}
            error={errors.serverId}
            data-autofocus=""
          />
          {askFields.length ? (
            <div className="app-fields">
              {askFields.map((p) => (
                <ParamField
                  key={p.key}
                  p={p}
                  value={draft.params[p.key]}
                  error={errors.params?.[p.key]}
                  onChange={(v) => setParam(p.key, v)}
                />
              ))}
            </div>
          ) : null}
          <details
            className="app-wizard-more"
            open={advanced}
            onToggle={(e) => setAdvanced(e.currentTarget.open)}
          >
            <summary>{t('advanced')}</summary>
            <div className="hz-form">
              <div className="app-form-row">
                <Field
                  label={t('name')}
                  value={draft.name}
                  onChange={(e) => change({ name: e.target.value })}
                  maxLength={60}
                  autoComplete="off"
                  error={errors.name}
                />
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
              </div>
              <SelectField
                label={t('reachable')}
                value={draft.bind}
                options={BIND_OPTIONS}
                onChange={(e) => change({ bind: e.target.value as AppBind })}
                hint={t('tailnetHint')}
              />
              {draft.bind === 'all' ? (
                <Alert tone="warn" title={t('allNetsTitle')}>
                  {t('allNetsText')}
                </Alert>
              ) : null}
              {moreFields.length ? (
                <div className="app-fields">
                  {moreFields.map((p) => (
                    <ParamField
                      key={p.key}
                      p={p}
                      value={draft.params[p.key]}
                      error={errors.params?.[p.key]}
                      onChange={(v) => setParam(p.key, v)}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          </details>
          <div className="hz-dialog-foot">
            <Button onClick={() => setStep('about')}>{t('back')}</Button>
            <Button variant="primary" type="submit" disabled={!draft.serverId}>
              {t('next')}
            </Button>
          </div>
        </>
      ) : null}

      {step === 'check' ? (
        <>
          {check.isPending ? (
            <p className="hz-dialog-text" role="status">
              {t('checkingAll')}
            </p>
          ) : null}
          <div className="app-stack" role="status" aria-live="polite">
            {moved.length ? (
              <Alert tone="info" title={t('portsMoved')}>
                {moved.map((m) => (
                  <span key={m} className="app-alert-line">
                    {m}
                  </span>
                ))}
              </Alert>
            ) : null}
            {preview ? (
              problems.length ? (
                <Alert tone="crit" title={t('previewProblems')}>
                  {problems.map((p) => (
                    <span key={p} className="app-alert-line" data-testid="preview-problem">
                      {plainProblem(p)}
                    </span>
                  ))}
                  <span className="app-alert-line">{t('backHint')}</span>
                </Alert>
              ) : (
                <Alert tone="ok" title={t('ready')}>
                  <span className="app-alert-line">
                    {t('runsOn', {
                      name: draft.name,
                      server: server?.name ?? t('theServer'),
                      tailnet: draft.bind === 'tailnet' ? t('onlyTailnet') : '',
                    })}
                  </span>
                  {url && draft.bind !== 'localhost' ? (
                    <span className="app-alert-line">
                      {t('addressAfter')}
                      <span className="hz-mono">{url}</span>
                    </span>
                  ) : null}
                </Alert>
              )
            ) : null}
          </div>
          <ExceptionsNotice
            exceptions={exceptions}
            accept={accept}
            doing={t('doingInstall')}
            onAccept={(v) => {
              setAccept(v);
              install.reset();
            }}
          />
          {preview ? (
            <details className="app-wizard-more">
              <summary>{t('techDetails')}</summary>
              <div className="hz-form">
                <CopyBlock label="compose.yml" text={preview.compose} />
                <CopyBlock label={t('envHidden')} text={preview.env} />
              </div>
            </details>
          ) : null}
          {previewErr ? <FormError title={previewErr} /> : null}
          {err ? <FormError title={err} /> : null}
          <div className="hz-dialog-foot">
            <Button
              onClick={() => {
                check.reset();
                setStep('setup');
              }}
            >
              {t('back')}
            </Button>
            <Button
              variant="primary"
              type="submit"
              disabled={
                install.isPending ||
                !preview ||
                problems.length > 0 ||
                !draft.serverId ||
                blocked.length > 0 ||
                (exceptions.length > 0 && !accept)
              }
            >
              {install.isPending ? t('installing') : t('install')}
            </Button>
          </div>
        </>
      ) : null}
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

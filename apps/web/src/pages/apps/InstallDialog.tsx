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

export interface InstallDialogProps {
  templateId: string;
  servers: readonly ServerSummary[];
  apps: readonly InstalledApp[];
  onClose: () => void;
}

/** Install a template as a wizard (M21, 2026-11-30): see InstallForm. */
export function InstallDialog(props: InstallDialogProps): ReactElement {
  const q = useQuery({
    queryKey: appTemplateKey(props.templateId),
    queryFn: ({ signal }) => fetchAppTemplate(props.templateId, signal),
  });
  return (
    <Dialog
      open
      onClose={props.onClose}
      title={q.data ? `${q.data.meta.name} installieren` : 'App installieren'}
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
            <p className="hz-dialog-text">Lade Vorlage …</p>
          )}
          <div className="hz-dialog-foot">
            <Button onClick={props.onClose}>Abbrechen</Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

type WizardStep = 'about' | 'setup' | 'check' | 'done';

const STEP_TITLE: Record<Exclude<WizardStep, 'done'>, string> = {
  about: 'Worum es geht',
  setup: 'Einrichten',
  check: 'Prüfen und installieren',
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
          Fertig
        </div>
        <Alert tone="ok" title={`${done.name} wird jetzt auf ${done.serverName} eingerichtet.`}>
          <span className="app-alert-line">
            Das dauert meist ein bis drei Minuten. Den Stand siehst du oben unter „Meine Apps“.
          </span>
        </Alert>
        {tpl.meta.steps.length || generated ? (
          <section className="app-stack" aria-label="So geht es weiter">
            <h3 className="hz-label">So geht es weiter</h3>
            <ol className="app-wizard-list">
              {done.url ? (
                <li>
                  Öffne die App über „Öffnen“ (Adresse <span className="hz-mono">{done.url}</span>
                  ).
                </li>
              ) : null}
              {tpl.meta.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
              {generated ? (
                <li>
                  Die Passwörter hat die Zentrale erzeugt. Du findest sie bei der App unter
                  „Passwörter“ (mit deinem Code).
                </li>
              ) : null}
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
              Öffnen
            </a>
          ) : null}
          <Button variant="primary" onClick={onClose} data-autofocus="">
            Fertig
          </Button>
        </div>
      </div>
    );
  }

  const shown = step === 'done' ? 'check' : step;
  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <div className="app-steps app-wizard-step" ref={stepRef} tabIndex={-1}>
        Schritt {STEP_NO[shown]} von 3 · {STEP_TITLE[shown]}
      </div>

      {step === 'about' ? (
        <>
          <p className="hz-dialog-text">{tpl.meta.description}</p>
          {tpl.origin ? (
            <p className="app-text">
              Importiert aus {tpl.origin.name} ({tpl.origin.license}), Stand{' '}
              <span className="hz-mono">{tpl.origin.commit.slice(0, 7)}</span>, Ordner{' '}
              {tpl.origin.path}. Geprüft wie eine eigene Vorlage, ohne Ausnahmen.
            </p>
          ) : null}
          {blocked.length ? (
            <Alert tone="crit" title="Diese importierte App lässt sich nicht installieren:">
              {blocked.slice(0, 6).map((p) => (
                <span key={p} className="app-alert-line">
                  {p}
                </span>
              ))}
            </Alert>
          ) : null}
          <section className="app-stack" aria-label="Das erledigt die Zentrale">
            <h3 className="hz-label">Das erledigt die Zentrale für dich</h3>
            <ul className="app-wizard-list">
              <li>sucht einen passenden Server aus (genug Speicher, richtige Bauart)</li>
              <li>
                wählt freie Ports
                {generated ? ', erzeugt sichere Passwörter und speichert sie verschlüsselt' : ''}
              </li>
              <li>macht die App nur in deinem Tailnet erreichbar, nicht im Internet</li>
              <li>legt den Datenordner an, startet die App und zeigt dir, wie es weitergeht</li>
            </ul>
          </section>
          {tpl.meta.hints.length ? (
            <Alert tone="info" title="Gut zu wissen">
              {tpl.meta.hints.map((h) => (
                <span key={h} className="app-alert-line">
                  {h}
                </span>
              ))}
            </Alert>
          ) : null}
          <p className="app-text">
            Braucht etwa {formatBytes(tpl.meta.minRamMb * 1024 * 1024)} Arbeitsspeicher
            {tpl.meta.related.length ? `. Passt gut zu: ${tpl.meta.related.join(', ')}` : ''}
            {tpl.meta.changelog ? `. Neu in ${tpl.meta.version}: ${tpl.meta.changelog}` : ''}.
          </p>
          <div className="hz-dialog-foot">
            <Button onClick={onClose}>Abbrechen</Button>
            <Button
              variant="primary"
              disabled={blocked.length > 0}
              onClick={() => setStep('setup')}
              data-autofocus=""
            >
              Weiter
            </Button>
          </div>
        </>
      ) : null}

      {step === 'setup' ? (
        <>
          <p className="hz-dialog-text">
            {askFields.length
              ? `Die Zentrale hat alles vorausgefüllt. Nur ${askFields.length === 1 ? 'eine Angabe fehlt' : `${askFields.length} Angaben fehlen`} noch.`
              : 'Die Zentrale hat alles vorausgefüllt. Du kannst direkt weiter.'}
          </p>
          <SelectField
            label="Server"
            value={draft.serverId}
            options={
              choices.length
                ? choices
                : [{ value: '', label: 'Kein Server verbunden', disabled: true }]
            }
            onChange={(e) => change({ serverId: e.target.value })}
            hint={
              choices.length
                ? 'Ausgesucht: der passende Server, der gerade am wenigsten ausgelastet ist.'
                : 'Verbinde zuerst einen Server unter „Server“.'
            }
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
            <summary>Erweitert: Name, Ordner, Erreichbarkeit, Ports und Passwörter</summary>
            <div className="hz-form">
              <div className="app-form-row">
                <Field
                  label="Name"
                  value={draft.name}
                  onChange={(e) => change({ name: e.target.value })}
                  maxLength={60}
                  autoComplete="off"
                  error={errors.name}
                />
                <Field
                  label="App-Ordner"
                  mono
                  value={draft.appId}
                  onChange={(e) => change({ appId: e.target.value.trim().toLowerCase() })}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  maxLength={32}
                  hint={`/opt/homelab/apps/${draft.appId || '…'}/ mit compose.yml, .env und data/`}
                  error={errors.appId}
                />
              </div>
              <SelectField
                label="Erreichbar über"
                value={draft.bind}
                options={BIND_OPTIONS}
                onChange={(e) => change({ bind: e.target.value as AppBind })}
                hint="Tailnet heißt: nur deine eigenen Geräte mit Tailscale kommen hin."
              />
              {draft.bind === 'all' ? (
                <Alert tone="warn" title="Ports offen für alle Netze.">
                  Die App lauscht auf 0.0.0.0. Mit Portweiterleitung im Router ist sie aus dem
                  Internet erreichbar. Die Ports kommen zu den erlaubten Ports des Servers. Lieber
                  Tailnet nehmen, wenn nur du sie brauchst.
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
            <Button onClick={() => setStep('about')}>Zurück</Button>
            <Button variant="primary" type="submit" disabled={!draft.serverId}>
              Weiter
            </Button>
          </div>
        </>
      ) : null}

      {step === 'check' ? (
        <>
          {check.isPending ? (
            <p className="hz-dialog-text" role="status">
              Prüft, ob alles passt: Speicher, Ports, Ordner …
            </p>
          ) : null}
          <div className="app-stack" role="status" aria-live="polite">
            {moved.length ? (
              <Alert tone="info" title="Ports angepasst">
                {moved.map((m) => (
                  <span key={m} className="app-alert-line">
                    {m}
                  </span>
                ))}
              </Alert>
            ) : null}
            {preview ? (
              problems.length ? (
                <Alert tone="crit" title="So geht die Installation noch nicht:">
                  {problems.map((p) => (
                    <span key={p} className="app-alert-line" data-testid="preview-problem">
                      {plainProblem(p)}
                    </span>
                  ))}
                  <span className="app-alert-line">
                    Mit „Zurück“ kannst du einen anderen Server oder andere Werte wählen.
                  </span>
                </Alert>
              ) : (
                <Alert tone="ok" title="Alles bereit.">
                  <span className="app-alert-line">
                    {draft.name} läuft auf {server?.name ?? 'dem Server'}
                    {draft.bind === 'tailnet' ? ', nur in deinem Tailnet erreichbar' : ''}.
                  </span>
                  {url && draft.bind !== 'localhost' ? (
                    <span className="app-alert-line">
                      Adresse danach: <span className="hz-mono">{url}</span>
                    </span>
                  ) : null}
                </Alert>
              )
            ) : null}
          </div>
          <ExceptionsNotice
            exceptions={exceptions}
            accept={accept}
            doing="Zum Installieren"
            onAccept={(v) => {
              setAccept(v);
              install.reset();
            }}
          />
          {preview ? (
            <details className="app-wizard-more">
              <summary>Technische Details (compose.yml und .env)</summary>
              <div className="hz-form">
                <CopyBlock label="compose.yml" text={preview.compose} />
                <CopyBlock label=".env (Passwörter verdeckt)" text={preview.env} />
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
              Zurück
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
              {install.isPending ? 'Installiert …' : 'Installieren'}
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
          placeholder={keep ? 'unverändert' : '-----BEGIN PRIVATE KEY-----'}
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
          placeholder={keep ? 'unverändert' : undefined}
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
          hint={`${p.protocol.toUpperCase()}${p.web ? ' · Weboberfläche' : ''} · muss auf dem Server frei sein`}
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
          hint={`${p.min} bis ${p.max}`}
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
          hint={p.required ? undefined : 'optional'}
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
  if (exceptions.length === 0) return null;
  return (
    <>
      <Alert tone="warn" title="Diese Vorlage braucht Ausnahmen von den Sicherheitsregeln.">
        {exceptions.map((x) => (
          <span key={appExceptionTitle(x)} className="app-alert-line">
            {appExceptionTitle(x)}: {x.reason}
          </span>
        ))}
        <span className="app-alert-line">
          Docker-Socket und privileged gibt es nie. {doing} fragt die Zentrale nach deinem Code.
        </span>
      </Alert>
      <Toggle label="Ausnahmen gelesen und erlaubt" checked={accept} onChange={onAccept} />
    </>
  );
}

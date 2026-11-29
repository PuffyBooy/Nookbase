import type { FinanceService, FinanceServiceSettings, FinanceSettings } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { TextareaField } from '../../components/TextareaField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  SERVICE_TITLE,
  buildServicePatch,
  deleteFinanceService,
  dropsToken,
  financeErrorText,
  financeKey,
  financeSettingsKey,
  saveFinanceSettings,
  serviceStatus,
  serviceStatusText,
  serviceToForm,
  testFinanceService,
  type ServiceForm,
  type ServiceFormErrors,
} from '../../lib/finance.js';
import { isModuleOn } from '../../lib/modules.js';
import { useModules } from '../../lib/useModules.js';

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

const PLACEHOLDER: Record<FinanceService, string> = {
  firefly: 'https://firefly.dein-tailnet.ts.net',
  ghostfolio: 'https://ghostfolio.dein-tailnet.ts.net',
};

/**
 * Einrichtung: the step-by-step guide (Firefly III from the App-Store, tailscale serve,
 * Enable Banking, token) and one form per connection. Tokens are write-only; every change
 * needs a code (api() asks on step_up_required).
 */
export function FinanceSetupTile({
  settings: s,
  now,
  guideOpen,
}: {
  settings: FinanceSettings;
  now: Date;
  guideOpen: boolean;
}): ReactElement {
  const ff = serviceStatus(s.firefly);
  return (
    <Tile
      title={guideOpen ? 'Finanzen einrichten' : 'Zugänge'}
      icon="link"
      span={4}
      status={ff.status}
      statusLabel={`Firefly III ${ff.label}`}
    >
      {guideOpen ? (
        <Guide />
      ) : (
        <details className="app-finance-guide">
          <summary>Anleitung: Banken, Firefly III und Ghostfolio</summary>
          <Guide />
        </details>
      )}
      <div className="app-finance-services">
        <ServiceForm service="firefly" settings={s} now={now} />
        <ServiceForm service="ghostfolio" settings={s} now={now} />
      </div>
    </Tile>
  );
}

function Guide(): ReactElement {
  const appsOn = isModuleOn(useModules(), 'apps');
  const apps = appsOn ? <Link to="/apps">Apps</Link> : 'Apps (Modul App-Store einschalten)';
  return (
    <div className="app-stack" data-testid="finance-guide">
      <p className="app-text">
        Die Zentrale führt kein eigenes Haushaltsbuch. Die Buchungen holt Firefly III über die
        PSD2-Schnittstelle deiner Banken (Enable Banking, gratis für eigene Konten). Die Zentrale
        liest nur und zeigt alles hier. Kein Bank-Login landet in der Zentrale.
      </p>
      <ol className="app-howto">
        <li>
          Unter {apps} die Vorlage <strong>Firefly III</strong> installieren. Sie bringt den Data
          Importer und den täglichen Auto-Import mit.
        </li>
        <li>
          Firefly III und den Importer per <code>tailscale serve</code> freigeben (HTTPS auf
          <code>*.ts.net</code>, nie öffentlich) und in Firefly ein Konto anlegen.
        </li>
        <li>
          Bei enablebanking.com ein kostenloses Konto anlegen, eine App (Production, restricted) mit
          Redirect <code>https://&lt;importer&gt;/eb-callback</code> erstellen und den Schlüssel
          herunterladen. Unter „Link accounts“ jede Bank einmal verknüpfen (z. B. Erste Bank/George,
          Bank Austria).
        </li>
        <li>
          App-ID und Schlüssel bei der Firefly-App eintragen, im Importer einmal pro Bank
          importieren und die Konfiguration speichern. Ab dann läuft der Import täglich.
        </li>
        <li>
          In Firefly III unter Optionen → Profil → OAuth ein Personal Access Token erzeugen und
          unten mit der Adresse eintragen. Speichern braucht einen Code.
        </li>
        <li>
          Optional für das Depot (z. B. Trade Republic): Vorlage <strong>Ghostfolio</strong>{' '}
          installieren, die Abrechnungen importieren und das Security-Token unten eintragen.
        </li>
      </ol>
      <p className="app-foot-text">
        Alle 90 bis 180 Tage will die Bank eine neue Freigabe. Bekommt ein Konto 10 Tage nichts
        Neues, meldet sich die Zentrale mit „Abgleich prüfen“.
      </p>
    </div>
  );
}

function ServiceForm({
  service,
  settings,
  now,
}: {
  service: FinanceService;
  settings: FinanceSettings;
  now: Date;
}): ReactElement {
  const qc = useQueryClient();
  const s: FinanceServiceSettings = settings[service];
  const suggestion = settings.suggestions.find((x) => x.service === service)?.url;
  const [form, setForm] = useState<ServiceForm>(() => serviceToForm(s, suggestion));
  const [errors, setErrors] = useState<ServiceFormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const title = SERVICE_TITLE[service];
  const st = serviceStatus(s);

  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: financeKey });
  };
  const save = useMutation({
    mutationFn: saveFinanceSettings,
    onSuccess: (next) => {
      qc.setQueryData(financeSettingsKey, next);
      setForm(serviceToForm(next[service]));
      setNotice('Gespeichert. „Verbindung testen“ prüft den Zugang sofort.');
      refresh();
    },
  });
  const test = useMutation({
    mutationFn: () => testFinanceService(service),
    onSuccess: (r) => {
      setNotice(r.ok ? `Verbindung steht${r.version ? ` · ${title} ${r.version}` : ''}.` : null);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteFinanceService(service),
    onSuccess: (next) => {
      qc.setQueryData(financeSettingsKey, next);
      setConfirm(false);
      setForm({ url: '', token: '', caCert: '' });
      setNotice(`${title}-Zugang gelöscht.`);
      refresh();
    },
  });

  const set = <K extends keyof ServiceForm>(k: K, v: ServiceForm[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
    setNotice(null);
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = buildServicePatch(service, s, form);
    setErrors(res.errors);
    if (Object.keys(res.errors).length) return;
    if (!res.body) {
      setNotice('Nichts geändert.');
      return;
    }
    save.mutate(res.body);
  }

  const busy = save.isPending || test.isPending || remove.isPending;
  const err = shownError(save.error) ?? shownError(test.error) ?? shownError(remove.error);
  const testFailed = test.data && !test.data.ok ? financeErrorText(test.data.error) : null;
  const willDrop = dropsToken(s, form);
  const configured = !!s.url || s.tokenSet || s.caCertSet;

  return (
    <section className="app-finance-service" aria-labelledby={`finance-${service}`}>
      <h3 className="app-subhead title" id={`finance-${service}`}>
        {title}
        {service === 'ghostfolio' ? <span className="app-finance-opt"> · optional</span> : null}
      </h3>
      <p className="app-cost-budget" data-testid={`finance-status-${service}`}>
        <StatusDot status={st.status} label={st.label} className="app-status-auto" />
        <span>{serviceStatusText(service, s, now)}</span>
      </p>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <Field
            label={`Adresse ${title}`}
            mono
            value={form.url}
            onChange={(e) => set('url', e.target.value)}
            placeholder={PLACEHOLDER[service]}
            error={errors.url}
            hint={
              suggestion && !s.url
                ? `Vorschlag aus Apps: ${suggestion}`
                : 'Adresse im Tailnet, z. B. von tailscale serve'
            }
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
          />
          <Field
            label={service === 'firefly' ? 'Personal Access Token' : 'Security-Token'}
            mono
            type="password"
            autoComplete="new-password"
            value={form.token}
            onChange={(e) => set('token', e.target.value)}
            placeholder={s.tokenSet ? 'gespeichert' : ''}
            error={errors.token}
            hint={
              willDrop
                ? 'Adresse geändert: der gespeicherte Token wird verworfen, bitte neu eintragen.'
                : s.tokenSet
                  ? 'gespeichert · leer lassen = unverändert'
                  : 'noch keiner gespeichert'
            }
            spellCheck={false}
            maxLength={4096}
          />
        </div>
        <details className="app-finance-ca">
          <summary>
            Eigenes Zertifikat (selbst signiert){s.caCertSet ? ' · gespeichert' : ''}
          </summary>
          <TextareaField
            label="CA-Zertifikat (PEM)"
            value={form.caCert}
            onChange={(e) => set('caCert', e.target.value)}
            placeholder="-----BEGIN CERTIFICATE-----"
            error={errors.caCert}
            hint="Nur nötig ohne tailscale serve. Leer lassen = unverändert."
            rows={4}
            spellCheck={false}
          />
        </details>
        {err ? <FormError title={err} /> : null}
        {testFailed ? <FormError title={`${title}: ${testFailed}`} /> : null}
        {notice ? <Alert tone="ok" title={notice} /> : null}
        <div className="hz-form-actions">
          {configured ? (
            <Button
              variant="ghost"
              className="app-actions-start"
              disabled={busy}
              onClick={() => setConfirm(true)}
            >
              Zugang löschen
            </Button>
          ) : null}
          <Button
            icon="refresh"
            disabled={busy || !s.url || !s.tokenSet}
            onClick={() => {
              setNotice(null);
              test.mutate();
            }}
          >
            {test.isPending ? 'Wird getestet …' : 'Verbindung testen'}
          </Button>
          <Button type="submit" disabled={busy}>
            {save.isPending ? 'Wird gespeichert …' : 'Speichern'}
          </Button>
        </div>
      </form>
      {confirm ? (
        <ConfirmDialog
          title={`${title}-Zugang löschen?`}
          action="Löschen"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirm(false)}
        >
          Adresse, Token und Zertifikat werden vergessen. Deine Daten in {title} bleiben, die
          Sparziele hier auch.
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

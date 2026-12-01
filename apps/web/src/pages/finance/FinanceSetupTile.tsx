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
import { useT } from '../../i18n/dict.js';
import { financeDict } from './i18n.js';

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
  const t = useT(financeDict);
  const ff = serviceStatus(s.firefly);
  return (
    <Tile
      title={guideOpen ? t('setUpFinances') : t('access')}
      icon="link"
      span={4}
      status={ff.status}
      statusLabel={t('fireflyIii2', { label: ff.label })}
    >
      {guideOpen ? (
        <Guide />
      ) : (
        <details className="app-finance-guide">
          <summary>{t('guideBanksFireflyIii')}</summary>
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
  const t = useT(financeDict);
  const appsOn = isModuleOn(useModules(), 'apps');
  const apps = appsOn ? <Link to="/apps">{t('apps')}</Link> : t('appsSwitchOnThe');
  return (
    <div className="app-stack" data-testid="finance-guide">
      <p className="app-text">{t('theHubKeepsNo')}</p>
      <ol className="app-howto">
        <li>
          {t('under')} {apps} {t('theTemplate')} <strong>Firefly III</strong> {t('itBringsTheData')}
        </li>
        <li>
          {t('shareFireflyIiiAnd')} <code>tailscale serve</code> {t('httpsOn')}
          <code>*.ts.net</code>
          {t('neverPublicAndCreate')}
        </li>
        <li>
          {t('createAFreeAccount')} <code>https://&lt;importer&gt;/eb-callback</code>{' '}
          {t('andDownloadTheKey')}
        </li>
        <li>{t('enterTheAppId')}</li>
        <li>{t('inFireflyIiiCreate')}</li>
        <li>
          {t('optionalForThePortfolio')} <strong>Ghostfolio</strong> {t('importTheStatementsAnd')}
        </li>
      </ol>
      <p className="app-foot-text">{t('every90To180')}</p>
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
  const t = useT(financeDict);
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
      setNotice(t('savedTestConnectionChecks'));
      refresh();
    },
  });
  const test = useMutation({
    mutationFn: () => testFinanceService(service),
    onSuccess: (r) => {
      setNotice(
        r.ok ? t('connectionWorks', { v: r.version ? ` · ${title} ${r.version}` : '' }) : null,
      );
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteFinanceService(service),
    onSuccess: (next) => {
      qc.setQueryData(financeSettingsKey, next);
      setConfirm(false);
      setForm({ url: '', token: '', caCert: '' });
      setNotice(t('accessDeleted', { title }));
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
      setNotice(t('nothingChanged'));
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
        {service === 'ghostfolio' ? (
          <span className="app-finance-opt"> {t('optional')}</span>
        ) : null}
      </h3>
      <p className="app-cost-budget" data-testid={`finance-status-${service}`}>
        <StatusDot status={st.status} label={st.label} className="app-status-auto" />
        <span>{serviceStatusText(service, s, now)}</span>
      </p>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <Field
            label={t('address', { title })}
            mono
            value={form.url}
            onChange={(e) => set('url', e.target.value)}
            placeholder={PLACEHOLDER[service]}
            error={errors.url}
            hint={
              suggestion && !s.url
                ? t('suggestionFromApps', { suggestion })
                : t('addressInTheTailnet')
            }
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
          />
          <Field
            label={service === 'firefly' ? 'Personal Access Token' : t('securityToken')}
            mono
            type="password"
            autoComplete="new-password"
            value={form.token}
            onChange={(e) => set('token', e.target.value)}
            placeholder={s.tokenSet ? t('stored') : ''}
            error={errors.token}
            hint={
              willDrop
                ? t('addressChangedTheStored')
                : s.tokenSet
                  ? t('storedLeaveEmptyUnchanged')
                  : t('noneStoredYet')
            }
            spellCheck={false}
            maxLength={4096}
          />
        </div>
        <details className="app-finance-ca">
          <summary>
            {t('ownCertificateSelfSigned', { v: s.caCertSet ? ' · gespeichert' : '' })}
          </summary>
          <TextareaField
            label={t('caCertificatePem')}
            value={form.caCert}
            onChange={(e) => set('caCert', e.target.value)}
            placeholder="-----BEGIN CERTIFICATE-----"
            error={errors.caCert}
            hint={t('onlyNeededWithoutTailscale')}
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
              {t('deleteAccess')}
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
            {test.isPending ? t('testing') : t('testConnection')}
          </Button>
          <Button type="submit" disabled={busy}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
      {confirm ? (
        <ConfirmDialog
          title={t('deleteAccess2', { title })}
          action={t('delete')}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirm(false)}
        >
          {t('addressTokenAndCertificate', { title })}
        </ConfirmDialog>
      ) : null}
    </section>
  );
}

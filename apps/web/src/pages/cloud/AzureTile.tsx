import type { AzureRegion, AzureSettings } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import {
  azureKey,
  azureStatus,
  azureToForm,
  buildAzurePatch,
  cloudKey,
  dropsSecret,
  regionOptions,
  saveAzure,
  testAzure,
  type AzureForm,
  type AzureFormErrors,
} from '../../lib/cloud.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import { useT } from '../../i18n/dict.js';
import { cloudDict } from './i18n.js';

/** The user closed the step-up dialog: no error line for that. */
function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

const GUID_PLACEHOLDER = '00000000-0000-0000-0000-000000000000';

/**
 * Azure-Zugang (M22): app registration, subscription, resource group, region and the Tailscale
 * auth key (all providers use it; the budget is in the budget tile since M33). Secret and key are write-only: the input stays empty, "gespeichert"
 * says one is stored, an empty input leaves it unchanged. Credential changes need a code
 * (api() asks on step_up_required).
 */
export function AzureTile({
  settings: s,
  now,
}: {
  settings: AzureSettings;
  now: Date;
}): ReactElement {
  const t = useT(cloudDict);
  const qc = useQueryClient();
  const [form, setForm] = useState<AzureForm>(() => azureToForm(s));
  const [errors, setErrors] = useState<AzureFormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);

  const apply = (next: AzureSettings): void => {
    qc.setQueryData(azureKey, next);
    void qc.invalidateQueries({ queryKey: cloudKey });
  };
  const save = useMutation({
    mutationFn: saveAzure,
    onSuccess: (next) => {
      apply(next);
      setForm(azureToForm(next));
      setNotice(t('saved'));
    },
  });
  const test = useMutation({
    mutationFn: testAzure,
    onSuccess: (next) => {
      apply(next);
      setNotice(next.status === 'ok' ? t('connectionWorks') : null);
    },
  });

  const set = <K extends keyof AzureForm>(k: K, v: AzureForm[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
    setNotice(null);
  };

  const { patch } = buildAzurePatch(s, form);
  const willDropSecret = dropsSecret(s, patch);

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = buildAzurePatch(s, form);
    setErrors(res.errors);
    if (Object.keys(res.errors).length) return;
    if (Object.keys(res.patch).length === 0) {
      setNotice(t('nothingChanged'));
      return;
    }
    save.mutate(res.patch);
  }

  const st = azureStatus(s);
  const busy = save.isPending || test.isPending;
  const err = shownError(save.error) ?? shownError(test.error);
  const complete =
    !!s.tenantId && !!s.clientId && !!s.subscriptionId && !!s.resourceGroup && s.secretSet;

  return (
    <Tile title={t('azureAccess')} icon="lock" status={st.status} statusLabel={st.label} span={2}>
      <AzureStatusLine settings={s} now={now} />
      <form className="hz-form" onSubmit={submit} noValidate data-testid="azure-form">
        <div className="app-fields">
          <Field
            label={t('tenantId')}
            mono
            value={form.tenantId}
            onChange={(e) => set('tenantId', e.target.value)}
            placeholder={GUID_PLACEHOLDER}
            error={errors.tenantId}
            autoComplete="off"
            spellCheck={false}
            maxLength={36}
          />
          <Field
            label={t('appIdClientId')}
            mono
            value={form.clientId}
            onChange={(e) => set('clientId', e.target.value)}
            placeholder={GUID_PLACEHOLDER}
            error={errors.clientId}
            autoComplete="off"
            spellCheck={false}
            maxLength={36}
          />
          <Field
            label={t('clientSecret')}
            mono
            type="password"
            autoComplete="new-password"
            value={form.clientSecret}
            onChange={(e) => set('clientSecret', e.target.value)}
            placeholder={s.secretSet ? t('stored') : ''}
            hint={
              willDropSecret
                ? t('tenantAppOrSubscription')
                : s.secretSet
                  ? t('storedLeaveEmptyUnchanged')
                  : t('noneStoredYet')
            }
            error={errors.clientSecret}
            maxLength={200}
            spellCheck={false}
          />
          <Field
            label={t('subscriptionId')}
            mono
            value={form.subscriptionId}
            onChange={(e) => set('subscriptionId', e.target.value)}
            placeholder={GUID_PLACEHOLDER}
            error={errors.subscriptionId}
            autoComplete="off"
            spellCheck={false}
            maxLength={36}
          />
          <Field
            label={t('resourceGroup')}
            mono
            value={form.resourceGroup}
            onChange={(e) => set('resourceGroup', e.target.value)}
            placeholder="homelab-zentrale"
            hint={t('theAppNeedsThe')}
            error={errors.resourceGroup}
            autoComplete="off"
            spellCheck={false}
            maxLength={90}
          />
          <SelectField
            label={t('region')}
            value={form.region}
            onChange={(e) => set('region', e.target.value as AzureRegion)}
            options={regionOptions}
            hint={t('defaultForNewServers')}
          />
          <Field
            label={t('tailscaleAuthKey')}
            mono
            type="password"
            autoComplete="new-password"
            value={form.tailscaleAuthKey}
            onChange={(e) => set('tailscaleAuthKey', e.target.value)}
            placeholder={s.tailscaleKeySet ? t('stored') : 'tskey-auth-…'}
            hint={s.tailscaleKeySet ? t('storedLeaveEmptyUnchanged') : t('appliesToAllProviders')}
            error={errors.tailscaleAuthKey}
            maxLength={220}
            spellCheck={false}
          />
        </div>
        <p className="app-text">{t('guideDocsOffeneFragen')}</p>
        {err ? <FormError title={err} /> : null}
        {notice ? <Alert tone="ok" title={notice} /> : null}
        <div className="hz-form-actions">
          <Button
            icon="refresh"
            disabled={busy || !complete}
            onClick={() => {
              setNotice(null);
              test.mutate();
            }}
          >
            {test.isPending ? t('testing') : t('testConnection')}
          </Button>
          <Button type="submit" variant="secondary" disabled={busy}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
    </Tile>
  );
}

/** Status first: verbunden / Fehler with the fixed text / not complete. */
export function AzureStatusLine({
  settings: s,
  now,
}: {
  settings: AzureSettings;
  now: Date;
}): ReactElement {
  const t = useT(cloudDict);
  const st = azureStatus(s);
  const last = s.lastOkAt ? new Date(s.lastOkAt) : null;
  let text: string;
  if (s.status === 'ok')
    text = t('azureConnected', { v: last ? t('lastChecked', { ago: formatAgo(last, now) }) : '' });
  else if (s.status === 'error')
    text = t('azureError', {
      v: s.error ?? t('unexpectedAnswerFromAzure'),
      v2: last ? t('lastOk', { ago: formatAgo(last, now) }) : '',
    });
  else text = t('azureIsNotSet');
  return (
    <p className="app-cost-budget" data-testid="azure-status">
      <StatusDot status={st.status} label={st.label} className="app-status-auto" />
      <span>{text}</span>
    </p>
  );
}

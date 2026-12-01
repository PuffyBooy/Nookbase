import type { CloudOverview, CloudProviderSettings } from '@hz/shared';
import { cloudRegionInfo } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { TextareaField } from '../../components/TextareaField.js';
import { isApiError } from '../../lib/api.js';
import { cloudKey, formatEurHour, sizeSpec } from '../../lib/cloud.js';
import {
  billedWhileOffText,
  buildProviderPatch,
  fetchProviderPrices,
  providerKey,
  providerName,
  providerPricesKey,
  providerStatus,
  providerToForm,
  removeProvider,
  saveProvider,
  testProvider,
  type ProviderForm,
  type ProviderFormErrors,
} from '../../lib/cloud-providers.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import { tr, useT } from '../../i18n/dict.js';
import { cloudDict } from './i18n.js';

const t = tr(cloudDict);

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

const TOKEN_LABEL = {
  get hetzner() {
    return t('apiTokenReadAnd');
  },
  digitalocean: 'Personal Access Token',
  vultr: 'API-Key',
} as const;

/**
 * Account of one extra provider (M33, own module): token or OCI identity with key, default
 * region and the sizes that may be ordered. Secrets are write-only; changing them asks for
 * a code. "Zugang entfernen" also asks for a code and is refused while servers exist.
 */
export function ProviderTile({
  settings: s,
  now,
}: {
  settings: CloudProviderSettings;
  now: Date;
}): ReactElement {
  const t = useT(cloudDict);
  const qc = useQueryClient();
  const p = s.provider;
  const [form, setForm] = useState<ProviderForm>(() => providerToForm(s));
  const [errors, setErrors] = useState<ProviderFormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);

  const apply = (next: CloudProviderSettings): void => {
    qc.setQueryData(providerKey(p), next);
    qc.setQueryData<CloudOverview>(cloudKey, (old) =>
      old ? { ...old, providers: old.providers.map((x) => (x.provider === p ? next : x)) } : old,
    );
    void qc.invalidateQueries({ queryKey: cloudKey });
  };
  const save = useMutation({
    mutationFn: (body: Parameters<typeof saveProvider>[1]) => saveProvider(p, body),
    onSuccess: (next) => {
      apply(next);
      setForm(providerToForm(next));
      setNotice(t('saved'));
    },
  });
  const test = useMutation({
    mutationFn: () => testProvider(p),
    onSuccess: (next) => {
      apply(next);
      setNotice(next.status === 'ok' ? t('connectionWorks') : null);
    },
  });
  const remove = useMutation({
    mutationFn: () => removeProvider(p),
    onSuccess: () => {
      setRemoving(false);
      setForm((f) => ({ ...f, apiToken: '', privateKey: '' }));
      void qc.invalidateQueries({ queryKey: cloudKey });
    },
  });

  // Sizes of the default region for the allowlist (only with a working account).
  const q = { region: s.region, publicIp: true };
  const prices = useQuery({
    queryKey: providerPricesKey(p, q),
    queryFn: ({ signal }) => fetchProviderPrices(p, q, signal),
    enabled: s.status === 'ok',
    staleTime: 60_000,
  });

  const set = <K extends keyof ProviderForm>(k: K, v: ProviderForm[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
    setNotice(null);
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = buildProviderPatch(s, form);
    setErrors(res.errors);
    if (Object.keys(res.errors).length) return;
    if (Object.keys(res.patch).length === 0) {
      setNotice(t('nothingChanged'));
      return;
    }
    save.mutate(res.patch);
  }

  const st = providerStatus(s);
  const busy = save.isPending || test.isPending;
  const err = shownError(save.error) ?? shownError(test.error);
  const regions = cloudRegionInfo(p).map((r) => ({ value: r.id, label: r.label }));
  const secretHint = s.secretSet ? t('storedLeaveEmptyUnchanged') : t('noneStoredYet');
  const sizes = prices.data?.sizes ?? [];

  return (
    <Tile
      title={`${providerName(p)}-Zugang`}
      icon="lock"
      status={st.status}
      statusLabel={st.label}
      span={2}
    >
      <ProviderStatusLine settings={s} now={now} />
      <form className="hz-form" onSubmit={submit} noValidate data-testid={`provider-form-${p}`}>
        <div className="app-fields">
          {p === 'oracle' ? (
            <>
              <Field
                label={t('tenancyOcid')}
                mono
                value={form.tenancyId}
                onChange={(e) => set('tenancyId', e.target.value)}
                placeholder="ocid1.tenancy.oc1..…"
                error={errors.tenancyId}
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
              />
              <Field
                label={t('userOcid')}
                mono
                value={form.userId}
                onChange={(e) => set('userId', e.target.value)}
                placeholder="ocid1.user.oc1..…"
                error={errors.userId}
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
              />
              <Field
                label={t('compartmentOcid')}
                mono
                value={form.compartmentId}
                onChange={(e) => set('compartmentId', e.target.value)}
                placeholder="ocid1.compartment.oc1..…"
                hint={t('aCompartmentJustFor')}
                error={errors.compartmentId}
                autoComplete="off"
                spellCheck={false}
                maxLength={200}
              />
              <TextareaField
                label={t('privateApiKeyPem')}
                value={form.privateKey}
                onChange={(e) => set('privateKey', e.target.value)}
                placeholder={s.secretSet ? t('stored') : '-----BEGIN PRIVATE KEY-----'}
                hint={
                  s.fingerprint
                    ? `${secretHint} · Fingerabdruck ${s.fingerprint}`
                    : t('rsaWithoutAPassword', { secretHint })
                }
                error={errors.privateKey}
                autoComplete="off"
                spellCheck={false}
                rows={4}
              />
            </>
          ) : (
            <Field
              label={TOKEN_LABEL[p]}
              mono
              type="password"
              autoComplete="new-password"
              value={form.apiToken}
              onChange={(e) => set('apiToken', e.target.value)}
              placeholder={s.secretSet ? t('stored') : ''}
              hint={secretHint}
              error={errors.apiToken}
              maxLength={120}
              spellCheck={false}
            />
          )}
          <SelectField
            label={t('region')}
            value={form.region}
            onChange={(e) => set('region', e.target.value)}
            options={regions}
            hint={t('defaultForNewServers2')}
          />
        </div>
        {sizes.length ? (
          <fieldset className="app-fieldset" data-testid={`provider-sizes-${p}`}>
            <legend className="hz-label">{t('allowedSizesNoneChosen')}</legend>
            <div className="app-size-checks">
              {sizes.map((o) => (
                <label key={o.size} className="app-check">
                  <input
                    type="checkbox"
                    checked={form.allowedSizes.includes(o.size)}
                    onChange={(e) =>
                      set(
                        'allowedSizes',
                        e.target.checked
                          ? [...form.allowedSizes, o.size]
                          : form.allowedSizes.filter((x) => x !== o.size),
                      )
                    }
                  />
                  <span>
                    {o.size} · {sizeSpec(o)} · {formatEurHour(o.cost.runningEurPerHour)}
                    {o.freeTier ? ' · Free-Tier' : ''}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
        {s.billedWhileOff ? <p className="app-foot-text">{billedWhileOffText()}</p> : null}
        <p className="app-text">{t('guideDocsM33Cloud')}</p>
        {err ? <FormError title={err} /> : null}
        {notice ? <Alert tone="ok" title={notice} /> : null}
        <div className="hz-form-actions">
          {s.secretSet ? (
            <Button variant="ghost" disabled={busy} onClick={() => setRemoving(true)}>
              {t('removeAccess')}
            </Button>
          ) : null}
          <Button
            icon="refresh"
            disabled={busy || !s.secretSet}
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
      {removing ? (
        <ConfirmDialog
          title={t('removeAccess2', { providerName: providerName(p) })}
          action={t('remove')}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setRemoving(false)}
        >
          {t('theHubForgetsThe')}
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

export function ProviderStatusLine({
  settings: s,
  now,
}: {
  settings: CloudProviderSettings;
  now: Date;
}): ReactElement {
  const t = useT(cloudDict);
  const st = providerStatus(s);
  const name = providerName(s.provider);
  const last = s.lastOkAt ? new Date(s.lastOkAt) : null;
  let text: string;
  if (s.status === 'ok')
    text = `${name} verbunden${last ? t('lastChecked', { ago: formatAgo(last, now) }) : ''}.`;
  else if (s.status === 'error')
    text = `${name}-Fehler: ${s.error ?? t('unexpectedAnswerFromThe')}${last ? t('lastOk', { ago: formatAgo(last, now) }) : ''}.`;
  else text = t('isNotSetUp', { name });
  return (
    <p className="app-cost-budget" data-testid={`provider-status-${s.provider}`}>
      <StatusDot status={st.status} label={st.label} className="app-status-auto" />
      <span>{text}</span>
    </p>
  );
}

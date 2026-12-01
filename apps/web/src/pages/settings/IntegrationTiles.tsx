import { useT } from '../../i18n/dict.js';
import { settingsIntegrationsDict } from './i18n-integrations.js';
import {
  INTEGRATIONS,
  type DnsFilterVariant,
  type IntegrationId,
  type IntegrationSettings,
  type Modules,
} from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useLocation } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { TextareaField } from '../../components/TextareaField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  CERT_COMPARE_HINT,
  INTEGRATION_ICON,
  INTEGRATION_TITLE,
  SECRET_HINT,
  urlNote,
  URL_PLACEHOLDER,
  VARIANT_LABEL,
  buildIntegrationPatch,
  certTrustOffered,
  deleteIntegrationSettings,
  fingerprintLines,
  hasErrors,
  integrationSettingsKey,
  integrationStatusText,
  integrationTileStatus,
  integrationToForm,
  lastOkText,
  probeIntegrationCert,
  saveIntegrationSettings,
  secretLabel,
  testIntegration,
  trustIntegrationCert,
  useIntegrationSettings,
  usernameLabel,
  type IntegrationForm,
  type IntegrationFormErrors,
} from '../../lib/integrations.js';
import { formatDateTime } from '../../lib/format.js';
import { dnsFilterStatusKey, fritzStatusKey } from '../../lib/network.js';
import { kumaMonitorsKey } from '../../lib/kuma.js';
import { proxmoxGuestsKey } from '../../lib/proxmox.js';

/** The user closed the step-up dialog: no error line for that. */
function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/** Data queries of an integration, refetched after a settings change. */
const DATA_KEY: Record<IntegrationId, readonly string[]> = {
  proxmox: proxmoxGuestsKey,
  dnsfilter: dnsFilterStatusKey,
  fritzbox: fritzStatusKey,
  uptimekuma: kumaMonitorsKey,
};

export const anchorOf = (id: IntegrationId): string => `anbindung-${id}`;

/** Integrations whose module is on, in contract order. */
export function enabledIntegrations(modules: Modules): IntegrationId[] {
  return INTEGRATIONS.filter((id) => modules[id]);
}

/**
 * Einstellungen → Anbindungen (SPEC 16): one tile per switched-on integration. The
 * group heading is the anchor `#anbindungen`; each tile has `#anbindung-<id>`.
 */
export function IntegrationTiles({ modules }: { modules: Modules }): ReactElement | null {
  const ids = enabledIntegrations(modules);
  if (!ids.length) return null;
  return (
    <>
      {ids.map((id) => (
        <IntegrationTile key={id} id={id} />
      ))}
    </>
  );
}

export function IntegrationTile({ id }: { id: IntegrationId }): ReactElement {
  const t = useT(settingsIntegrationsDict);
  const { query } = useIntegrationSettings(id);
  const { hash } = useLocation();
  const anchor = useRef<HTMLDivElement>(null);
  const s = query.data;
  useEffect(() => {
    if (hash === `#${anchorOf(id)}` && s) anchor.current?.scrollIntoView({ block: 'start' });
  }, [hash, s, id]);

  return (
    <div id={anchorOf(id)} ref={anchor} className="app-anchor">
      {s ? (
        <IntegrationForm id={id} settings={s} />
      ) : (
        <Tile title={INTEGRATION_TITLE[id]} icon={INTEGRATION_ICON[id]}>
          {query.isError ? (
            <FormError title={errorText(query.error)} />
          ) : (
            <p className="app-empty">{t('loadingName', { name: INTEGRATION_TITLE[id] })}</p>
          )}
        </Tile>
      )}
    </div>
  );
}

export function IntegrationForm({
  id,
  settings: s,
}: {
  id: IntegrationId;
  settings: IntegrationSettings;
}): ReactElement {
  const t = useT(settingsIntegrationsDict);
  const qc = useQueryClient();
  const [form, setForm] = useState<IntegrationForm>(() => integrationToForm(s));
  const [errors, setErrors] = useState<IntegrationFormErrors>({});
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState<'saved' | 'tested' | null>(null);

  const apply = (next: IntegrationSettings): void => {
    qc.setQueryData(integrationSettingsKey(id), next);
    void qc.invalidateQueries({ queryKey: DATA_KEY[id] });
  };
  const save = useMutation({
    mutationFn: (body: Parameters<typeof saveIntegrationSettings>[1]) =>
      saveIntegrationSettings(id, body),
    onSuccess: (next) => {
      apply(next);
      setForm(integrationToForm(next));
      setNotice('saved');
    },
  });
  const test = useMutation({
    mutationFn: () => testIntegration(id),
    onSuccess: (next) => {
      apply(next);
      setNotice('tested');
    },
  });
  const remove = useMutation({
    mutationFn: () => deleteIntegrationSettings(id),
    onSuccess: () => {
      setRemoving(false);
      setForm({ ...integrationToForm(s), url: '', username: '' });
      setNotice(null);
      void qc.invalidateQueries({ queryKey: integrationSettingsKey(id) });
      void qc.invalidateQueries({ queryKey: DATA_KEY[id] });
    },
  });

  const set = <K extends keyof IntegrationForm>(k: K, v: IntegrationForm[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setNotice(null);
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { patch, errors: next } = buildIntegrationPatch(id, s, form);
    setErrors(next);
    if (hasErrors(next) || Object.keys(patch).length === 0) return;
    save.mutate(patch);
  }

  const variant: DnsFilterVariant | null = id === 'dnsfilter' ? form.variant : null;
  const userLabel = usernameLabel(id, variant);
  const configured = s.url !== null || s.secretSet;
  const busy = save.isPending || test.isPending || remove.isPending;
  const err = shownError(save.error) ?? shownError(test.error);

  return (
    <Tile
      title={INTEGRATION_TITLE[id]}
      icon={INTEGRATION_ICON[id]}
      status={integrationTileStatus(s)}
      statusLabel={integrationStatusText(s)}
    >
      <IntegrationStatus settings={s} />
      {certTrustOffered(s) ? <CertTrust id={id} settings={s} onTrusted={apply} /> : null}
      <form className="hz-form" onSubmit={submit} noValidate>
        {id === 'dnsfilter' ? (
          <SelectField
            label={t('system')}
            value={form.variant}
            onChange={(e) => set('variant', e.target.value as DnsFilterVariant)}
            options={(['pihole', 'adguard'] as const).map((v) => ({
              value: v,
              label: VARIANT_LABEL[v],
            }))}
          />
        ) : null}
        <Field
          label={t('address')}
          mono
          value={form.url}
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          maxLength={200}
          placeholder={URL_PLACEHOLDER[id]}
          onChange={(e) => set('url', e.target.value)}
          hint={urlNote()}
          error={errors.url}
        />
        {userLabel ? (
          <Field
            label={userLabel}
            mono
            value={form.username}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={120}
            placeholder={id === 'proxmox' ? 'hz@pve!zentrale' : 'admin'}
            onChange={(e) => set('username', e.target.value)}
            hint={
              id === 'fritzbox'
                ? t('fritzUserHint')
                : id === 'proxmox'
                  ? t('proxmoxUserHint')
                  : undefined
            }
            error={errors.username}
          />
        ) : null}
        <Field
          label={secretLabel(id, variant)}
          mono
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          maxLength={500}
          value={form.secret}
          placeholder={s.secretSet ? t('set') : ''}
          onChange={(e) => set('secret', e.target.value)}
          hint={s.secretSet ? t('secretKeep') : t('secretNewHint', { hint: SECRET_HINT[id] })}
          error={errors.secret}
        />
        <TextareaField
          label={t('caLabel')}
          value={form.caCert}
          rows={3}
          spellCheck={false}
          autoComplete="off"
          maxLength={12_000}
          placeholder={s.caSet ? t('set') : '-----BEGIN CERTIFICATE-----'}
          onChange={(e) => set('caCert', e.target.value)}
          hint={s.caSet ? t('caKeep') : id === 'proxmox' ? t('caProxmox') : t('caNever')}
          error={errors.caCert}
        />
        {s.caSet ? (
          <label className="app-check app-check-line">
            <input
              type="checkbox"
              checked={form.removeCa}
              onChange={(e) => set('removeCa', e.target.checked)}
            />
            <span>{t('removeCa')}</span>
          </label>
        ) : null}
        {err ? <FormError title={err} /> : null}
        {notice === 'saved' && !save.isPending ? (
          <Alert tone="ok" title={t('saved')}>
            {s.status === 'ok' ? t('answers', { name: INTEGRATION_TITLE[id] }) : t('testHint')}
          </Alert>
        ) : null}
        {notice === 'tested' && !test.isPending ? (
          s.status === 'ok' ? (
            <Alert tone="ok" title={t('connOk')} />
          ) : (
            <Alert tone="crit" title={integrationStatusText(s)} />
          )
        ) : null}
        <div className="hz-form-actions">
          {configured ? (
            <Button variant="danger" disabled={busy} onClick={() => setRemoving(true)}>
              {t('remove')}
            </Button>
          ) : null}
          <Button
            icon="refresh"
            disabled={busy || !s.url || !s.secretSet}
            onClick={() => {
              setNotice(null);
              test.mutate();
            }}
          >
            {t('testConn')}
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {t('save')}
          </Button>
        </div>
      </form>
      {removing ? (
        <Dialog
          open
          onClose={() => setRemoving(false)}
          title={t('removeAccess', { name: INTEGRATION_TITLE[id] })}
        >
          <div className="hz-dialog-body">
            <p className="hz-dialog-text">{t('removeText')}</p>
            {shownError(remove.error) ? <FormError title={shownError(remove.error) ?? ''} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={() => setRemoving(false)} data-autofocus="">
                {t('cancel')}
              </Button>
              <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                {t('remove')}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </Tile>
  );
}

/** Status line: OK / Fehler: text / nicht eingerichtet, last OK, what is stored. */
export function IntegrationStatus({
  settings: s,
  now,
}: {
  settings: IntegrationSettings;
  now?: Date;
}): ReactElement {
  const t = useT(settingsIntegrationsDict);
  return (
    <dl className="app-kv">
      <dt>{t('status')}</dt>
      <dd>
        <StatusDot status={integrationTileStatus(s) ?? 'off'} label={integrationStatusText(s)} />
      </dd>
      <dt>{t('lastOk')}</dt>
      <dd>{lastOkText(s, now)}</dd>
      <dt>{t('credentials')}</dt>
      <dd>
        {s.secretSet ? t('set') : t('notSet')}
        {s.certPin !== null ? t('certPinned') : s.caSet ? t('ownCa') : ''}
      </dd>
    </dl>
  );
}

/**
 * Trust on first use for a self-signed certificate (FRITZ!Box, Proxmox …):
 * shows what the server presents, the admin compares the fingerprint and pins
 * it (step-up). Verification is never switched off.
 */
export function CertTrust({
  id,
  settings: s,
  onTrusted,
}: {
  id: IntegrationId;
  settings: IntegrationSettings;
  onTrusted: (next: IntegrationSettings) => void;
}): ReactElement {
  const t = useT(settingsIntegrationsDict);
  const [open, setOpen] = useState(false);
  const probe = useMutation({ mutationFn: () => probeIntegrationCert(id) });
  const trust = useMutation({
    mutationFn: (fingerprint: string) => trustIntegrationCert(id, fingerprint),
    onSuccess: (next) => {
      onTrusted(next);
      setOpen(false);
    },
  });
  const p = probe.data;
  const changed = s.error === 'Zertifikat hat sich geändert, bitte neu bestätigen';
  const pinned = s.certPin !== null && !changed;
  return (
    <>
      {pinned ? null : (
        <Alert
          tone={changed ? 'crit' : 'warn'}
          title={changed ? t('certChanged') : t('selfSignedQ')}
        >
          {changed ? t('certChangedText', { name: INTEGRATION_TITLE[id] }) : t('selfSignedText')}
        </Alert>
      )}
      <div className="hz-form-actions">
        <Button
          icon="lock"
          disabled={probe.isPending}
          onClick={() => {
            trust.reset();
            setOpen(true);
            probe.mutate();
          }}
        >
          {t('showCert')}
        </Button>
      </div>
      {open ? (
        <Dialog
          open
          onClose={() => setOpen(false)}
          title={t('certOf', { name: INTEGRATION_TITLE[id] })}
        >
          <div className="hz-dialog-body">
            {probe.isPending ? <p className="hz-dialog-text">{t('connecting')}</p> : null}
            {shownError(probe.error) ? <FormError title={shownError(probe.error) ?? ''} /> : null}
            {p ? (
              <>
                <dl className="app-kv">
                  <dt>{t('issuedTo')}</dt>
                  <dd className="hz-mono">{p.subject}</dd>
                  {p.altNames.length ? (
                    <>
                      <dt>{t('names')}</dt>
                      <dd className="hz-mono">{p.altNames.join(', ')}</dd>
                    </>
                  ) : null}
                  <dt>{t('issuer')}</dt>
                  <dd className="hz-mono">{p.selfSigned ? t('selfSigned') : p.issuer}</dd>
                  <dt>{t('validTo')}</dt>
                  <dd>{formatDateTime(new Date(p.validTo))}</dd>
                  <dt>{t('fingerprint')}</dt>
                  <dd className="hz-mono">
                    {fingerprintLines(p.fingerprint).map((l, i) => (
                      <span key={i}>
                        {i > 0 ? <br /> : null}
                        {l}
                      </span>
                    ))}
                  </dd>
                </dl>
                <p className="hz-dialog-text">
                  {p.pinned
                    ? t('alreadyPinned')
                    : p.trusted
                      ? t('alreadyValid')
                      : CERT_COMPARE_HINT[id]}
                </p>
              </>
            ) : null}
            {shownError(trust.error) ? <FormError title={shownError(trust.error) ?? ''} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={() => setOpen(false)} data-autofocus="">
                {t('cancel')}
              </Button>
              {p && !p.pinned && !p.trusted ? (
                <Button
                  variant="primary"
                  disabled={trust.isPending}
                  onClick={() => trust.mutate(p.fingerprint)}
                >
                  {t('trust')}
                </Button>
              ) : null}
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

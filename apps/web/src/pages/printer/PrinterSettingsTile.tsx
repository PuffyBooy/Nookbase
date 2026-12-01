import type { PrinterModel, PrinterProbeResponse } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { fingerprintLines } from '../../lib/integrations.js';
import {
  createPrinter,
  deletePrinter,
  MODEL_OPTIONS,
  PRINTER_MODELS,
  printersKey,
  probePrinter,
  trustPrinter,
  updatePrinter,
  type PrinterView,
} from '../../lib/printer.js';
import { tr, useT } from '../../i18n/dict.js';
import { printerDict } from './i18n.js';

const tx = tr(printerDict);

const shown = (err: unknown): string | null =>
  err && !isApiError(err, 'step_up_required') ? errorText(err) : null;

interface Form {
  name: string;
  model: PrinterModel;
  serverId: string;
  host: string;
  serial: string;
  accessCode: string;
  controlEnabled: boolean;
  /** Friends' jobs per share link and week, as typed (0 = off). */
  friendJobs: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Same rules as the core: private IPv4, serial, code. */
export function formErrors(f: Form, codeRequired: boolean): Partial<Record<keyof Form, string>> {
  const e: Partial<Record<keyof Form, string>> = {};
  if (!f.name.trim() || f.name.length > 40) e.name = tx('nameRange');
  if (!f.serverId) e.serverId = tx('chooseServer');
  const [a, b] = f.host.split('.').map(Number);
  const priv =
    IPV4.test(f.host) &&
    (a === 10 || (a === 172 && (b ?? 0) >= 16 && (b ?? 0) <= 31) || (a === 192 && b === 168));
  if (!priv) e.host = tx('hostError');
  if (!/^[A-Z0-9]{8,20}$/.test(f.serial)) e.serial = tx('serialError');
  if ((codeRequired || f.accessCode !== '') && !/^[A-Za-z0-9]{6,16}$/.test(f.accessCode)) {
    e.accessCode = tx('codeError');
  }
  if (!/^\d{1,2}$/.test(f.friendJobs) || Number(f.friendJobs) > 20)
    e.friendJobs = tx('friendRange');
  return e;
}

/**
 * Add or edit a printer, confirm its certificate (trust on first use) and delete it.
 * The access code is write-only: never shown, empty = unchanged.
 */
export function PrinterSettingsTile({ p }: { p: PrinterView | null }): ReactElement {
  const t = useT(printerDict);
  const qc = useQueryClient();
  const servers = useServers();
  const [form, setForm] = useState<Form>(() => ({
    name: p?.name ?? 'Bambu P2S',
    model: p?.model ?? 'p2s',
    serverId: p?.serverId ?? '',
    host: p?.host ?? '',
    serial: p?.serial ?? '',
    accessCode: '',
    controlEnabled: p?.controlEnabled ?? false,
    friendJobs: String(p?.friendJobsPerWeek ?? 0),
  }));
  const [errors, setErrors] = useState<Partial<Record<keyof Form, string>>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [probe, setProbe] = useState<PrinterProbeResponse | null>(null);
  const [removing, setRemoving] = useState(false);
  const refresh = () => void qc.invalidateQueries({ queryKey: printersKey });

  const save = useMutation({
    mutationFn: async () => {
      const { accessCode, friendJobs, ...rest } = form;
      const friendJobsPerWeek = Number(friendJobs);
      if (!p) return createPrinter({ ...rest, accessCode, camera: null, friendJobsPerWeek });
      return updatePrinter(p.id, {
        ...rest,
        friendJobsPerWeek,
        ...(accessCode ? { accessCode } : {}),
      });
    },
    onSuccess: () => {
      setForm((f) => ({ ...f, accessCode: '' }));
      setNotice(tx('saved'));
      refresh();
    },
  });
  const check = useMutation({
    mutationFn: () => probePrinter(p?.id ?? ''),
    onSuccess: setProbe,
  });
  const trust = useMutation({
    mutationFn: () =>
      trustPrinter(p?.id ?? '', {
        mqtt: probe?.mqtt?.fingerprint ?? '',
        ftps: probe?.ftps?.fingerprint ?? null,
        camera: probe?.camera?.fingerprint ?? null,
      }),
    onSuccess: () => {
      setProbe(null);
      setNotice(tx('trusted'));
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => deletePrinter(p?.id ?? ''),
    onSuccess: refresh,
  });

  const set = <K extends keyof Form>(k: K, v: Form[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
    setNotice(null);
  };
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const errs = formErrors(form, !p || !p.accessCodeSet);
    setErrors(errs);
    if (Object.keys(errs).length === 0) save.mutate();
  };
  const deviceChanged = !!p && (form.host !== p.host || form.serial !== p.serial);
  const err = shown(save.error) ?? shown(check.error) ?? shown(trust.error) ?? shown(remove.error);
  const profile = PRINTER_MODELS[form.model];

  return (
    <Tile title={p ? t('settingsTitle', { name: p.name }) : t('setupTitle')} icon="lock" span={2}>
      <form className="hz-form" onSubmit={submit} noValidate data-testid="printer-form">
        <div className="app-fields">
          <Field
            label={t('name')}
            value={form.name}
            maxLength={40}
            onChange={(e) => set('name', e.target.value)}
            error={errors.name}
          />
          <SelectField
            label={t('model')}
            value={form.model}
            options={MODEL_OPTIONS}
            onChange={(e) => set('model', e.target.value as PrinterModel)}
            hint={profile.verified ? undefined : t('modelUnverified')}
          />
          <SelectField
            label={t('server')}
            value={form.serverId}
            options={[
              { value: '', label: t('chooseServer') },
              ...(servers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
            ]}
            onChange={(e) => set('serverId', e.target.value)}
            hint={t('serverHint')}
            error={errors.serverId}
          />
          <Field
            label={t('ip')}
            mono
            value={form.host}
            onChange={(e) => set('host', e.target.value.trim())}
            placeholder="192.168.1.50"
            hint={t('ipHint')}
            error={errors.host}
            autoComplete="off"
          />
          <Field
            label={t('serial')}
            mono
            value={form.serial}
            onChange={(e) => set('serial', e.target.value.trim().toUpperCase())}
            hint={t('serialHint')}
            error={errors.serial}
            autoComplete="off"
          />
          <Field
            label={t('accessCode')}
            mono
            type="password"
            autoComplete="new-password"
            value={form.accessCode}
            onChange={(e) => set('accessCode', e.target.value.trim())}
            placeholder={p?.accessCodeSet ? t('stored') : ''}
            hint={
              deviceChanged
                ? t('deviceChanged')
                : p?.accessCodeSet
                  ? t('storedKeep')
                  : t('codeHint')
            }
            error={errors.accessCode}
            maxLength={16}
          />
          <Field
            label={t('friendJobs')}
            mono
            inputMode="numeric"
            value={form.friendJobs}
            onChange={(e) => set('friendJobs', e.target.value.trim())}
            hint={t('friendHint')}
            error={errors.friendJobs}
            maxLength={2}
          />
        </div>
        <label className="app-check app-check-line">
          <input
            type="checkbox"
            checked={form.controlEnabled}
            onChange={(e) => set('controlEnabled', e.target.checked)}
          />
          <span>{t('allowControl')}</span>
        </label>
        {err ? <FormError title={err} /> : null}
        {notice ? <Alert tone="ok" title={notice} /> : null}
        <div className="hz-form-actions">
          {p ? (
            <Button variant="danger" onClick={() => setRemoving(true)}>
              {t('remove')}
            </Button>
          ) : null}
          {p ? (
            <Button
              icon="lock"
              disabled={check.isPending || !p.accessCodeSet}
              onClick={() => check.mutate()}
            >
              {check.isPending ? t('checking') : p.pins.mqtt ? t('recheck') : t('fetchCert')}
            </Button>
          ) : null}
          <Button type="submit" variant={p ? 'secondary' : 'primary'} disabled={save.isPending}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
      {p && !p.pins.mqtt && !probe ? <p className="app-text">{t('afterSave')}</p> : null}
      {probe ? (
        <div className="app-rows" data-testid="printer-probe">
          {(['mqtt', 'ftps', 'camera'] as const).map((k) => {
            const c = probe[k];
            return (
              <dl className="app-kv" key={k}>
                <dt>
                  {k === 'mqtt'
                    ? t('portControl')
                    : k === 'ftps'
                      ? t('portStorage')
                      : p?.camera === 'rtsps'
                        ? t('portCamera322')
                        : t('portCamera6000')}
                </dt>
                <dd>
                  {c ? t('issuedBy', { subject: c.subject, issuer: c.issuer }) : t('unreachable')}
                </dd>
                {c ? (
                  <>
                    <dt>SHA-256</dt>
                    <dd>
                      {fingerprintLines(c.fingerprint).map((l) => (
                        <span key={l} className="app-printer-fp">
                          {l}
                        </span>
                      ))}
                    </dd>
                  </>
                ) : null}
              </dl>
            );
          })}
          <div className="app-actions">
            <Button
              variant="primary"
              icon="check"
              disabled={trust.isPending || !probe.mqtt}
              onClick={() => trust.mutate()}
            >
              {t('trust')}
            </Button>
            <Button variant="ghost" onClick={() => setProbe(null)}>
              {t('discard')}
            </Button>
          </div>
        </div>
      ) : null}
      {removing && p ? (
        <ConfirmDialog
          title={t('removeQ', { name: p.name })}
          action={t('remove')}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setRemoving(false)}
        >
          {t('removeText')}
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

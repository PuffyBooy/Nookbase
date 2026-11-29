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
  if (!f.name.trim() || f.name.length > 40) e.name = '1 bis 40 Zeichen';
  if (!f.serverId) e.serverId = 'Server wählen';
  const [a, b] = f.host.split('.').map(Number);
  const priv =
    IPV4.test(f.host) &&
    (a === 10 || (a === 172 && (b ?? 0) >= 16 && (b ?? 0) <= 31) || (a === 192 && b === 168));
  if (!priv) e.host = 'IPv4-Adresse im Heimnetz, z. B. 192.168.1.50';
  if (!/^[A-Z0-9]{8,20}$/.test(f.serial)) e.serial = '8 bis 20 Großbuchstaben oder Ziffern';
  if ((codeRequired || f.accessCode !== '') && !/^[A-Za-z0-9]{6,16}$/.test(f.accessCode)) {
    e.accessCode = 'Zugangscode vom Drucker (Einstellungen → Netzwerk)';
  }
  if (!/^\d{1,2}$/.test(f.friendJobs) || Number(f.friendJobs) > 20) e.friendJobs = '0 bis 20';
  return e;
}

/**
 * Add or edit a printer, confirm its certificate (trust on first use) and delete it.
 * The access code is write-only: never shown, empty = unchanged.
 */
export function PrinterSettingsTile({ p }: { p: PrinterView | null }): ReactElement {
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
      setNotice('Gespeichert.');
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
      setNotice('Zertifikat bestätigt. Die Zentrale verbindet sich jetzt.');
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
    <Tile title={p ? `${p.name}: Einstellungen` : '3D-Drucker einrichten'} icon="lock" span={2}>
      <form className="hz-form" onSubmit={submit} noValidate data-testid="printer-form">
        <div className="app-fields">
          <Field
            label="Name"
            value={form.name}
            maxLength={40}
            onChange={(e) => set('name', e.target.value)}
            error={errors.name}
          />
          <SelectField
            label="Modell"
            value={form.model}
            options={MODEL_OPTIONS}
            onChange={(e) => set('model', e.target.value as PrinterModel)}
            hint={profile.verified ? undefined : 'Protokoll an diesem Modell noch nicht geprüft.'}
          />
          <SelectField
            label="Server im selben Netz"
            value={form.serverId}
            options={[
              { value: '', label: 'Server wählen' },
              ...(servers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
            ]}
            onChange={(e) => set('serverId', e.target.value)}
            hint="Sein Agent verbindet sich mit dem Drucker."
            error={errors.serverId}
          />
          <Field
            label="IP-Adresse"
            mono
            value={form.host}
            onChange={(e) => set('host', e.target.value.trim())}
            placeholder="192.168.1.50"
            hint="Am besten im Router fest vergeben."
            error={errors.host}
            autoComplete="off"
          />
          <Field
            label="Seriennummer"
            mono
            value={form.serial}
            onChange={(e) => set('serial', e.target.value.trim().toUpperCase())}
            hint="Am Drucker: Einstellungen → Gerät"
            error={errors.serial}
            autoComplete="off"
          />
          <Field
            label="Zugangscode (LAN)"
            mono
            type="password"
            autoComplete="new-password"
            value={form.accessCode}
            onChange={(e) => set('accessCode', e.target.value.trim())}
            placeholder={p?.accessCodeSet ? 'gespeichert' : ''}
            hint={
              deviceChanged
                ? 'IP oder Seriennummer geändert: Code und Zertifikat werden verworfen, bitte neu eintragen.'
                : p?.accessCodeSet
                  ? 'gespeichert · leer lassen = unverändert'
                  : 'Am Drucker: Einstellungen → Netzwerk → LAN-Modus'
            }
            error={errors.accessCode}
            maxLength={16}
          />
          <Field
            label="Druckaufträge von Freunden pro Woche"
            mono
            inputMode="numeric"
            value={form.friendJobs}
            onChange={(e) => set('friendJobs', e.target.value.trim())}
            hint="Pro Freigabe-Link mit Recht „3D-Druck anfragen“. 0 = aus. Du gibst jeden Druck frei."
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
          <span>
            Steuern erlauben (am Drucker sind LAN-Modus und Entwicklermodus eingeschaltet)
          </span>
        </label>
        {err ? <FormError title={err} /> : null}
        {notice ? <Alert tone="ok" title={notice} /> : null}
        <div className="hz-form-actions">
          {p ? (
            <Button variant="danger" onClick={() => setRemoving(true)}>
              Entfernen
            </Button>
          ) : null}
          {p ? (
            <Button
              icon="lock"
              disabled={check.isPending || !p.accessCodeSet}
              onClick={() => check.mutate()}
            >
              {check.isPending
                ? 'Wird geprüft …'
                : p.pins.mqtt
                  ? 'Zertifikat erneut prüfen'
                  : 'Zertifikat abrufen'}
            </Button>
          ) : null}
          <Button type="submit" variant={p ? 'secondary' : 'primary'} disabled={save.isPending}>
            {save.isPending ? 'Wird gespeichert …' : 'Speichern'}
          </Button>
        </div>
      </form>
      {p && !p.pins.mqtt && !probe ? (
        <p className="app-text">
          Nach dem Speichern „Zertifikat abrufen“ und den Fingerabdruck mit dem Drucker vergleichen.
          Erst danach verbindet sich die Zentrale.
        </p>
      ) : null}
      {probe ? (
        <div className="app-rows" data-testid="printer-probe">
          {(['mqtt', 'ftps', 'camera'] as const).map((k) => {
            const c = probe[k];
            return (
              <dl className="app-kv" key={k}>
                <dt>
                  {k === 'mqtt'
                    ? 'Steuerung (8883)'
                    : k === 'ftps'
                      ? 'Speicher (990)'
                      : p?.camera === 'rtsps'
                        ? 'Kamera (322)'
                        : 'Kamera (6000)'}
                </dt>
                <dd>{c ? `${c.subject} · ausgestellt von ${c.issuer}` : 'nicht erreichbar'}</dd>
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
              Fingerabdruck stimmt, vertrauen
            </Button>
            <Button variant="ghost" onClick={() => setProbe(null)}>
              Verwerfen
            </Button>
          </div>
        </div>
      ) : null}
      {removing && p ? (
        <ConfirmDialog
          title={`${p.name} entfernen?`}
          action="Entfernen"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setRemoving(false)}
        >
          Zugangscode, Zertifikat und Verlauf werden gelöscht. Dateien auf dem Drucker bleiben.
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

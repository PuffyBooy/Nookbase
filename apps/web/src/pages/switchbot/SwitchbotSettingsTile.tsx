import type { SwitchbotSettings, SwitchbotSettingsUpdate, SwitchbotState } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import {
  clearSwitchbotCredentials,
  fetchSwitchbotSettings,
  parseHaLocks,
  refKey,
  refreshSwitchbot,
  saveSwitchbotSettings,
  switchbotErrorText,
  switchbotKey,
  switchbotSettingsKey,
} from '../../lib/switchbot.js';

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/**
 * Token and secret (write-only), the HA lock entities and the lock of the guest door
 * link. Every save needs a code (api() asks on step_up_required).
 */
export function SwitchbotSettingsTile({
  state,
  guideOpen,
}: {
  state: SwitchbotState;
  guideOpen: boolean;
}): ReactElement | null {
  const q = useQuery({
    queryKey: switchbotSettingsKey,
    queryFn: ({ signal }) => fetchSwitchbotSettings(signal),
  });
  if (q.isError && !q.data) return <FormError title={errorText(q.error)} />;
  if (!q.data) return null;
  return <SettingsForm settings={q.data} state={state} guideOpen={guideOpen} />;
}

function SettingsForm({
  settings: s,
  state,
  guideOpen,
}: {
  settings: SwitchbotSettings;
  state: SwitchbotState;
  guideOpen: boolean;
}): ReactElement {
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const [secret, setSecret] = useState('');
  const [haText, setHaText] = useState(s.haLocks.join(', '));
  const [guest, setGuest] = useState(s.guestLock ? refKey(s.guestLock) : '');
  const [errors, setErrors] = useState<{
    token?: string | undefined;
    secret?: string | undefined;
    ha?: string | undefined;
  }>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const after = (next: SwitchbotSettings, text: string): void => {
    qc.setQueryData(switchbotSettingsKey, next);
    void qc.invalidateQueries({ queryKey: switchbotKey });
    setHaText(next.haLocks.join(', '));
    setGuest(next.guestLock ? refKey(next.guestLock) : '');
    setToken('');
    setSecret('');
    setNotice(text);
  };
  const save = useMutation({
    mutationFn: saveSwitchbotSettings,
    onSuccess: (next) => after(next, 'Gespeichert.'),
  });
  const refresh = useMutation({
    mutationFn: refreshSwitchbot,
    onSuccess: (next) => {
      qc.setQueryData(switchbotKey, next);
      void qc.invalidateQueries({ queryKey: switchbotSettingsKey });
      setNotice(next.cloud === 'ok' ? 'Geräte neu geladen.' : null);
    },
  });
  const remove = useMutation({
    mutationFn: clearSwitchbotCredentials,
    onSuccess: (next) => {
      setConfirm(false);
      after(next, 'Token und Secret gelöscht.');
    },
  });

  const locks = state.devices.filter((d) => d.kind === 'lock');
  const options = [
    { value: '', label: 'Keins (Gast-Link öffnet nur die Haustür)' },
    ...locks.map((d) => ({
      value: refKey(d),
      label: `${d.name} (${d.source === 'ha' ? 'Home Assistant' : 'SwitchBot-Cloud'})`,
    })),
  ];

  function submit(e: FormEvent): void {
    e.preventDefault();
    setNotice(null);
    const next: typeof errors = {};
    const t = token.trim();
    const sec = secret.trim();
    if (t || sec) {
      if (!t) next.token = 'Token fehlt.';
      else if (t.length < 16) next.token = 'Token ist zu kurz.';
      if (!sec) next.secret = 'Secret fehlt.';
      else if (sec.length < 8) next.secret = 'Secret ist zu kurz.';
    }
    const ha = parseHaLocks(haText);
    if (ha.error) next.ha = ha.error;
    setErrors(next);
    if (Object.keys(next).length) return;
    const body: SwitchbotSettingsUpdate = {};
    if (t && sec) {
      body.token = t;
      body.secret = sec;
    }
    if (ha.locks.join(',') !== s.haLocks.join(',')) body.haLocks = ha.locks;
    const cur = s.guestLock ? refKey(s.guestLock) : '';
    if (guest !== cur) {
      const dev = locks.find((d) => refKey(d) === guest);
      body.guestLock = !dev
        ? null
        : dev.source === 'ha'
          ? { source: 'ha', id: dev.id }
          : { source: 'cloud', id: dev.id };
    }
    if (Object.keys(body).length === 0) {
      setNotice('Nichts geändert.');
      return;
    }
    save.mutate(body);
  }

  const busy = save.isPending || refresh.isPending || remove.isPending;
  const err = shownError(save.error) ?? shownError(refresh.error) ?? shownError(remove.error);
  const cloudStatus = !s.tokenSet ? 'off' : s.lastError ? 'warn' : 'ok';

  return (
    <Tile
      span={4}
      title={guideOpen ? 'SwitchBot einrichten' : 'Einstellungen'}
      icon="link"
      status={cloudStatus}
      statusLabel={!s.tokenSet ? 'Cloud aus' : s.lastError ? 'Cloud-Fehler' : 'Cloud verbunden'}
    >
      {guideOpen ? (
        <Guide />
      ) : (
        <details className="app-finance-guide">
          <summary>Anleitung: Token, Secret und Home Assistant</summary>
          <Guide />
        </details>
      )}
      <p className="app-cost-budget" data-testid="switchbot-cloud-status">
        <StatusDot status={cloudStatus} className="app-status-auto" />
        <span>
          {!s.tokenSet
            ? 'SwitchBot-Cloud nicht eingerichtet.'
            : s.lastError
              ? `Fehler: ${switchbotErrorText(s.lastError)}.`
              : s.lastOkAt
                ? `Zuletzt erreicht ${formatWhen(new Date(s.lastOkAt))}.`
                : 'Token gespeichert, noch nicht abgefragt.'}
        </span>
      </p>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <Field
            label="Token"
            mono
            type="password"
            autoComplete="new-password"
            value={token}
            onChange={(e) => {
              setToken(e.target.value);
              setErrors((x) => ({ ...x, token: undefined }));
            }}
            placeholder={s.tokenSet ? 'gespeichert' : ''}
            error={errors.token}
            hint={s.tokenSet ? 'gespeichert · leer lassen = unverändert' : 'aus der SwitchBot-App'}
            spellCheck={false}
            maxLength={512}
          />
          <Field
            label="Secret"
            mono
            type="password"
            autoComplete="new-password"
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              setErrors((x) => ({ ...x, secret: undefined }));
            }}
            placeholder={s.tokenSet ? 'gespeichert' : ''}
            error={errors.secret}
            hint="Nur zusammen mit dem Token"
            spellCheck={false}
            maxLength={256}
          />
          <Field
            label="Schlösser aus Home Assistant (optional)"
            mono
            value={haText}
            onChange={(e) => {
              setHaText(e.target.value);
              setErrors((x) => ({ ...x, ha: undefined }));
            }}
            placeholder="lock.wohnungstuer"
            error={errors.ha}
            hint="Lokal über die SwitchBot-Integration in Home Assistant, mit Komma getrennt"
            spellCheck={false}
            autoComplete="off"
            maxLength={900}
          />
          <SelectField
            label="Gast-Tür-Link sperrt auch auf"
            options={options}
            value={guest}
            onChange={(e) => setGuest(e.target.value)}
            hint="Gilt nur für neue Gast-Links: ab dem ersten Druck 5 Min lang (höchstens alle 10 s), jedes Aufsperren mit Push. Freunde können nie aufsperren."
          />
        </div>
        {err ? <FormError title={err} /> : null}
        {notice ? <Alert tone="ok" title={notice} /> : null}
        <div className="hz-form-actions">
          {s.tokenSet ? (
            <Button
              variant="ghost"
              className="app-actions-start"
              disabled={busy}
              onClick={() => setConfirm(true)}
            >
              Token löschen
            </Button>
          ) : null}
          <Button icon="refresh" disabled={busy || !s.tokenSet} onClick={() => refresh.mutate()}>
            {refresh.isPending ? 'Lädt …' : 'Neu laden'}
          </Button>
          <Button type="submit" disabled={busy}>
            {save.isPending ? 'Wird gespeichert …' : 'Speichern'}
          </Button>
        </div>
      </form>
      {confirm ? (
        <ConfirmDialog
          title="Token und Secret löschen?"
          action="Löschen"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirm(false)}
        >
          Die Zentrale vergisst den Zugang zur SwitchBot-Cloud. Schlösser aus Home Assistant
          bleiben.
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

function Guide(): ReactElement {
  return (
    <div className="app-stack" data-testid="switchbot-guide">
      <p className="app-text">
        Zwei Wege, beide freiwillig: die SwitchBot-Cloud (alle Geräte, braucht einen Hub für das
        Schloss) oder lokal über Home Assistant (nur Schlösser, ohne Cloud).
      </p>
      <ol className="app-howto">
        <li>
          In der SwitchBot-App: Profil → Einstellungen → zehnmal auf „App-Version“ tippen →
          „Entwickleroptionen“. Dort stehen Token und Secret.
        </li>
        <li>Beide unten eintragen und speichern. Speichern braucht deinen Code.</li>
        <li>
          Für das Schloss in der App „Cloud-Dienste“ einschalten (Schloss → Einstellungen), sonst
          sieht die Zentrale es nicht.
        </li>
        <li>
          Optional lokal: in Home Assistant die Integration „SwitchBot Bluetooth“ einrichten und die
          Entität (z. B. <code>lock.wohnungstuer</code>) unten eintragen.
        </li>
      </ol>
      <p className="app-foot-text">
        Aufsperren nur mit Code, Zusperren ohne. Jedes Aufsperren schickt dir einen Push, auch am
        Schloss, per Fingerabdruck oder in der App.
      </p>
    </div>
  );
}

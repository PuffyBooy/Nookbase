import type {
  InstalledApp,
  OneClickInstall,
  OneClickInstallRequest,
  OneClickRecipe,
  ServerSummary,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Badge, Button, ServiceRow, Tile, Toggle } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { appErrorText, appsKey } from '../../lib/apps.js';
import { errorText } from '../../lib/errors.js';
import { formatDateTime } from '../../lib/format.js';
import {
  BTICINO_STEPS,
  connectOneClick,
  DNS_MANUAL_STEPS,
  fetchOneClick,
  fetchOneClickSecrets,
  FRITZ_DNS_STEPS,
  HA_MANUAL_STEPS,
  MANUAL_WARNING,
  validPort,
  HACS_STEPS,
  installOneClick,
  KUMA_STEPS,
  NTFY_STEPS,
  oneClickKey,
  PHASE_STATUS,
  PHASE_TEXT,
  TARGET_TEXT,
} from '../../lib/oneclick.js';
import { AppCareDialog } from './AppCareDialog.js';

const text = (err: unknown): string => appErrorText(err, errorText);
const ACTIVE = new Set(['installing', 'starting', 'connecting']);

/**
 * M34 "Mit einem Klick": installs the apps behind the integrations (Home
 * Assistant, Pi-hole, AdGuard Home, Uptime Kuma, ntfy) and connects them; daily
 * backup on. Every install, connect and password view asks for the code.
 */
export function OneClickTile({
  servers,
  apps,
}: {
  servers: readonly ServerSummary[];
  apps: readonly InstalledApp[];
}): ReactElement | null {
  const q = useQuery({
    queryKey: oneClickKey,
    queryFn: ({ signal }) => fetchOneClick(signal),
    refetchInterval: (x) =>
      x.state.data?.installs.some((i) => ACTIVE.has(i.phase)) ? 3_000 : false,
  });
  const [wizard, setWizard] = useState<OneClickRecipe | null>(null);
  if (!q.data) return null;
  const { recipes, installs } = q.data;
  return (
    <Tile
      title="Mit einem Klick"
      icon="home"
      count={installs.length ? String(installs.length) : undefined}
      span={4}
      footer={
        <span className="app-foot-text">
          Installieren, Konto anlegen, verbinden, tägliches Backup an · nur eingebaute Vorlagen ·
          Router-Einstellungen änderst du selbst
        </span>
      }
    >
      <div className="hz-form">
        <div className="hz-tpl-grid">
          {recipes.map((r) => (
            <button
              key={r.kind}
              type="button"
              className="hz-tpl"
              disabled={!r.available}
              onClick={() => setWizard(r)}
            >
              <span className="hz-tpl-name">{r.name}</span>
              <span className="app-tpl-desc">{r.description}</span>
              <span className="hz-tpl-meta">
                {r.mode === 'auto' ? 'verbindet sich selbst' : 'mit einem kurzen Schritt'} ·{' '}
                {TARGET_TEXT[r.kind]}
              </span>
              {r.targetInUse ? <span className="hz-tpl-warn">schon verbunden</span> : null}
            </button>
          ))}
        </div>
        {installs.map((i) => (
          <InstallRow key={i.id} install={i} app={apps.find((a) => a.id === i.id) ?? null} />
        ))}
      </div>
      {wizard ? (
        <OneClickDialog recipe={wizard} servers={servers} onClose={() => setWizard(null)} />
      ) : null}
    </Tile>
  );
}

function Steps({ title, steps }: { title: string; steps: readonly string[] }): ReactElement {
  return (
    <section className="app-stack" aria-label={title}>
      <span className="hz-tpl-name">{title}</span>
      <ol className="app-howto">
        {steps.map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
    </section>
  );
}

export function InstallRow({
  install: i,
  app,
}: {
  install: OneClickInstall;
  app: InstalledApp | null;
}): ReactElement {
  const qc = useQueryClient();
  const [secrets, setSecrets] = useState(false);
  const [caring, setCaring] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const connect = useMutation({
    mutationFn: (key?: string) => connectOneClick(i.id, key),
    onSuccess: () => {
      setApiKey('');
      void qc.invalidateQueries({ queryKey: oneClickKey });
    },
  });
  const err = shownError(connect.error, text);
  const dns = i.kind === 'pihole' || i.kind === 'adguard';
  const retry = (i.phase === 'error' || i.phase === 'manual') && i.kind !== 'uptimekuma';
  const backup = i.backup.enabled
    ? `Backup täglich ${String(i.backup.hour).padStart(2, '0')}:00${
        i.backup.lastBackupAt ? ` · zuletzt ${formatDateTime(new Date(i.backup.lastBackupAt))}` : ''
      }`
    : 'Backup aus';
  return (
    <section className="app-stack" aria-label={`${i.appName} auf ${i.serverName}`}>
      <ServiceRow
        name={i.appName}
        host={`${i.serverName} · ${TARGET_TEXT[i.kind]} · ${backup}`}
        status={PHASE_STATUS[i.phase]}
        meta={i.error ? `${PHASE_TEXT[i.phase]}: ${i.error}` : PHASE_TEXT[i.phase]}
        actions={
          <>
            {i.url && i.appStatus === 'running' ? (
              <a
                className="hz-btn hz-btn-ghost hz-btn-sm"
                href={i.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`${i.appName} öffnen (neuer Tab)`}
              >
                <span>Öffnen</span>
              </a>
            ) : null}
            {i.hasSecrets ? (
              <Button
                size="sm"
                variant="ghost"
                icon="lock"
                aria-label={`Zugang von ${i.appName} anzeigen (mit Code)`}
                title="Zugang"
                onClick={() => setSecrets(true)}
              />
            ) : null}
            {app ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Backups von ${i.appName}`}
                onClick={() => setCaring(true)}
              >
                Backups
              </Button>
            ) : null}
            {retry ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={connect.isPending}
                onClick={() => connect.mutate(undefined)}
              >
                Erneut verbinden
              </Button>
            ) : null}
          </>
        }
      />
      {err ? <FormError title={err} /> : null}
      {i.kind === 'uptimekuma' && i.phase === 'guided' ? (
        <>
          <Steps title="Uptime Kuma verbinden" steps={KUMA_STEPS} />
          <form
            className="hz-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (apiKey.trim()) connect.mutate(apiKey.trim());
            }}
          >
            <Field
              label="API-Schlüssel"
              type="password"
              autoComplete="off"
              mono
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <div className="app-filter-row">
              <Button size="sm" type="submit" disabled={!apiKey.trim() || connect.isPending}>
                {connect.isPending ? 'Verbindet …' : 'Verbinden (mit Code)'}
              </Button>
            </div>
          </form>
        </>
      ) : null}
      {i.kind === 'ntfy' && i.phase === 'guided' ? (
        <>
          <Steps title="ntfy als Meldungskanal" steps={NTFY_STEPS} />
          {i.url ? <CopyBlock label="Server" text={i.url} inline /> : null}
        </>
      ) : null}
      {i.phase === 'manual' ? (
        <Alert tone="warn" title={`${i.appName} war schon eingerichtet`}>
          {MANUAL_WARNING}
        </Alert>
      ) : null}
      {i.kind === 'homeassistant' && i.phase === 'manual' ? (
        <Steps title="Home Assistant von Hand verbinden" steps={HA_MANUAL_STEPS} />
      ) : null}
      {dns && i.phase === 'manual' ? (
        <Steps title="DNS-Filter von Hand verbinden" steps={DNS_MANUAL_STEPS} />
      ) : null}
      {i.kind === 'homeassistant' && i.phase === 'connected' ? (
        <>
          <Steps title="Optional: HACS" steps={HACS_STEPS} />
          <Steps title="Optional: BTicino Intercom" steps={BTICINO_STEPS} />
        </>
      ) : null}
      {dns && i.phase === 'connected' ? (
        <Alert tone="info" title="DNS in der FRITZ!Box umstellen (macht die Zentrale nie selbst)">
          <ol className="app-howto">
            {FRITZ_DNS_STEPS.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          {!i.homeNetwork ? (
            <span className="app-alert-line">
              Diese App ist nur im Tailnet erreichbar. Für die FRITZ!Box mit „Auch im Heimnetz“
              installieren.
            </span>
          ) : null}
        </Alert>
      ) : null}
      {secrets ? <OneClickSecretsDialog install={i} onClose={() => setSecrets(false)} /> : null}
      {caring && app ? <AppCareDialog app={app} onClose={() => setCaring(false)} /> : null}
    </section>
  );
}

function OneClickSecretsDialog({
  install,
  onClose,
}: {
  install: OneClickInstall;
  onClose: () => void;
}): ReactElement {
  const load = useMutation({ mutationFn: () => fetchOneClickSecrets(install.id) });
  const { mutate } = load;
  useEffect(() => mutate(), [mutate]);
  const cancelled = isApiError(load.error, 'step_up_required');
  const err = shownError(load.error, text);
  return (
    <Dialog open onClose={onClose} title={`Zugang zu ${install.appName}`}>
      <div className="hz-dialog-body">
        {load.isPending ? <p className="hz-dialog-text">Wartet auf den Code …</p> : null}
        {cancelled ? (
          <p className="hz-dialog-text">Ohne Code bleibt der Zugang verborgen.</p>
        ) : null}
        {err ? <FormError title={err} /> : null}
        {load.data?.username ? (
          <CopyBlock label="Benutzer" text={load.data.username} inline />
        ) : null}
        {load.data?.password ? (
          <CopyBlock label="Passwort" text={load.data.password} inline />
        ) : null}
        {load.data ? (
          <p className="app-text">Nicht weitergeben. Fenster schließen, wenn du fertig bist.</p>
        ) : null}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            Schließen
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

type Step = 'where' | 'account' | 'go';

/** Wizard: where (server, reach, port) → account (HA owner / DNS password) → go. */
export function OneClickDialog({
  recipe: r,
  servers,
  onClose,
}: {
  recipe: OneClickRecipe;
  servers: readonly ServerSummary[];
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const online = servers.filter((s) => s.connected);
  const dns = r.kind === 'pihole' || r.kind === 'adguard';
  const hasAccount = r.kind === 'homeassistant' || dns;
  const [step, setStep] = useState<Step>('where');
  const [serverId, setServerId] = useState(online[0]?.id ?? '');
  const [bind, setBind] = useState<'tailnet' | 'all'>(dns ? 'all' : 'tailnet');
  const [port, setPort] = useState('');
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [ownPassword, setOwnPassword] = useState(false);
  const [password, setPassword] = useState('');
  const [accept, setAccept] = useState(false);
  const [replace, setReplace] = useState(false);
  const run = useMutation({
    mutationFn: () => {
      const body: OneClickInstallRequest = {
        serverId,
        bind,
        acceptExceptions: accept,
        replaceExisting: replace,
        ...(port.trim() ? { webPort: Number(port) } : {}),
        ...(dns && ownPassword ? { password } : {}),
        ...(r.kind === 'homeassistant'
          ? {
              owner: {
                name: name.trim(),
                username: username.trim(),
                ...(ownPassword ? { password } : {}),
              },
            }
          : {}),
      };
      return installOneClick(r.kind, body);
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: oneClickKey });
      void qc.invalidateQueries({ queryKey: appsKey });
      onClose();
    },
  });
  const err = shownError(run.error, text);
  const portOk = port.trim() === '' || validPort(port.trim());
  const pwOk = !ownPassword || password.length >= 16;
  const accountOk =
    r.kind !== 'homeassistant' || (name.trim() !== '' && /^[a-z0-9._-]+$/.test(username.trim()));
  const canGo =
    serverId !== '' &&
    portOk &&
    pwOk &&
    accountOk &&
    (!r.exceptions || accept) &&
    (!r.targetInUse || replace);

  return (
    <Dialog open onClose={onClose} title={`${r.name} mit einem Klick`}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          Schritt {step === 'where' ? 1 : step === 'account' ? 2 : hasAccount ? 3 : 2} von{' '}
          {hasAccount ? 3 : 2}
        </p>
        {step === 'where' ? (
          <div className="hz-form">
            <SelectField
              label="Server"
              value={serverId}
              options={
                online.length
                  ? online.map((s) => ({ value: s.id, label: s.name }))
                  : [{ value: '', label: 'Kein Server verbunden', disabled: true }]
              }
              onChange={(e) => setServerId(e.target.value)}
            />
            <SelectField
              label="Erreichbar"
              value={bind}
              options={[
                { value: 'tailnet', label: 'Nur im Tailnet' },
                { value: 'all', label: 'Auch im Heimnetz (für die FRITZ!Box)' },
              ]}
              onChange={(e) => setBind(e.target.value === 'all' ? 'all' : 'tailnet')}
            />
            <Field
              label="Web-Port"
              inputMode="numeric"
              placeholder={r.webPort === null ? '' : String(r.webPort)}
              hint="Leer lassen für den Standard"
              value={port}
              error={portOk ? null : '1024 bis 65535'}
              onChange={(e) => setPort(e.target.value)}
            />
          </div>
        ) : null}
        {step === 'account' && r.kind === 'homeassistant' ? (
          <div className="hz-form">
            <p className="app-text">
              Dein Konto in Home Assistant. Die Zentrale legt es an und holt danach ein Token.
            </p>
            <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} />
            <Field
              label="Benutzername"
              autoComplete="off"
              hint="Kleinbuchstaben, Ziffern, Punkt, Strich"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>
        ) : null}
        {step === 'account' ? (
          <div className="hz-form">
            {dns ? (
              <p className="app-text">
                Admin-Passwort der Web-Oberfläche
                {r.kind === 'adguard' ? ' (Benutzer „admin“)' : ''}.
              </p>
            ) : null}
            <Toggle
              label="Passwort selbst wählen (sonst erzeugt, später mit Code lesbar)"
              checked={ownPassword}
              onChange={setOwnPassword}
            />
            {ownPassword ? (
              <Field
                label="Passwort"
                type="password"
                autoComplete="new-password"
                value={password}
                hint="Mindestens 16 Zeichen, ohne Leerzeichen und $"
                error={password && password.length < 16 ? 'Zu kurz' : null}
                onChange={(e) => setPassword(e.target.value)}
              />
            ) : null}
          </div>
        ) : null}
        {step === 'go' ? (
          <div className="hz-form">
            <p className="app-text">
              Installiert {r.name}, schaltet das tägliche Backup an
              {r.mode === 'auto'
                ? ' und verbindet die App selbst.'
                : '. Danach fehlt ein kurzer Schritt (Anleitung in der Kachel).'}
            </p>
            {r.exceptions ? (
              <>
                <Alert tone="warn" title="Ausnahme: Port 53 (DNS)">
                  <span className="app-alert-line">
                    DNS-Server antworten nur auf Port 53. Auf dem Server darf kein anderer
                    DNS-Dienst laufen.
                  </span>
                </Alert>
                <Toggle label="Ausnahme erlauben" checked={accept} onChange={setAccept} />
              </>
            ) : null}
            {r.targetInUse ? (
              <>
                <Badge tone="warn">schon verbunden</Badge>
                <Toggle
                  label="Bestehende Anbindung ersetzen"
                  checked={replace}
                  onChange={setReplace}
                />
              </>
            ) : null}
          </div>
        ) : null}
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            Abbrechen
          </Button>
          {step !== 'where' ? (
            <Button
              variant="ghost"
              onClick={() => setStep(step === 'go' && hasAccount ? 'account' : 'where')}
            >
              Zurück
            </Button>
          ) : null}
          {step !== 'go' ? (
            <Button
              disabled={step === 'where' ? serverId === '' || !portOk : !pwOk || !accountOk}
              onClick={() => setStep(step === 'where' && hasAccount ? 'account' : 'go')}
            >
              Weiter
            </Button>
          ) : (
            <Button disabled={!canGo || run.isPending} onClick={() => run.mutate()}>
              {run.isPending ? 'Startet …' : 'Installieren (mit Code)'}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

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
  haUsernameProblem,
  manualWarning,
  normalizeHaUsername,
  oneClickPasswordProblem,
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
import { useT } from '../../i18n/dict.js';
import { oneClickDict } from './i18n.js';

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
  const t = useT(oneClickDict);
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
      title={t('title')}
      icon="home"
      count={installs.length ? String(installs.length) : undefined}
      span={4}
      footer={<span className="app-foot-text">{t('footer')}</span>}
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
                {r.mode === 'auto' ? t('modeAuto') : t('modeGuided')} · {TARGET_TEXT[r.kind]}
              </span>
              {r.targetInUse ? <span className="hz-tpl-warn">{t('inUse')}</span> : null}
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
  const t = useT(oneClickDict);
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
    ? `${t('backupDaily', { time: `${String(i.backup.hour).padStart(2, '0')}:00` })}${
        i.backup.lastBackupAt
          ? t('backupLast', { when: formatDateTime(new Date(i.backup.lastBackupAt)) })
          : ''
      }`
    : t('backupOff');
  return (
    <section
      className="app-stack"
      aria-label={t('onServer', { name: i.appName, server: i.serverName })}
    >
      <ServiceRow
        name={i.appName}
        host={`${i.serverName} · ${TARGET_TEXT[i.kind]} · ${backup}`}
        status={PHASE_STATUS[i.phase]}
        meta={
          i.error
            ? t('phaseError', { phase: PHASE_TEXT[i.phase], error: i.error })
            : PHASE_TEXT[i.phase]
        }
        actions={
          <>
            {i.url && i.appStatus === 'running' ? (
              <a
                className="hz-btn hz-btn-ghost hz-btn-sm"
                href={i.url}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t('openLabel', { name: i.appName })}
              >
                <span>{t('open')}</span>
              </a>
            ) : null}
            {i.hasSecrets ? (
              <Button
                size="sm"
                variant="ghost"
                icon="lock"
                aria-label={t('accessLabel', { name: i.appName })}
                onClick={() => setSecrets(true)}
              >
                {t('access')}
              </Button>
            ) : null}
            {app ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('backupsLabel', { name: i.appName })}
                onClick={() => setCaring(true)}
              >
                {t('backups')}
              </Button>
            ) : null}
            {retry ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={connect.isPending}
                onClick={() => connect.mutate(undefined)}
              >
                {t('reconnect')}
              </Button>
            ) : null}
          </>
        }
      />
      {err ? <FormError title={err} /> : null}
      {i.kind === 'uptimekuma' && i.phase === 'guided' ? (
        <>
          <Steps title={t('kumaTitle')} steps={KUMA_STEPS} />
          <form
            className="hz-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (apiKey.trim()) connect.mutate(apiKey.trim());
            }}
          >
            <Field
              label={t('apiKey')}
              type="password"
              autoComplete="off"
              mono
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
            <div className="app-filter-row">
              <Button size="sm" type="submit" disabled={!apiKey.trim() || connect.isPending}>
                {connect.isPending ? t('connecting') : t('connectCode')}
              </Button>
            </div>
          </form>
        </>
      ) : null}
      {i.kind === 'ntfy' && i.phase === 'guided' ? (
        <>
          <Steps title={t('ntfyTitle')} steps={NTFY_STEPS} />
          {i.url ? <CopyBlock label={t('server')} text={i.url} inline /> : null}
        </>
      ) : null}
      {i.phase === 'manual' ? (
        <Alert tone="warn" title={t('wasSetUp', { name: i.appName })}>
          {manualWarning()}
        </Alert>
      ) : null}
      {i.kind === 'homeassistant' && i.phase === 'manual' ? (
        <Steps title={t('haManual')} steps={HA_MANUAL_STEPS} />
      ) : null}
      {dns && i.phase === 'manual' ? (
        <Steps title={t('dnsManual')} steps={DNS_MANUAL_STEPS} />
      ) : null}
      {i.kind === 'homeassistant' && i.phase === 'connected' ? (
        <>
          <Steps title={t('hacs')} steps={HACS_STEPS} />
          <Steps title={t('bticino')} steps={BTICINO_STEPS} />
        </>
      ) : null}
      {dns && i.phase === 'connected' ? (
        <Alert tone="info" title={t('fritzTitle')}>
          <ol className="app-howto">
            {FRITZ_DNS_STEPS.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          {!i.homeNetwork ? <span className="app-alert-line">{t('tailnetOnly')}</span> : null}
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
  const t = useT(oneClickDict);
  const load = useMutation({ mutationFn: () => fetchOneClickSecrets(install.id) });
  const { mutate } = load;
  useEffect(() => mutate(), [mutate]);
  const cancelled = isApiError(load.error, 'step_up_required');
  const err = shownError(load.error, text);
  return (
    <Dialog open onClose={onClose} title={t('accessTo', { name: install.appName })}>
      <div className="hz-dialog-body">
        {load.isPending ? <p className="hz-dialog-text">{t('waitingCode')}</p> : null}
        {cancelled ? <p className="hz-dialog-text">{t('noCode')}</p> : null}
        {err ? <FormError title={err} /> : null}
        {load.data?.username ? (
          <CopyBlock label={t('user')} text={load.data.username} inline />
        ) : null}
        {load.data?.password ? (
          <CopyBlock label={t('password')} text={load.data.password} inline />
        ) : null}
        {load.data ? <p className="app-text">{t('dontShare')}</p> : null}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            {t('close')}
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
  const t = useT(oneClickDict);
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
  /** Set when "Next" was pressed with invalid input: then empty fields show their reason too. */
  const [showErrors, setShowErrors] = useState(false);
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
  const pwProblem = ownPassword ? oneClickPasswordProblem(password) : null;
  const pwOk = pwProblem === null;
  const nameProblem = r.kind === 'homeassistant' && name.trim() === '' ? 'nameRequired' : null;
  const userProblem = r.kind === 'homeassistant' ? haUsernameProblem(username) : null;
  const accountOk = nameProblem === null && userProblem === null;
  const stepOk = step === 'where' ? serverId !== '' && portOk : pwOk && accountOk;
  /** Reason under a field: shown once something is typed, or after a blocked "Next". */
  const shown = (problem: Parameters<typeof t>[0] | null, value: string): string | null =>
    problem !== null && (showErrors || value !== '') ? t(problem) : null;
  const canGo =
    serverId !== '' &&
    portOk &&
    pwOk &&
    accountOk &&
    (!r.exceptions || accept) &&
    (!r.targetInUse || replace);

  return (
    <Dialog open onClose={onClose} title={t('dialogTitle', { name: r.name })}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          {t('stepOf', {
            n: step === 'where' ? 1 : step === 'account' ? 2 : hasAccount ? 3 : 2,
            total: hasAccount ? 3 : 2,
          })}
        </p>
        {step === 'where' ? (
          <div className="hz-form">
            <SelectField
              label={t('server')}
              value={serverId}
              options={
                online.length
                  ? online.map((s) => ({ value: s.id, label: s.name }))
                  : [{ value: '', label: t('noServer'), disabled: true }]
              }
              onChange={(e) => setServerId(e.target.value)}
            />
            <SelectField
              label={t('reachable')}
              value={bind}
              options={[
                { value: 'tailnet', label: t('tailnet') },
                { value: 'all', label: t('homeNet') },
              ]}
              onChange={(e) => setBind(e.target.value === 'all' ? 'all' : 'tailnet')}
            />
            <Field
              label={t('webPort')}
              inputMode="numeric"
              placeholder={r.webPort === null ? '' : String(r.webPort)}
              hint={t('webPortHint')}
              value={port}
              error={portOk ? null : t('portRange')}
              onChange={(e) => setPort(e.target.value)}
            />
          </div>
        ) : null}
        {step === 'account' && r.kind === 'homeassistant' ? (
          <div className="hz-form">
            <p className="app-text">{t('haAccount')}</p>
            <Field
              label={t('name')}
              value={name}
              error={shown(nameProblem, name)}
              onChange={(e) => setName(e.target.value)}
            />
            <Field
              label={t('username')}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              hint={t('usernameHint')}
              value={username}
              error={shown(userProblem, username)}
              onChange={(e) => setUsername(normalizeHaUsername(e.target.value))}
            />
          </div>
        ) : null}
        {step === 'account' ? (
          <div className="hz-form">
            {dns ? (
              <p className="app-text">
                {t('adminPw')}
                {r.kind === 'adguard' ? t('adminUser') : ''}.
              </p>
            ) : null}
            <Toggle label={t('ownPw')} checked={ownPassword} onChange={setOwnPassword} />
            {ownPassword ? (
              <Field
                label={t('password')}
                type="password"
                autoComplete="new-password"
                value={password}
                hint={t('pwHint')}
                error={shown(pwProblem, password)}
                onChange={(e) => setPassword(e.target.value)}
              />
            ) : null}
          </div>
        ) : null}
        {step === 'go' ? (
          <div className="hz-form">
            <p className="app-text">
              {t('installs', { name: r.name })}
              {r.mode === 'auto' ? t('installsAuto') : t('installsGuided')}
            </p>
            {r.exceptions ? (
              <>
                <Alert tone="warn" title={t('port53')}>
                  <span className="app-alert-line">{t('port53Text')}</span>
                </Alert>
                <Toggle label={t('allowException')} checked={accept} onChange={setAccept} />
              </>
            ) : null}
            {r.targetInUse ? (
              <>
                <Badge tone="warn">{t('inUse')}</Badge>
                <Toggle label={t('replace')} checked={replace} onChange={setReplace} />
              </>
            ) : null}
          </div>
        ) : null}
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button variant="ghost" onClick={onClose}>
            {t('cancel')}
          </Button>
          {step !== 'where' ? (
            <Button
              variant="ghost"
              onClick={() => setStep(step === 'go' && hasAccount ? 'account' : 'where')}
            >
              {t('back')}
            </Button>
          ) : null}
          {step !== 'go' ? (
            <Button
              disabled={step === 'where' && serverId === ''}
              onClick={() => {
                if (!stepOk) {
                  setShowErrors(true);
                  return;
                }
                setShowErrors(false);
                setStep(step === 'where' && hasAccount ? 'account' : 'go');
              }}
            >
              {t('next')}
            </Button>
          ) : (
            <Button disabled={!canGo || run.isPending} onClick={() => run.mutate()}>
              {run.isPending ? t('starting') : t('installCode')}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

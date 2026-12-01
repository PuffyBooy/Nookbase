import {
  agentNameSchema,
  ONBOARDING_TTL_MINUTES,
  type EnrollRequest,
  type EnrollResponse,
  type OnboardingCreateResponse,
  type OnboardingState,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { Alert, Button, Metric, StatusDot } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatTime } from '../../lib/format.js';
import {
  cancelOnboarding,
  countdown,
  createOnboarding,
  effectiveState,
  fetchOnboarding,
  ONBOARDING_POLL_MS,
  onboardingFinal,
  onboardingKey,
  onboardingView,
} from '../../lib/onboarding.js';
import { allowShareServer } from '../../lib/friends.js';
import { enrollServer, serversKey } from '../../lib/servers.js';
import { useModules } from '../../lib/useModules.js';
import { useNow } from '../../lib/useNow.js';
import { tr, useT } from '../../i18n/dict.js';
import { enrollDict } from './i18n.js';

export interface EnrollDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * "Server hinzufügen" (ROADMAP M11, SPEC 5.3): name -> code (8 characters, 15 Min,
 * one-time) and one-liner -> install.sh starts the agent -> the dialog shows
 * "Verbunden" live. The manual token (M2) stays available as "Manuell (Token)".
 */
export function EnrollDialog({ open, onClose }: EnrollDialogProps): ReactElement {
  // The unused code of the open dialog; closing it (button or Escape) cancels the code.
  const t = useT(enrollDict);
  const pending = useRef<string | null>(null);
  const close = (): void => {
    const id = pending.current;
    pending.current = null;
    if (id) void cancelOnboarding(id).catch(() => undefined);
    onClose();
  };
  const track = useCallback((id: string | null): void => {
    pending.current = id;
  }, []);
  return (
    <Dialog
      open={open}
      onClose={close}
      title={t('title')}
      className="app-dialog-wide hz-dialog-sheet"
      dismissable={false}
    >
      <EnrollBody onClose={close} track={track} />
    </Dialog>
  );
}

type Track = (onboardingId: string | null) => void;

function EnrollBody({ onClose, track }: { onClose: () => void; track: Track }): ReactElement {
  const [mode, setMode] = useState<'code' | 'manual'>('code');
  return mode === 'code' ? (
    <CodeFlow onClose={onClose} track={track} onManual={() => setMode('manual')} />
  ) : (
    <ManualFlow onClose={onClose} onCode={() => setMode('code')} />
  );
}

/** Name + location with the same rules for both ways. */
function ServerNameForm({
  intro,
  submitLabel,
  pending,
  error,
  onSubmit,
  onClose,
  switchLabel,
  onSwitch,
  extra,
}: {
  intro: string;
  submitLabel: string;
  pending: boolean;
  error: unknown;
  onSubmit: (body: EnrollRequest) => void;
  onClose: () => void;
  switchLabel: string;
  onSwitch: () => void;
  /** Extra fields below "Ort" (code flow: the friends-access checkbox). */
  extra?: ReactElement | null;
}): ReactElement {
  const t = useT(enrollDict);
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);

  function submit(e: FormEvent): void {
    e.preventDefault();
    const parsed = agentNameSchema.safeParse(name.trim());
    if (!parsed.success) {
      setNameError(name.trim() ? t('nameInvalid', { hint: t('nameHint') }) : t('nameMissing'));
      return;
    }
    setNameError(null);
    onSubmit({ name: parsed.data, location: location.trim() });
  }

  const conflict = isApiError(error, 'conflict');
  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">{intro}</p>
      <Field
        label={t('name')}
        mono
        value={name}
        onChange={(e) => setName(e.target.value.toLowerCase())}
        hint={t('nameHint')}
        error={nameError ?? (conflict ? enrollConflictText(error) : null)}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={63}
        data-autofocus=""
        required
      />
      <Field
        label={t('location')}
        value={location}
        onChange={(e) => setLocation(e.target.value)}
        hint={t('locationHint')}
        maxLength={60}
      />
      {extra ?? null}
      {error && !conflict && !isApiError(error, 'step_up_required') ? (
        <FormError title={errorText(error)} />
      ) : null}
      <div className="hz-dialog-foot">
        <Button variant="ghost" onClick={onSwitch}>
          {switchLabel}
        </Button>
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/** 409: name taken, or (code flow) too many open codes; the core sends the hint then. */
function enrollConflictText(err: unknown): string {
  if (isApiError(err) && err.hint) return err.hint;
  return tr(enrollDict)('nameTaken');
}

// ---------------------------------------------------------------------------
// Code flow (M11)

function CodeFlow({
  onClose,
  track,
  onManual,
}: {
  onClose: () => void;
  track: Track;
  onManual: () => void;
}): ReactElement {
  const t = useT(enrollDict);
  const [result, setResult] = useState<OnboardingCreateResponse | null>(null);
  const [share, setShare] = useState(false);
  const games = useModules().games;
  const create = useMutation({ mutationFn: createOnboarding, onSuccess: setResult });

  if (result) {
    return (
      <CodeStep
        key={result.id}
        res={result}
        share={games && share}
        track={track}
        onClose={onClose}
        onRenew={() => {
          setResult(null);
          create.reset();
        }}
      />
    );
  }
  return (
    <ServerNameForm
      intro={t('codeIntro', { min: ONBOARDING_TTL_MINUTES })}
      submitLabel={t('createCode')}
      pending={create.isPending}
      error={create.error}
      onSubmit={(body) => create.mutate(body)}
      onClose={onClose}
      switchLabel={t('manualToken')}
      onSwitch={onManual}
      extra={
        games ? (
          <label className="app-check app-check-line">
            <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} />
            <span>
              Freunde-Zugang erlauben: Die Zentrale darf auf diesem Server später das
              Freunde-Gateway einrichten. Geht auch jederzeit in den Server-Einstellungen.
            </span>
          </label>
        ) : null
      }
    />
  );
}

/** Polls GET /api/servers/onboarding/:id; a waiting code is cancelled when the dialog closes. */
function CodeStep({
  res,
  share,
  track,
  onClose,
  onRenew,
}: {
  res: OnboardingCreateResponse;
  /** Ticked "Freunde-Zugang": allow share.* once the server is connected. */
  share: boolean;
  track: Track;
  onClose: () => void;
  onRenew: () => void;
}): ReactElement {
  const now = useNow(1000);
  const navigate = useNavigate();
  const qc = useQueryClient();
  const status = useQuery({
    queryKey: onboardingKey(res.id),
    queryFn: ({ signal }) => fetchOnboarding(res.id, signal),
    refetchInterval: (q) =>
      q.state.data && onboardingFinal(q.state.data.state) ? false : ONBOARDING_POLL_MS,
    retry: false,
  });
  const gone = isApiError(status.error, 'not_found');
  const raw: OnboardingState = gone ? 'expired' : (status.data?.state ?? 'waiting');
  const expiresAt = status.data?.expiresAt ?? res.expiresAt;
  const state = effectiveState(raw, expiresAt, now);

  useEffect(() => {
    if (state === 'connected') void qc.invalidateQueries({ queryKey: serversKey });
  }, [state, qc]);

  // Once connected: switch the share capability on (asks for the code again if needed).
  const allow = useMutation({ mutationFn: allowShareServer });
  const allowSent = useRef(false);
  const connectedId = state === 'connected' ? (status.data?.serverId ?? null) : null;
  useEffect(() => {
    if (!share || !connectedId || allowSent.current) return;
    allowSent.current = true;
    allow.mutate({ serverId: connectedId, allow: true });
  }, [share, connectedId, allow]);
  const shareNote = !share
    ? null
    : allow.isSuccess
      ? allow.data.share
        ? 'Freunde-Zugang ist auf diesem Server erlaubt.'
        : 'Der Server lässt den Freunde-Zugang nicht zu (Einstellung am Server).'
      : allow.isError
        ? `Freunde-Zugang nicht erlaubt: ${errorText(allow.error)} In den Server-Einstellungen erneut versuchen.`
        : null;

  // While the code is unused, closing the dialog cancels it (see EnrollDialog).
  useEffect(() => track(state === 'waiting' ? res.id : null), [state, res.id, track]);

  return (
    <CodeStepView
      res={res}
      state={state}
      expiresAt={expiresAt}
      serverId={status.data?.serverId ?? null}
      shareNote={shareNote}
      shareFailed={allow.isError || (allow.isSuccess && !allow.data.share)}
      now={now}
      pollError={status.error && !gone ? errorText(status.error) : null}
      onCancel={onClose}
      onClose={onClose}
      onRenew={onRenew}
      onOpenServer={(id) => {
        onClose();
        void navigate(`/servers/${encodeURIComponent(id)}`);
      }}
    />
  );
}

export interface CodeStepViewProps {
  res: OnboardingCreateResponse;
  state: OnboardingState;
  expiresAt: string;
  serverId: string | null;
  now: Date;
  pollError?: string | null;
  /** Result of the ticked "Freunde-Zugang" after connecting. */
  shareNote?: string | null;
  shareFailed?: boolean;
  onCancel: () => void;
  onClose: () => void;
  onRenew: () => void;
  onOpenServer: (serverId: string) => void;
}

/** The four states of the code step (pure, rendered in the unit tests). */
export function CodeStepView({
  res,
  state,
  expiresAt,
  serverId,
  now,
  pollError,
  shareNote = null,
  shareFailed = false,
  onCancel,
  onClose,
  onRenew,
  onOpenServer,
}: CodeStepViewProps): ReactElement {
  const t = useT(enrollDict);
  const view = onboardingView(state);
  const until = formatTime(new Date(expiresAt));
  return (
    <div className="hz-dialog-body" data-testid="onboarding" data-state={state}>
      <div className="app-enroll-state" aria-live="polite">
        <StatusDot status={view.status} label={view.label} />
      </div>
      {state === 'waiting' ? (
        <>
          <Metric
            label={t('codeFor', { name: res.name })}
            value={res.code}
            hint={t('codeHint', { left: countdown(expiresAt, now), until })}
            className="app-onboard-code"
          />
          <CopyBlock label={t('runOnNew')} text={res.oneLiner} />
          {res.tailscale === 'auto' ? (
            <p className="hz-dialog-text">{t('autoText')}</p>
          ) : (
            <>
              <p className="hz-dialog-text">
                {t('manualTextA')} <Link to="/settings#tailscale">{t('settings')}</Link>
                {t('manualTextB')}
              </p>
              {res.tailscaleNote ? (
                <Alert tone="warn" title={res.tailscaleNote}>
                  {t('tsNote')}
                </Alert>
              ) : null}
            </>
          )}
          <CopyBlock label={t('shortCommand')} text={res.plainOneLiner} />
        </>
      ) : state === 'installing' ? (
        <p className="hz-dialog-text">{t('installing', { name: res.name })}</p>
      ) : state === 'connected' ? (
        <p className="hz-dialog-text">{t('connected', { name: res.name })}</p>
      ) : (
        <p className="hz-dialog-text">{t('expired', { name: res.name, until })}</p>
      )}
      {state === 'connected' && shareNote ? (
        <Alert tone={shareFailed ? 'warn' : 'ok'} title={shareNote} />
      ) : null}
      {pollError ? <FormError title={pollError} /> : null}
      <div className="hz-dialog-foot">
        {state === 'waiting' ? (
          <Button onClick={onCancel}>{t('cancel')}</Button>
        ) : state === 'installing' ? (
          <Button onClick={onClose}>{t('close')}</Button>
        ) : state === 'connected' ? (
          <>
            <Button onClick={onClose}>{t('close')}</Button>
            {serverId ? (
              <Button variant="primary" onClick={() => onOpenServer(serverId)}>
                {t('openServer')}
              </Button>
            ) : null}
          </>
        ) : (
          <>
            <Button onClick={onClose}>{t('close')}</Button>
            <Button variant="primary" onClick={onRenew}>
              {t('newCode')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Manual token (M2), secondary way

function ManualFlow({
  onClose,
  onCode,
}: {
  onClose: () => void;
  onCode: () => void;
}): ReactElement {
  const t = useT(enrollDict);
  const [result, setResult] = useState<{ name: string; res: EnrollResponse } | null>(null);
  const qc = useQueryClient();

  const enroll = useMutation({
    mutationFn: enrollServer,
    onSuccess: (res, vars) => {
      setResult({ name: vars.name, res });
      void qc.invalidateQueries({ queryKey: serversKey });
    },
  });

  if (result) {
    return (
      <TokenStep
        name={result.name}
        res={result.res}
        onClose={onClose}
        onRenew={() => {
          setResult(null);
          enroll.reset();
        }}
      />
    );
  }

  return (
    <ServerNameForm
      intro={t('manualIntro')}
      submitLabel={t('createToken')}
      pending={enroll.isPending}
      error={enroll.error}
      onSubmit={(body) => enroll.mutate(body)}
      onClose={onClose}
      switchLabel={t('withCode')}
      onSwitch={onCode}
    />
  );
}

function TokenStep({
  name,
  res,
  onClose,
  onRenew,
}: {
  name: string;
  res: EnrollResponse;
  onClose: () => void;
  onRenew: () => void;
}): ReactElement {
  const t = useT(enrollDict);
  const now = useNow(1000);
  const navigate = useNavigate();
  const servers = useServers();
  const server = servers.data?.find((s) => s.name === name);
  const connected = server?.connected === true;
  const expires = new Date(res.expiresAt);
  const leftMin = Math.ceil((expires.getTime() - now.getTime()) / 60_000);
  const expired = leftMin <= 0 && !connected;

  return (
    <div className="hz-dialog-body">
      <div className="app-enroll-state" aria-live="polite">
        {connected ? (
          <StatusDot status="ok" label={t('isConnected', { name })} />
        ) : expired ? (
          <StatusDot status="off" label={t('tokenExpired')} />
        ) : (
          <StatusDot status="busy" label={t('waitingFor', { name })} />
        )}
      </div>
      {connected ? (
        <p className="hz-dialog-text">{t('reports', { name })}</p>
      ) : expired ? (
        <p className="hz-dialog-text">{t('tokenExpiredText', { time: formatTime(expires) })}</p>
      ) : (
        <>
          <p className="hz-dialog-text">
            {t('runOn', { name, time: formatTime(expires), left: leftMin })}
          </p>
          <CopyBlock label={t('oneLiner')} text={res.dockerRun} />
          <CopyBlock label={t('asCompose')} text={res.compose} />
          <CopyBlock label={t('token')} text={res.token} inline />
        </>
      )}
      <div className="hz-dialog-foot">
        {expired ? (
          <>
            <Button onClick={onClose}>{t('close')}</Button>
            <Button variant="primary" onClick={onRenew}>
              {t('newToken')}
            </Button>
          </>
        ) : connected && server ? (
          <>
            <Button onClick={onClose}>{t('close')}</Button>
            <Button
              variant="primary"
              onClick={() => {
                onClose();
                void navigate(`/servers/${server.id}`);
              }}
            >
              {t('openServer')}
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>{t('close')}</Button>
        )}
      </div>
    </div>
  );
}

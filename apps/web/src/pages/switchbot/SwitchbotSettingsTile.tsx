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
import { useT } from '../../i18n/dict.js';
import { switchbotDict } from './i18n.js';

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
  const t = useT(switchbotDict);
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
    onSuccess: (next) => after(next, t('savedNotice')),
  });
  const refresh = useMutation({
    mutationFn: refreshSwitchbot,
    onSuccess: (next) => {
      qc.setQueryData(switchbotKey, next);
      void qc.invalidateQueries({ queryKey: switchbotSettingsKey });
      setNotice(next.cloud === 'ok' ? t('reloaded') : null);
    },
  });
  const remove = useMutation({
    mutationFn: clearSwitchbotCredentials,
    onSuccess: (next) => {
      setConfirm(false);
      after(next, t('deleted'));
    },
  });

  const locks = state.devices.filter((d) => d.kind === 'lock');
  const options = [
    { value: '', label: t('guestLockNone') },
    ...locks.map((d) => ({
      value: refKey(d),
      label: `${d.name} (${t(d.source === 'ha' ? 'via_ha' : 'via_cloud')})`,
    })),
  ];

  function submit(e: FormEvent): void {
    e.preventDefault();
    setNotice(null);
    const next: typeof errors = {};
    const tok = token.trim();
    const sec = secret.trim();
    if (tok || sec) {
      if (!tok) next.token = t('errTokenMissing');
      else if (tok.length < 16) next.token = t('errTokenShort');
      if (!sec) next.secret = t('errSecretMissing');
      else if (sec.length < 8) next.secret = t('errSecretShort');
    }
    const ha = parseHaLocks(haText);
    if (ha.error) next.ha = ha.error;
    setErrors(next);
    if (Object.keys(next).length) return;
    const body: SwitchbotSettingsUpdate = {};
    if (tok && sec) {
      body.token = tok;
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
      setNotice(t('noChange'));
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
      title={guideOpen ? t('setupTitle') : t('settingsTitle')}
      icon="link"
      status={cloudStatus}
      statusLabel={!s.tokenSet ? t('cloudOff') : s.lastError ? t('cloudFailed') : t('cloudOk')}
    >
      {guideOpen ? (
        <Guide />
      ) : (
        <details className="app-finance-guide">
          <summary>{t('guideSummary')}</summary>
          <Guide />
        </details>
      )}
      <p className="app-cost-budget" data-testid="switchbot-cloud-status">
        <StatusDot status={cloudStatus} className="app-status-auto" />
        <span>
          {!s.tokenSet
            ? t('statusNone')
            : s.lastError
              ? t('statusError', { error: switchbotErrorText(s.lastError) })
              : s.lastOkAt
                ? t('statusOk', { when: formatWhen(new Date(s.lastOkAt)) })
                : t('statusSaved')}
        </span>
      </p>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <Field
            label={t('token')}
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
            hint={s.tokenSet ? t('tokenKeep') : t('tokenFrom')}
            spellCheck={false}
            maxLength={512}
          />
          <Field
            label={t('secret')}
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
            hint={t('secretHint')}
            spellCheck={false}
            maxLength={256}
          />
          <Field
            label={t('haLocks')}
            mono
            value={haText}
            onChange={(e) => {
              setHaText(e.target.value);
              setErrors((x) => ({ ...x, ha: undefined }));
            }}
            placeholder={t('haPlaceholder')}
            error={errors.ha}
            hint={t('haLocksHint')}
            spellCheck={false}
            autoComplete="off"
            maxLength={900}
          />
          <SelectField
            label={t('guestLock')}
            options={options}
            value={guest}
            onChange={(e) => setGuest(e.target.value)}
            hint={t('guestLockHint')}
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
              {t('deleteToken')}
            </Button>
          ) : null}
          <Button icon="refresh" disabled={busy || !s.tokenSet} onClick={() => refresh.mutate()}>
            {refresh.isPending ? t('loading') : t('reload')}
          </Button>
          <Button type="submit" disabled={busy}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
      {confirm ? (
        <ConfirmDialog
          title={t('deleteQ')}
          action={t('delete')}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirm(false)}
        >
          {t('deleteText')}
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

function Guide(): ReactElement {
  const t = useT(switchbotDict);
  return (
    <div className="app-stack" data-testid="switchbot-guide">
      <p className="app-text">{t('guideIntro')}</p>
      <ol className="app-howto">
        <li>{t('guide1')}</li>
        <li>{t('guide2')}</li>
        <li>{t('guide3')}</li>
        <li>{t('guide4')}</li>
      </ol>
      <p className="app-foot-text">{t('guideFoot')}</p>
    </div>
  );
}

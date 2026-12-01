import { useT } from '../../i18n/dict.js';
import { settingsAccessDict } from './i18n-access.js';
import {
  TAILSCALE_DEFAULT_TAG,
  tailscaleClientIdSchema,
  tailscaleClientSecretSchema,
  tailscaleTagSchema,
  type TailscaleSettings,
  type TailscaleSettingsRequest,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Tile } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import {
  clearTailscale,
  fetchTailscale,
  saveTailscale,
  tailscaleKey,
  testTailscale,
} from '../../lib/onboarding.js';

/** The user closed the step-up dialog: no error line for that. */
function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/** ACL snippet for the tag (Access controls → tagOwners). */
export function tagOwnersSnippet(tag: string): string {
  return `"tagOwners": {\n  "${tag}": ["autogroup:admin"]\n}`;
}

/**
 * Settings → Tailscale (M11b): OAuth client for "Server hinzufügen". With it, the
 * command for a new server carries a single-use auth key and joins without a login.
 * Secret write-only; saving and removing need step-up.
 */
export function TailscaleTile(): ReactElement {
  const t = useT(settingsAccessDict);
  const q = useQuery({ queryKey: tailscaleKey, queryFn: ({ signal }) => fetchTailscale(signal) });
  if (!q.data) {
    return (
      <Tile title={t('tsTitle')} icon="lock">
        {q.isError ? (
          <FormError title={shownError(q.error) ?? t('error')} />
        ) : (
          <p className="app-empty">{t('loadingTs')}</p>
        )}
      </Tile>
    );
  }
  // Keyed by the stored values, so a save resets the draft.
  return <TailscaleBody key={`${q.data.clientId ?? ''}:${q.data.tag}`} state={q.data} />;
}

export function TailscaleBody({ state }: { state: TailscaleSettings }): ReactElement {
  const t = useT(settingsAccessDict);
  const qc = useQueryClient();
  const [clientId, setClientId] = useState(state.clientId ?? '');
  const [secret, setSecret] = useState('');
  const [tag, setTag] = useState(state.tag);
  const [errors, setErrors] = useState<{ clientId?: string; secret?: string; tag?: string }>({});
  const onSuccess = (next: TailscaleSettings): void => {
    setSecret('');
    qc.setQueryData(tailscaleKey, next);
  };
  const save = useMutation({ mutationFn: saveTailscale, onSuccess });
  const test = useMutation({ mutationFn: testTailscale, onSuccess });
  const clear = useMutation({ mutationFn: clearTailscale, onSuccess });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const next: typeof errors = {};
    const id = clientId.trim();
    const sec = secret.trim();
    const tg = tag.trim() || TAILSCALE_DEFAULT_TAG;
    if (!tailscaleClientIdSchema.safeParse(id).success) next.clientId = t('tsClientIdErr');
    if (sec && !tailscaleClientSecretSchema.safeParse(sec).success) next.secret = t('tsSecretErr');
    if (!sec && (!state.secretSet || id !== state.clientId)) next.secret = t('tsSecretMissing');
    if (!tailscaleTagSchema.safeParse(tg).success) next.tag = t('tagErr');
    setErrors(next);
    if (Object.keys(next).length) return;
    const body: TailscaleSettingsRequest = { clientId: id, tag: tg };
    if (sec) body.clientSecret = sec;
    save.mutate(body);
  }

  const err = shownError(save.error) ?? shownError(test.error) ?? shownError(clear.error);
  const configured = state.status !== 'off';

  return (
    <Tile
      title={t('tsTitle')}
      icon="lock"
      status={state.status === 'ok' ? 'ok' : state.status === 'error' ? 'crit' : 'off'}
      statusLabel={
        state.status === 'ok' ? t('tsReady') : state.status === 'error' ? t('errorShort') : t('off')
      }
    >
      <dl className="app-kv">
        <dt>{t('status')}</dt>
        <dd data-testid="tailscale-status">
          {state.status === 'ok'
            ? t('tsSelfJoin') +
              (state.lastOkAt ? t('tsChecked', { ago: formatAgo(new Date(state.lastOkAt)) }) : '')
            : state.status === 'error'
              ? (state.error ?? t('errorShort'))
              : t('tsOff')}
        </dd>
        <dt>{t('secret')}</dt>
        <dd>{state.secretSet ? t('secretSaved') : t('noSecret')}</dd>
      </dl>
      <ol className="app-howto">
        <li>{t('tsHowto1')}</li>
        <li>{t('tsHowto2', { tag: tag.trim() || TAILSCALE_DEFAULT_TAG })}</li>
        <li>{t('tsHowto3')}</li>
      </ol>
      <p className="app-text">{t('tsOwnAcls', { tag: tag.trim() || TAILSCALE_DEFAULT_TAG })}</p>
      <CopyBlock
        label={t('snippet')}
        text={tagOwnersSnippet(tag.trim() || TAILSCALE_DEFAULT_TAG)}
      />
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <Field
            label={t('clientId')}
            mono
            autoComplete="off"
            spellCheck={false}
            maxLength={64}
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
            error={errors.clientId}
          />
          <Field
            label={t('tag')}
            mono
            autoComplete="off"
            spellCheck={false}
            maxLength={60}
            value={tag}
            onChange={(e) => setTag(e.target.value)}
            hint={t('tagHint')}
            error={errors.tag}
          />
          <Field
            className="app-fields-wide"
            label={state.secretSet ? 'Neues Secret' : t('secret')}
            mono
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            maxLength={220}
            value={secret}
            placeholder={state.secretSet ? t('secretSaved') : 'tskey-client-…'}
            onChange={(e) => setSecret(e.target.value)}
            hint={state.secretSet ? t('secretKeepHint') : t('secretNewHint')}
            error={errors.secret}
          />
        </div>
        {err ? <FormError title={err} /> : null}
        {save.isSuccess && !save.isPending && state.status === 'ok' ? (
          <Alert tone="ok" title={t('savedChecked')}>
            {t('tsSavedText')}
          </Alert>
        ) : null}
        <div className="hz-form-actions">
          {configured ? (
            <>
              <Button variant="danger" disabled={clear.isPending} onClick={() => clear.mutate()}>
                {t('remove')}
              </Button>
              <Button disabled={test.isPending} onClick={() => test.mutate()}>
                {t('check')}
              </Button>
            </>
          ) : null}
          <Button type="submit" variant="primary" disabled={save.isPending}>
            {t('save')}
          </Button>
        </div>
      </form>
    </Tile>
  );
}

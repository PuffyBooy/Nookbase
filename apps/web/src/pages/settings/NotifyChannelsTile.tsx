import { useT } from '../../i18n/dict.js';
import { settingsNotifyDict } from './i18n-notify.js';
import type { NotifyChannel, NotifyChannelId, NotifyChannelUpdateRequest } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatWhen } from '../../lib/format.js';
import {
  CHANNEL_LABEL,
  MIN_LEVEL_OPTIONS,
  NTFY_DEFAULT_SERVER,
  buildChannelSecrets,
  channelStatus,
  channelStatusText,
  channelTestErrorText,
  channelToForm,
  deleteNotifyChannel,
  fetchNotifyChannels,
  notifyChannelsKey,
  saveNotifyChannel,
  testNotifyChannel,
  type ChannelErrors,
  type ChannelForm,
} from '../../lib/notifyChannels.js';

function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

/**
 * Einstellungen → Meldungskanäle (SPEC 16): Discord, Telegram, ntfy. Same push policy
 * (quiet hours, warn bundle) as the phone. Secrets never come back ("gesetzt").
 */
export function NotifyChannelsTile(): ReactElement {
  const t = useT(settingsNotifyDict);
  const channels = useQuery({
    queryKey: notifyChannelsKey,
    queryFn: ({ signal }) => fetchNotifyChannels(signal),
  });
  return (
    <Tile title={t('channels')} icon="bell">
      <p className="app-text">{t('channelsText')}</p>
      {channels.isError && !channels.data ? <FormError title={errorText(channels.error)} /> : null}
      {channels.data ? (
        <div className="app-channels">
          {channels.data.map((c) => (
            <ChannelSection key={c.id} channel={c} />
          ))}
        </div>
      ) : channels.isPending ? (
        <p className="app-empty">{t('loadingChannels')}</p>
      ) : null}
    </Tile>
  );
}

export function ChannelSection({ channel: c }: { channel: NotifyChannel }): ReactElement {
  const t = useT(settingsNotifyDict);
  const qc = useQueryClient();
  const [form, setForm] = useState<ChannelForm>(() => channelToForm(c));
  const [errors, setErrors] = useState<ChannelErrors>({});
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState<'saved' | 'sent' | null>(null);

  const store = (next: NotifyChannel): void => {
    qc.setQueryData<NotifyChannel[]>(notifyChannelsKey, (old) =>
      old ? old.map((x) => (x.id === next.id ? next : x)) : old,
    );
  };
  const save = useMutation({
    mutationFn: (body: NotifyChannelUpdateRequest) => saveNotifyChannel(c.id, body),
    onSuccess: (next, body) => {
      store(next);
      if (Object.keys(body).some((k) => k !== 'enabled' && k !== 'minLevel')) {
        setForm(channelToForm(next));
        setNotice('saved');
      }
    },
  });
  const test = useMutation({
    mutationFn: () => testNotifyChannel(c.id),
    onSuccess: () => setNotice('sent'),
    onSettled: () => void qc.invalidateQueries({ queryKey: notifyChannelsKey }),
  });
  const remove = useMutation({
    mutationFn: () => deleteNotifyChannel(c.id),
    onSuccess: () => {
      setRemoving(false);
      setNotice(null);
      void qc.invalidateQueries({ queryKey: notifyChannelsKey });
    },
  });

  const set = <K extends keyof ChannelForm>(k: K, v: ChannelForm[K]): void => {
    setForm((f) => ({ ...f, [k]: v }));
    setNotice(null);
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { patch, errors: next } = buildChannelSecrets(c, form);
    setErrors(next);
    if (Object.keys(next).length || Object.keys(patch).length === 0) return;
    // A freshly configured channel is switched on with it.
    save.mutate(c.configured ? patch : { ...patch, enabled: true });
  }

  const busy = save.isPending || test.isPending || remove.isPending;
  const err =
    shownError(save.error) ??
    (test.error && !isApiError(test.error, 'step_up_required')
      ? channelTestErrorText(test.error)
      : null);
  const label = CHANNEL_LABEL[c.id];
  const secretHint = t('secretKeep');

  return (
    <section className="app-channel" aria-label={label} data-testid={`channel-${c.id}`}>
      <div className="app-channel-head">
        <Toggle
          label={label}
          hint={c.configured ? undefined : 'erst Zugangsdaten eintragen'}
          checked={c.enabled}
          disabled={!c.configured || busy}
          onChange={(next) => save.mutate({ enabled: next })}
        />
      </div>
      <dl className="app-kv">
        <dt>{t('status')}</dt>
        <dd>
          <StatusDot status={channelStatus(c)} label={channelStatusText(c)} />
        </dd>
        <dt>{t('lastSent')}</dt>
        <dd>
          {c.lastSentAt
            ? `${formatWhen(new Date(c.lastSentAt))} · ${formatAgo(new Date(c.lastSentAt))}`
            : t('never')}
        </dd>
        {c.lastError ? (
          <>
            <dt>{t('lastError')}</dt>
            <dd>{c.lastError}</dd>
          </>
        ) : null}
      </dl>
      <form className="hz-form" onSubmit={submit} noValidate>
        <SelectField
          label={t('minLevel')}
          value={c.minLevel}
          disabled={busy}
          onChange={(e) => save.mutate({ minLevel: e.target.value as NotifyChannel['minLevel'] })}
          options={MIN_LEVEL_OPTIONS}
          hint={t('minLevelHint')}
        />
        {c.id === 'discord' ? (
          <Field
            label={t('webhookUrl')}
            mono
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={300}
            value={form.discordWebhook}
            placeholder={c.configured ? 'gesetzt' : 'https://discord.com/api/webhooks/…'}
            onChange={(e) => set('discordWebhook', e.target.value)}
            hint={c.configured ? secretHint : t('webhookHint')}
            error={errors.discordWebhook}
          />
        ) : null}
        {c.id === 'telegram' ? (
          <div className="app-fields">
            <Field
              label={t('botToken')}
              mono
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={100}
              value={form.telegramBotToken}
              placeholder={c.configured ? 'gesetzt' : '123456:ABC…'}
              onChange={(e) => set('telegramBotToken', e.target.value)}
              hint={c.configured ? secretHint : t('botTokenHint')}
              error={errors.telegramBotToken}
            />
            <Field
              label={t('chatId')}
              mono
              autoComplete="off"
              spellCheck={false}
              maxLength={40}
              value={form.telegramChatId}
              placeholder={c.configured ? 'gesetzt' : '-1001234567890'}
              onChange={(e) => set('telegramChatId', e.target.value)}
              hint={c.configured ? secretHint : t('chatIdHint')}
              error={errors.telegramChatId}
            />
          </div>
        ) : null}
        {c.id === 'ntfy' ? (
          <>
            <Field
              label={t('server')}
              mono
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              maxLength={200}
              value={form.ntfyServer}
              placeholder={NTFY_DEFAULT_SERVER}
              onChange={(e) => set('ntfyServer', e.target.value)}
              hint={t('newServerHint')}
              error={errors.ntfyServer}
            />
            <div className="app-fields">
              <Field
                label={t('topic')}
                mono
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={64}
                value={form.ntfyTopic}
                placeholder={c.configured ? 'gesetzt' : 'homelab-a8f3k2'}
                onChange={(e) => set('ntfyTopic', e.target.value)}
                hint={c.configured ? secretHint : t('topicHint')}
                error={errors.ntfyTopic}
              />
              <Field
                label={t('tokenOptional')}
                mono
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={64}
                value={form.ntfyToken}
                placeholder={c.tokenSet ? 'gesetzt' : 'tk_…'}
                onChange={(e) => set('ntfyToken', e.target.value)}
                hint={c.tokenSet ? secretHint : t('tokenHint')}
                error={errors.ntfyToken}
              />
            </div>
            {c.tokenSet ? (
              <label className="app-check app-check-line">
                <input
                  type="checkbox"
                  checked={form.removeNtfyToken}
                  onChange={(e) => set('removeNtfyToken', e.target.checked)}
                />
                <span>{t('removeToken')}</span>
              </label>
            ) : null}
          </>
        ) : null}
        {err ? <FormError title={err} /> : null}
        {notice === 'saved' && !save.isPending ? (
          <Alert tone="ok" title={t('channelSaved', { label })}>
            {t('testHint')}
          </Alert>
        ) : null}
        {notice === 'sent' && !test.isPending ? (
          <Alert tone="ok" title={t('testSentChannel', { label })} />
        ) : null}
        <div className="hz-form-actions">
          {c.configured ? (
            <Button variant="danger" disabled={busy} onClick={() => setRemoving(true)}>
              {t('remove')}
            </Button>
          ) : null}
          <Button
            icon="bell"
            disabled={busy || !c.configured}
            onClick={() => {
              setNotice(null);
              test.mutate();
            }}
          >
            {t('testMessage')}
          </Button>
          <Button type="submit" disabled={busy}>
            {t('save')}
          </Button>
        </div>
      </form>
      {removing ? (
        <RemoveChannelDialog
          id={c.id}
          busy={remove.isPending}
          error={shownError(remove.error)}
          onConfirm={() => remove.mutate()}
          onClose={() => setRemoving(false)}
        />
      ) : null}
    </section>
  );
}

function RemoveChannelDialog({
  id,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  id: NotifyChannelId;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsNotifyDict);
  return (
    <Dialog open onClose={onClose} title={t('removeLabel', { name: CHANNEL_LABEL[id] })}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">{t('removeText')}</p>
        {error ? <FormError title={error} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button variant="danger" disabled={busy} onClick={onConfirm}>
            {t('remove')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

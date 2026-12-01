import { useT } from '../../i18n/dict.js';
import { settingsOpsDict } from './i18n-ops.js';
import type { DiscordBinding, DiscordBotState } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useLocation } from 'react-router';
import { Alert, Badge, Button, Tile } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { formatNumber } from '../../lib/format.js';
import {
  DISCORD_COMMAND_HELP,
  DISCORD_STATUS,
  DISCORD_STATUS_TAG,
  DISCORD_TOKEN_RE,
  discordBotKey,
  discordInviteUrl,
  fetchDiscordBot,
  isSnowflake,
  saveDiscordBinding,
  saveDiscordBot,
  SHARE_STATE_TEXT,
  shownError,
  type DiscordBotPatch,
} from '../../lib/ops.js';

/**
 * Settings → Discord-Bot (module discordbot): token (write-only), application and guild id,
 * invite link and the Discord user id per share link. Saving the bot settings needs step-up.
 */
export function DiscordBotTile(): ReactElement {
  const t = useT(settingsOpsDict);
  const bot = useQuery({
    queryKey: discordBotKey,
    queryFn: ({ signal }) => fetchDiscordBot(signal),
    refetchInterval: (q) => (q.state.data?.status === 'connecting' ? 2000 : 30_000),
  });
  const { hash } = useLocation();
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (hash === '#discord-bot' && bot.data) anchor.current?.scrollIntoView({ block: 'start' });
  }, [hash, bot.data]);

  return (
    <div id="discord-bot" ref={anchor} className="app-anchor app-settings-wide">
      {bot.data ? (
        <DiscordBotBody state={bot.data} />
      ) : (
        <Tile title={t('discordBot')} icon="users">
          {bot.isError ? (
            <FormError title={shownError(bot.error) ?? t('error')} />
          ) : (
            <p className="app-empty">{t('loadingBot')}</p>
          )}
        </Tile>
      )}
    </div>
  );
}

export function DiscordBotBody({ state }: { state: DiscordBotState }): ReactElement {
  return (
    <div className="app-stack">
      <DiscordSettings state={state} />
      <DiscordBindings bindings={state.bindings} />
    </div>
  );
}

function DiscordSettings({ state }: { state: DiscordBotState }): ReactElement {
  const t = useT(settingsOpsDict);
  const qc = useQueryClient();
  const [appId, setAppId] = useState(state.applicationId ?? '');
  const [guildId, setGuildId] = useState(state.guildId ?? '');
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<{ appId?: string; guildId?: string; token?: string }>({});
  const [removing, setRemoving] = useState(false);

  const save = useMutation({
    mutationFn: (body: DiscordBotPatch) => saveDiscordBot(body),
    onSuccess: (next) => {
      setToken('');
      setRemoving(false);
      qc.setQueryData(discordBotKey, next);
      setAppId(next.applicationId ?? '');
      setGuildId(next.guildId ?? '');
    },
  });

  function ids(): { applicationId: string | null; guildId: string | null } | null {
    const next: typeof errors = {};
    const a = appId.trim();
    const g = guildId.trim();
    if (a && !isSnowflake(a)) next.appId = t('idError');
    if (g && !isSnowflake(g)) next.guildId = t('idError');
    setErrors(next);
    if (Object.keys(next).length) return null;
    return { applicationId: a || null, guildId: g || null };
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    const base = ids();
    if (!base) return;
    const tok = token.trim();
    if (tok && !DISCORD_TOKEN_RE.test(tok)) {
      setErrors({ token: t('notAToken') });
      return;
    }
    save.mutate(tok ? { ...base, token: tok } : base);
  }

  const invite = discordInviteUrl(appId);
  const err = shownError(save.error);

  return (
    <Tile
      title={t('discordBot')}
      icon="users"
      status={DISCORD_STATUS[state.status]}
      statusLabel={DISCORD_STATUS_TAG[state.status]}
    >
      <dl className="app-kv">
        <dt>{t('status')}</dt>
        <dd data-testid="discord-status">{state.statusText}</dd>
        <dt>{t('token')}</dt>
        <dd data-testid="discord-token-state">{state.tokenSet ? t('tokenSaved') : t('noToken')}</dd>
      </dl>
      <ol className="app-howto">
        <li>{t('howto1')}</li>
        <li>{t('howto2')}</li>
        <li>{t('howto3')}</li>
      </ol>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-fields">
          <Field
            label={t('appId')}
            mono
            inputMode="numeric"
            autoComplete="off"
            maxLength={20}
            value={appId}
            onChange={(e) => setAppId(e.target.value)}
            error={errors.appId}
          />
          <Field
            label={t('guildId')}
            mono
            inputMode="numeric"
            autoComplete="off"
            maxLength={20}
            value={guildId}
            onChange={(e) => setGuildId(e.target.value)}
            hint={t('guildHint')}
            error={errors.guildId}
          />
          <Field
            className="app-fields-wide"
            label={state.tokenSet ? t('newBotToken') : t('botToken')}
            mono
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            maxLength={120}
            value={token}
            placeholder={state.tokenSet ? t('tokenSaved') : ''}
            onChange={(e) => setToken(e.target.value)}
            hint={state.tokenSet ? t('tokenKeepHint') : t('tokenNewHint')}
            error={errors.token}
          />
        </div>
        {invite ? <CopyBlock label={t('inviteLink')} text={invite} inline /> : null}
        {err && !removing ? <FormError title={err} /> : null}
        {save.isSuccess && !save.isPending ? (
          <Alert tone="ok" title={t('saved')}>
            {t('reconnects')}
          </Alert>
        ) : null}
        <div className="hz-form-actions">
          {state.tokenSet ? (
            <Button variant="danger" onClick={() => setRemoving(true)}>
              {t('deleteToken')}
            </Button>
          ) : null}
          <Button type="submit" variant="primary" disabled={save.isPending}>
            {t('save')}
          </Button>
        </div>
      </form>
      <h3 className="hz-label app-subhead">{t('commands')}</h3>
      <dl className="app-kv" data-testid="discord-commands">
        {DISCORD_COMMAND_HELP.map((c) => (
          <DiscordCommand key={c.cmd} cmd={c.cmd} text={c.text} />
        ))}
      </dl>
      {removing ? (
        <Dialog open onClose={() => setRemoving(false)} title={t('deleteTokenTitle')}>
          <div className="hz-dialog-body">
            <p className="hz-dialog-text">{t('deleteTokenText')}</p>
            {err ? <FormError title={err} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={() => setRemoving(false)} data-autofocus="">
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={save.isPending}
                onClick={() =>
                  save.mutate({
                    token: null,
                    applicationId: state.applicationId,
                    guildId: state.guildId,
                  })
                }
              >
                {t('delete')}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </Tile>
  );
}

function DiscordCommand({ cmd, text }: { cmd: string; text: string }): ReactElement {
  return (
    <>
      <dt className="hz-mono">{cmd}</dt>
      <dd>{text}</dd>
    </>
  );
}

function DiscordBindings({ bindings }: { bindings: DiscordBinding[] }): ReactElement {
  const t = useT(settingsOpsDict);
  return (
    <Tile title={t('friends')} icon="users" count={formatNumber(bindings.length, 0)} flush>
      <p className="app-text app-pad">{t('friendsText')}</p>
      {bindings.length === 0 ? (
        <p className="app-empty app-pad">{t('noBinding')}</p>
      ) : (
        bindings.map((b) => (
          // Keyed by the stored id, so a saved value resets the draft.
          <BindingRow key={`${b.shareId}:${b.discordUserId ?? ''}`} binding={b} />
        ))
      )}
    </Tile>
  );
}

export function BindingRow({ binding }: { binding: DiscordBinding }): ReactElement {
  const t = useT(settingsOpsDict);
  const qc = useQueryClient();
  const [value, setValue] = useState(binding.discordUserId ?? '');
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (id: string | null) => saveDiscordBinding(binding.shareId, id),
    onSuccess: (next) => qc.setQueryData(discordBotKey, next),
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const v = value.trim();
    if (v && !isSnowflake(v)) {
      setError(t('idError'));
      return;
    }
    setError(null);
    save.mutate(v || null);
  }

  const dirty = value.trim() !== (binding.discordUserId ?? '');
  const err = error ?? shownError(save.error);
  return (
    <form className="hz-row app-binding" onSubmit={submit} noValidate data-testid="discord-binding">
      <div className="hz-row-main">
        <span className="hz-row-name">{binding.person}</span>
        <span className="hz-row-sub">
          {t('linkState', { game: binding.gameName, state: SHARE_STATE_TEXT[binding.shareState] })}
        </span>
      </div>
      <div className="hz-row-meta">
        {binding.shareState === 'active' ? (
          binding.discordUserId ? (
            <Badge tone="ok">{t('linked')}</Badge>
          ) : (
            <Badge>{t('notLinked')}</Badge>
          )
        ) : (
          <Badge tone="warn">{t('noEffect')}</Badge>
        )}
      </div>
      <div className="app-binding-field">
        <Field
          label={t('userIdOf', { person: binding.person })}
          mono
          inputMode="numeric"
          autoComplete="off"
          maxLength={20}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          hint={t('userIdHint')}
          error={err}
        />
      </div>
      <div className="hz-row-actions">
        <Button size="sm" type="submit" disabled={save.isPending || !dirty}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}

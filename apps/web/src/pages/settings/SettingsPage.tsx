import type { SessionInfo } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { PASSWORD_MIN } from '@hz/shared';
import { Alert, Badge, Button, Icon, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { RecoveryCodes } from '../../components/RecoveryCodes.js';
import { isApiError } from '../../lib/api.js';
import {
  authStateKey,
  fetchSessions,
  logout,
  regenerateRecoveryCodes,
  revokeSession,
  sessionsKey,
} from '../../lib/auth.js';
import { errorText } from '../../lib/errors.js';
import { describeUserAgent, formatAgo, formatDateTime, formatTime } from '../../lib/format.js';
import { changePassword } from '../../lib/settings.js';
import { useAuthState } from '../../lib/useAuthState.js';
import { BackupTargetTile } from './BackupTargetTile.js';
import { NasTile } from './NasTile.js';
import { BackupTile } from './BackupTile.js';
import { ChecksSettingsTile } from './ChecksSettingsTile.js';
import { AgentsSettingsTile, ServersSettingsTile } from './ServerSettingsTiles.js';
import { TotpDialog } from './TotpDialog.js';
import { WallDevicesTile } from './WallDevicesTile.js';
import { GithubAccessTile } from './GithubAccessTile.js';
import { GithubTile } from './GithubTiles.js';
import { HaEntitiesTile, HaSettingsTile } from './HaTiles.js';
import { NotifyTile, PushTile } from './PushTiles.js';
import { FriendAccessTile } from './FriendAccessTile.js';
import { ShareGatewayTile } from './ShareGatewayTile.js';
import { IngressTile } from './RelayTiles.js';
import { ModulesTile } from './ModulesTile.js';
import { UpdatesSettingsTile } from './UpdatesSettingsTile.js';
import { TailscaleTile } from './TailscaleTile.js';
import { DiscordBotTile } from './DiscordBotTile.js';
import { AiTile } from './AiTile.js';
import { VoiceTile } from './VoiceTile.js';
import { enabledIntegrations, IntegrationTiles } from './IntegrationTiles.js';
import { NotifyChannelsTile } from './NotifyChannelsTile.js';
import { useModules } from '../../lib/useModules.js';
import { useT } from '../../i18n/dict.js';
import { AppearanceTile } from './AppearanceTile.js';
import { MediaTile } from './MediaTile.js';
import { settingsDict } from './i18n.js';
import { categoryOf, SETTINGS_CATEGORIES, type SettingsCategory } from './categories.js';

type CatKey = `cat_${SettingsCategory}`;
type CatSubKey = `catSub_${SettingsCategory}`;

type Modules = ReturnType<typeof useModules>;

/** Integrations only appear while at least one of their modules is on. */
function hasIntegrations(modules: Modules): boolean {
  return (
    modules.github ||
    modules.homeassistant ||
    modules.voice ||
    modules.discordbot ||
    modules.ai ||
    enabledIntegrations(modules).length > 0
  );
}

function visibleCategories(modules: Modules): SettingsCategory[] {
  return SETTINGS_CATEGORIES.map((c) => c.id).filter(
    (id) => id !== 'anbindungen' || hasIntegrations(modules),
  );
}

function Anchor({
  id,
  wide = false,
  children,
}: {
  id: string;
  wide?: boolean;
  children: ReactNode;
}): ReactElement {
  return (
    <div id={id} className={wide ? 'app-anchor app-settings-wide' : 'app-anchor'}>
      {children}
    </div>
  );
}

export function SettingsPage(): ReactElement {
  const { hash } = useLocation();
  const modules = useModules();
  const t = useT(settingsDict);
  const visible = visibleCategories(modules);
  const wanted = categoryOf(hash);
  const current = visible.includes(wanted) ? wanted : 'konto';

  // A category link shows the category from its top; a deeper anchor scrolls to its tile.
  // Tiles with their own anchor (github, ha, eingaenge, anbindung-* …) scroll themselves.
  useEffect(() => {
    const id = decodeURIComponent(hash.slice(1));
    if (!id || SETTINGS_CATEGORIES.some((c) => c.id === id)) {
      window.scrollTo({ top: 0 });
      return;
    }
    document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, [hash, modules]);

  return (
    <div className="app-set">
      <nav className="app-set-list" aria-label={t('sectionsNav')}>
        {visible.map((id) => {
          const icon = SETTINGS_CATEGORIES.find((c) => c.id === id)?.icon ?? 'plug';
          return (
            <a
              key={id}
              href={`#${id}`}
              className="app-set-item"
              aria-current={id === current ? 'page' : undefined}
            >
              <span className="app-set-icon">
                <Icon name={icon} />
              </span>
              <span className="app-set-text">
                <span className="app-set-name">{t(`cat_${id}` as CatKey)}</span>
                <span className="app-set-sub">{t(`catSub_${id}` as CatSubKey)}</span>
              </span>
            </a>
          );
        })}
      </nav>
      <section className="app-set-pane" aria-labelledby="settings-cat-title">
        <header className="app-set-head">
          <h2 id="settings-cat-title" className="app-set-title">
            {t(`cat_${current}` as CatKey)}
          </h2>
          <p className="app-set-lead">{t(`catSub_${current}` as CatSubKey)}</p>
        </header>
        <div className="app-settings app-set-tiles" data-category={current}>
          <CategoryTiles id={current} modules={modules} />
        </div>
      </section>
    </div>
  );
}

function CategoryTiles({ id, modules }: { id: SettingsCategory; modules: Modules }): ReactElement {
  const t = useT(settingsDict);
  switch (id) {
    case 'konto':
      return (
        <>
          <Anchor id="konto">
            <AccountTile />
          </Anchor>
          <RecoveryTile />
          <SessionsTile />
        </>
      );
    case 'darstellung':
      return (
        <>
          <Anchor id="darstellung">
            <AppearanceTile />
          </Anchor>
          <MediaTile />
          {/* Each device row has a pairing badge and two actions. */}
          <Anchor id="wandmodus" wide>
            <WallDevicesTile />
          </Anchor>
        </>
      );
    case 'module':
      return (
        <Anchor id="module">
          <ModulesTile />
        </Anchor>
      );
    case 'server':
      return (
        <>
          <Anchor id="server">
            <ServersSettingsTile />
          </Anchor>
          <Anchor id="agents">
            <AgentsSettingsTile />
          </Anchor>
          <Anchor id="updates" wide>
            <UpdatesSettingsTile />
          </Anchor>
        </>
      );
    case 'zugang':
      return (
        <>
          <Anchor id="tailscale" wide>
            <TailscaleTile />
          </Anchor>
          {modules.games ? (
            <>
              <FriendAccessTile />
              <ShareGatewayTile />
              {/* Each server row has a status, a firewall line and an action. */}
              <IngressTile />
            </>
          ) : null}
        </>
      );
    case 'meldungen':
      return (
        <>
          <Anchor id="checks">
            <ChecksSettingsTile />
          </Anchor>
          <Anchor id="push">
            <PushTile />
          </Anchor>
          <NotifyTile />
          <Anchor id="meldungskanaele">
            <NotifyChannelsTile />
          </Anchor>
        </>
      );
    case 'anbindungen':
      return (
        <>
          {modules.github ? <GithubTile /> : null}
          {modules.github ? <GithubAccessTile /> : null}
          {modules.homeassistant ? (
            <>
              <HaSettingsTile />
              <HaEntitiesTile />
            </>
          ) : null}
          {modules.voice ? <VoiceTile /> : null}
          {enabledIntegrations(modules).length ? (
            <>
              <div id="anbindungen" className="app-anchor app-settings-wide app-settings-group">
                <h3 className="hz-label">{t('sec_anbindungen')}</h3>
                <p className="app-text">{t('integrationsText')}</p>
              </div>
              <IntegrationTiles modules={modules} />
            </>
          ) : null}
          {modules.discordbot ? <DiscordBotTile /> : null}
          {modules.ai ? <AiTile /> : null}
        </>
      );
    case 'backup':
      return (
        <>
          <Anchor id="backup">
            <BackupTile />
          </Anchor>
          {modules.storage ? (
            // Each target row has the share state and the last run.
            <Anchor id="backup-ziel" wide>
              <BackupTargetTile />
            </Anchor>
          ) : null}
          {modules.storage ? (
            <Anchor id="nas" wide>
              <NasTile />
            </Anchor>
          ) : null}
        </>
      );
  }
}

function AccountTile(): ReactElement {
  const { data } = useAuthState();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [pwOpen, setPwOpen] = useState(false);
  const [pwDone, setPwDone] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);
  const [totpDone, setTotpDone] = useState(false);
  const t = useT(settingsDict);
  const out = useMutation({
    mutationFn: logout,
    onSuccess: () => {
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'auth' });
      queryClient.setQueryData(authStateKey, { setupRequired: false, authenticated: false });
    },
    onError: (err) => setError(errorText(err)),
  });
  // The core only sends stepUpUntil while step-up is active.
  const stepUpUntil = data?.stepUpUntil ? new Date(data.stepUpUntil) : null;

  return (
    <Tile title={t('account')} icon="users">
      <dl className="app-kv">
        <dt>{t('user')}</dt>
        <dd>{data?.username ?? '—'}</dd>
        <dt>{t('secondFactor')}</dt>
        <dd>{t('totpActive')}</dd>
        <dt>{t('confirmation')}</dt>
        <dd>
          {stepUpUntil ? t('validUntil', { time: formatTime(stepUpUntil) }) : t('noneActive')}
        </dd>
      </dl>
      {error ? <FormError title={error} /> : null}
      {pwDone ? (
        <Alert tone="ok" title={t('pwChanged')}>
          {t('othersSignedOut')}
        </Alert>
      ) : null}
      {totpDone ? (
        <Alert tone="ok" title={t('totpRenewed')}>
          {t('totpRenewedText')}
        </Alert>
      ) : null}
      <div className="hz-form-actions">
        <Button icon="door" onClick={() => out.mutate()} disabled={out.isPending}>
          {t('signOut')}
        </Button>
        <Button icon="lock" onClick={() => setPwOpen(true)}>
          {t('changePassword')}
        </Button>
        <Button icon="refresh" onClick={() => setTotpOpen(true)}>
          {t('renewTotp')}
        </Button>
      </div>
      {totpOpen ? (
        <TotpDialog
          onClose={(changed) => {
            setTotpOpen(false);
            if (changed) setTotpDone(true);
          }}
        />
      ) : null}
      {pwOpen ? (
        <PasswordDialog
          onClose={(changed) => {
            setPwOpen(false);
            if (changed) setPwDone(true);
          }}
        />
      ) : null}
    </Tile>
  );
}

function PasswordDialog({ onClose }: { onClose: (changed: boolean) => void }): ReactElement {
  const queryClient = useQueryClient();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const t = useT(settingsDict);
  const change = useMutation({
    mutationFn: () => changePassword(current, next),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: sessionsKey });
      onClose(true);
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (next.length < PASSWORD_MIN) {
      setFieldError(t('atLeast', { min: PASSWORD_MIN }));
      return;
    }
    if (next !== repeat) {
      setFieldError(t('pwDiffer'));
      return;
    }
    setFieldError(null);
    change.mutate();
  }

  const err =
    change.error && !isApiError(change.error, 'step_up_required')
      ? isApiError(change.error, 'invalid_credentials')
        ? t('currentWrong')
        : errorText(change.error)
      : null;

  return (
    <Dialog open onClose={() => onClose(false)} title={t('changePassword')}>
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">{t('pwDialogText')}</p>
        <Field
          label={t('currentPassword')}
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          data-autofocus=""
        />
        <Field
          label={t('newPassword')}
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          hint={t('atLeast', { min: PASSWORD_MIN })}
        />
        <Field
          label={t('newPasswordRepeat')}
          type="password"
          autoComplete="new-password"
          value={repeat}
          onChange={(e) => setRepeat(e.target.value)}
          error={fieldError}
        />
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={() => onClose(false)}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" disabled={change.isPending || !current || !next}>
            {t('change')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function SessionsTile(): ReactElement {
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: sessionsKey,
    queryFn: ({ signal }) => fetchSessions(signal),
  });
  const [error, setError] = useState<string | null>(null);
  const t = useT(settingsDict);
  const revoke = useMutation({
    mutationFn: revokeSession,
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: sessionsKey });
    },
    onError: (err) => {
      if (!isApiError(err, 'step_up_required')) setError(errorText(err));
    },
  });
  const [all, setAll] = useState(false);
  const list = sessions.data?.sessions ?? [];
  // The current session first; long lists show the newest few until asked.
  const sorted = [...list].sort((a, b) => Number(b.current) - Number(a.current));
  const shown = all ? sorted : sorted.slice(0, SESSIONS_SHOWN);

  return (
    <Tile title={t('sessions')} icon="lock" count={sessions.data ? list.length : undefined} flush>
      {sessions.isError ? (
        <div className="app-pad">
          <FormError title={errorText(sessions.error)} />
        </div>
      ) : sessions.isPending ? (
        <p className="app-empty app-pad">{t('loadingSessions')}</p>
      ) : (
        shown.map((s) => (
          <SessionRow
            key={s.id}
            session={s}
            busy={revoke.isPending && revoke.variables === s.id}
            onRevoke={() => revoke.mutate(s.id)}
          />
        ))
      )}
      {!all && list.length > SESSIONS_SHOWN ? (
        <div className="app-pad">
          <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
            {t('showAllSessions', { n: list.length })}
          </Button>
        </div>
      ) : null}
      {error ? (
        <div className="app-pad">
          <FormError title={error} />
        </div>
      ) : null}
    </Tile>
  );
}

const SESSIONS_SHOWN = 5;

function SessionRow({
  session,
  busy,
  onRevoke,
}: {
  session: SessionInfo;
  busy: boolean;
  onRevoke: () => void;
}): ReactElement {
  const name = describeUserAgent(session.userAgent);
  const t = useT(settingsDict);
  return (
    <div className="hz-row" data-testid="session-row">
      <div className="hz-row-main">
        <span className="hz-row-name">{name}</span>
        <span className="hz-row-sub">
          {t('since', {
            when: formatDateTime(new Date(session.createdAt)),
            ago: formatAgo(new Date(session.lastSeen)),
          })}
        </span>
      </div>
      <div className="hz-row-meta">
        {session.current ? <Badge>{t('thisSession')}</Badge> : null}
      </div>
      <div className="hz-row-actions">
        {session.current ? null : (
          <Button size="sm" variant="ghost" onClick={onRevoke} disabled={busy}>
            {t('revoke')}
          </Button>
        )}
      </div>
    </div>
  );
}

function RecoveryTile(): ReactElement {
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT(settingsDict);
  const regen = useMutation({
    mutationFn: regenerateRecoveryCodes,
    onSuccess: (res) => {
      setError(null);
      setCodes(res.recoveryCodes);
    },
    onError: (err) => setError(errorText(err)),
  });

  return (
    <Tile title={t('recovery')} icon="refresh">
      {codes ? (
        <>
          <p className="app-text">{t('recoveryNew')}</p>
          <RecoveryCodes codes={codes} />
          <div className="hz-form-actions">
            <Button variant="primary" onClick={() => setCodes(null)}>
              {t('recoverySaved')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="app-text">{t('recoveryText')}</p>
          {error ? <FormError title={error} /> : null}
          <div className="hz-form-actions">
            <Button onClick={() => regen.mutate()} disabled={regen.isPending}>
              {t('regenerate')}
            </Button>
          </div>
        </>
      )}
    </Tile>
  );
}

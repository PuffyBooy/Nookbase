import { FRIEND_OWN_PERMS, type GameSummary, type SharePerm } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { accountLine, ACCOUNTS_HREF, fetchRoles, rolesKey, type Role } from '../../lib/accounts.js';
import { isApiError } from '../../lib/api.js';
import { useGames, useServers, useTemplates } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import {
  createFriend,
  defaultGrantPerms,
  draftOfFriend,
  emptyFriendDraft,
  fetchCreateRequests,
  friendCreateRequestsKey,
  friendQuotaText,
  fetchFriends,
  friendState,
  friendsKey,
  friendSub,
  inviteText,
  inviteUrl,
  ownGameIds,
  pinForCreate,
  removeFriend,
  renewFriendLink,
  revokeFriend,
  updateFriend,
  validateFriend,
  validateFriendUpdate,
  type Friend,
  type FriendCreated,
  type FriendDraft,
  type FriendDraftErrors,
} from '../../lib/friends.js';
import { isModuleOn } from '../../lib/modules.js';
import { encodeQr, qrPath } from '../../lib/qr.js';
import { fetchIngresses, ingressesKey } from '../../lib/relay.js';
import { useModules } from '../../lib/useModules.js';
import { CreateQuotaFields, CreateRequestsTile } from './FriendCreateParts.js';
import { InvitesTile } from './InvitesTile.js';
import {
  EXPIRY_OPTIONS,
  PERM_TEXT,
  permsFor,
  permsText,
  type ShareExpiry,
} from '../../lib/shares.js';
import { common } from '../../i18n/common.js';
import { tr, useT } from '../../i18n/dict.js';
import { gameFriendCreateDict, gameFriendsDict, gameInviteDict } from './i18n.js';

const tx = tr(gameFriendsDict);
const ti = tr(gameInviteDict);

const shownError = (err: unknown): string | null =>
  !err || isApiError(err, 'step_up_required') ? null : errorText(err);

/**
 * /games/friends (M26): friends with one personal link for several game servers. Inviting
 * shows the link once with copy, QR code and the phone's share menu. Revoking works at
 * once (410 for the friend), a new link makes the old one invalid.
 */
export function FriendsPage(): ReactElement {
  const t = useT(gameFriendsDict);
  const friends = useQuery({ queryKey: friendsKey, queryFn: ({ signal }) => fetchFriends(signal) });
  const games = useGames();
  const roles = useQuery({ queryKey: rolesKey, queryFn: ({ signal }) => fetchRoles(signal) });
  const [inviting, setInviting] = useState(false);
  const [created, setCreated] = useState<FriendCreated | null>(null);
  const [editing, setEditing] = useState<Friend | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'revoke' | 'link' | 'delete'; f: Friend } | null>(
    null,
  );

  const list = friends.data ?? [];
  return (
    <>
      <div className="app-toolbar">
        <Link className="hz-btn hz-btn-secondary hz-btn-md" to={ACCOUNTS_HREF}>
          {t('accounts')}
        </Link>
        <Button variant="primary" icon="users" onClick={() => setInviting(true)}>
          {t('invite')}
        </Button>
      </div>
      <div className="hz-grid app-grid">
        <Tile title={t('title')} icon="users" span={4} count={list.length || undefined}>
          {friends.isError && !friends.data ? <FormError title={errorText(friends.error)} /> : null}
          {friends.isPending ? <p className="app-empty">{t('loading')}</p> : null}
          {friends.data && list.length === 0 ? (
            <p className="app-text">
              {t('emptyBefore')} <Link to="/settings#freunde-zugang">{t('accessLink')}</Link>
              {t('emptyAfter')}
            </p>
          ) : null}
          {list.length ? (
            <div className="app-rows">
              {list.map((f) => (
                <FriendRow
                  key={f.id}
                  friend={f}
                  roles={roles.data}
                  onAction={(kind) => (kind === 'edit' ? setEditing(f) : setConfirm({ kind, f }))}
                />
              ))}
            </div>
          ) : null}
        </Tile>
        <CreateRequestsTile />
        <InvitesTile games={games.data ?? []} />
      </div>
      {inviting ? (
        <InviteDialog
          games={games.data ?? []}
          onClose={() => setInviting(false)}
          onCreated={(c) => {
            setInviting(false);
            setCreated(c);
          }}
        />
      ) : null}
      {editing ? (
        <EditDialog friend={editing} games={games.data ?? []} onClose={() => setEditing(null)} />
      ) : null}
      {created ? <CreatedDialog created={created} onClose={() => setCreated(null)} /> : null}
      {confirm ? (
        <FriendConfirm
          kind={confirm.kind}
          friend={confirm.f}
          onClose={() => setConfirm(null)}
          onRenewed={(c) => {
            setConfirm(null);
            setCreated(c);
          }}
        />
      ) : null}
    </>
  );
}

function FriendRow({
  friend: f,
  roles,
  onAction,
}: {
  friend: Friend;
  /** M44: roles for the account line; left out until loaded. */
  roles: readonly Role[] | undefined;
  onAction: (kind: 'edit' | 'revoke' | 'link' | 'delete') => void;
}): ReactElement {
  const st = friendState(f);
  const t = useT(gameFriendsDict);
  const fc = useT(gameFriendCreateDict);
  const ti2 = useT(gameInviteDict);
  return (
    <div className="hz-row" data-testid="friend">
      <div className="hz-row-main">
        <span className="hz-row-name">{f.name}</span>
        <span className="hz-row-sub">
          {st.when} · {friendSub(f)}
        </span>
        {f.grants.map((g) => (
          <span className="hz-row-sub" key={g.key}>
            {g.gameName}: {g.state === 'active' ? permsText(g.perms) : t('takenAway')}
          </span>
        ))}
        {f.create ? <span className="hz-row-sub">{friendQuotaText(f.create)}</span> : null}
        {roles ? <span className="hz-row-sub">{accountLine(f, roles)}</span> : null}
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      <div className="hz-row-actions">
        {f.state === 'active' ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              aria-label={fc('editName', { name: f.name })}
              onClick={() => onAction('edit')}
            >
              {fc('edit')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('newLinkFor', { name: f.name })}
              onClick={() => onAction('link')}
            >
              {t('newLink')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('revokeName', { name: f.name })}
              onClick={() => onAction('revoke')}
            >
              {ti2('revoke')}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('deleteName', { name: f.name })}
            onClick={() => onAction('delete')}
          >
            {t('delete')}
          </Button>
        )}
      </div>
    </div>
  );
}

function FriendConfirm({
  kind,
  friend,
  onClose,
  onRenewed,
}: {
  kind: 'revoke' | 'link' | 'delete';
  friend: Friend;
  onClose: () => void;
  onRenewed: (c: FriendCreated) => void;
}): ReactElement {
  const t = useT(gameFriendsDict);
  const ti2 = useT(gameInviteDict);
  const qc = useQueryClient();
  const done = (): void => void qc.invalidateQueries({ queryKey: friendsKey });
  const m = useMutation({
    mutationFn: async () => {
      if (kind === 'revoke') await revokeFriend(friend.id);
      else if (kind === 'delete') await removeFriend(friend.id);
      else return renewFriendLink(friend.id);
      return null;
    },
    onSuccess: (res) => {
      done();
      if (res) onRenewed(res);
      else onClose();
    },
  });
  const text = {
    revoke: {
      title: t('revokeQ', { name: friend.name }),
      action: ti2('revoke'),
      body: t('revokeBody'),
    },
    link: {
      title: t('linkQ', { name: friend.name }),
      action: t('newLink'),
      body: t('linkBody'),
    },
    delete: {
      title: t('deleteQ', { name: friend.name }),
      action: t('delete'),
      body: t('deleteBody'),
    },
  }[kind];
  return (
    <ConfirmDialog
      title={text.title}
      action={text.action}
      busy={m.isPending}
      error={m.error}
      onConfirm={() => m.mutate()}
      onClose={onClose}
    >
      {text.body}
    </ConfirmDialog>
  );
}

function InviteDialog({
  games,
  onClose,
  onCreated,
}: {
  games: GameSummary[];
  onClose: () => void;
  onCreated: (c: FriendCreated) => void;
}): ReactElement {
  const t = useT(gameFriendsDict);
  const ti2 = useT(gameInviteDict);
  const tc = useT(common);
  const qc = useQueryClient();
  const [draft, setDraft] = useState<FriendDraft>(emptyFriendDraft);
  const [errors, setErrors] = useState<FriendDraftErrors>({});
  const templates = useTemplates();
  const servers = useServers();
  const modules = useModules();
  const ingresses = useQuery({
    queryKey: ingressesKey,
    queryFn: ({ signal }) => fetchIngresses(signal),
    enabled: draft.canCreate,
  });
  const create = useMutation({
    mutationFn: createFriend,
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: friendsKey });
      onCreated(res);
    },
  });
  const set = <K extends keyof FriendDraft>(key: K, value: FriendDraft[K]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };
  const setGrant = (gameId: string, perms: SharePerm[] | null): void => {
    const next = Object.fromEntries(Object.entries(draft.grants).filter(([id]) => id !== gameId));
    if (perms !== null) next[gameId] = perms;
    set('grants', next);
  };
  const setQuota = (q: FriendDraft['quota']): void => {
    setDraft((d) => ({ ...d, quota: q }));
    setErrors((e) => ({
      ...e,
      maxRamGb: undefined,
      templateIds: undefined,
      serverIds: undefined,
      address: undefined,
    }));
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { errors: errs, body } = validateFriend(draft, isModuleOn(modules, 'fritzbox'));
    setErrors(errs);
    if (body && !create.isPending) create.mutate(body);
  }

  return (
    <Dialog open onClose={onClose} title={t('invite')} className="app-dialog-wide">
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">{t('intro')}</p>
        <div className="app-form-row">
          <Field
            label={t('name')}
            value={draft.name}
            onChange={(e) => set('name', e.target.value)}
            placeholder={ti2('forWhomPh')}
            maxLength={40}
            autoComplete="off"
            error={errors.name}
            data-autofocus=""
          />
          <Field
            label={t('discord')}
            mono
            inputMode="numeric"
            autoComplete="off"
            maxLength={20}
            value={draft.discordId}
            onChange={(e) => set('discordId', e.target.value.replace(/\s/g, ''))}
            error={errors.discordId}
          />
        </div>
        <GrantsFieldset
          games={games}
          grants={draft.grants}
          optional={draft.canCreate}
          error={errors.grants}
          onGrant={setGrant}
        />
        <CreateQuotaFields
          canCreate={draft.canCreate}
          quota={draft.quota}
          errors={errors}
          templates={templates.data ?? []}
          servers={servers.data ?? []}
          ingresses={ingresses.data}
          fritzbox={isModuleOn(modules, 'fritzbox')}
          onToggle={(on) => set('canCreate', on)}
          onQuota={setQuota}
        />
        <Toggle
          label={t('autoWl')}
          hint={t('autoWlHint')}
          checked={draft.autoWhitelist}
          onChange={(v) => set('autoWhitelist', v)}
        />
        <div className="app-form-row">
          <SelectField
            label={t('expiresAfter')}
            value={draft.expires}
            onChange={(e) => set('expires', e.target.value as ShareExpiry)}
            options={EXPIRY_OPTIONS}
          />
          <Field
            label={draft.canCreate ? t('pinLabel') : t('pin')}
            mono
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            required={draft.canCreate}
            value={draft.pin}
            onChange={(e) => set('pin', e.target.value.replace(/\s/g, ''))}
            placeholder={t('pinPh')}
            hint={draft.canCreate ? `${pinForCreate()} ${t('pinHint')}` : t('pinHint')}
            error={errors.pin}
          />
        </div>
        {shownError(create.error) ? <FormError title={shownError(create.error) ?? ''} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{tc('cancel')}</Button>
          <Button variant="primary" type="submit" icon="link" disabled={create.isPending}>
            {create.isPending ? t('inviting') : t('inviteBtn')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function GrantsFieldset({
  games,
  grants,
  optional,
  own,
  error,
  onGrant,
}: {
  games: GameSummary[];
  grants: FriendDraft['grants'];
  /** M26b: servers the friend created; the core keeps these grants, so they are locked. */
  own?: ReadonlySet<string> | undefined;
  /** With "Darf Server erstellen" the friend may start without any shared game. */
  optional: boolean;
  error: string | undefined;
  onGrant: (gameId: string, perms: SharePerm[] | null) => void;
}): ReactElement {
  const t = useT(gameFriendsDict);
  const ti2 = useT(gameInviteDict);
  const fc = useT(gameFriendCreateDict);
  return (
    <fieldset className="app-fieldset">
      <legend className="hz-label">{optional ? fc('grantsOptional') : ti2('gameAndRights')}</legend>
      {games.length === 0 ? <p className="app-text">{t('noGames')}</p> : null}
      {games.map((g) => {
        const perms = grants[g.id];
        if (own?.has(g.id)) {
          return (
            <div key={g.id} className="app-stack" data-testid="own-grant">
              <Toggle
                label={g.name}
                hint={fc('ownServerHint', { game: g.game })}
                checked
                disabled
              />
              <span className="hz-field-hint">
                {fc('ownStays', { perms: permsText(perms ?? [...FRIEND_OWN_PERMS]) })}
              </span>
            </div>
          );
        }
        const allowed = permsFor(g.templateId).filter(
          (p) => (p !== 'whitelist_request' || g.rcon) && p !== 'console_write',
        );
        return (
          <div key={g.id} className="app-stack">
            <Toggle
              label={g.name}
              hint={g.game}
              checked={perms !== undefined}
              onChange={(on) => onGrant(g.id, on ? defaultGrantPerms(g.templateId, g.rcon) : null)}
            />
            {perms !== undefined ? (
              <div className="app-stack">
                {allowed.map((p) => (
                  <Toggle
                    key={p}
                    label={PERM_TEXT[p]}
                    checked={perms.includes(p)}
                    onChange={(on) =>
                      onGrant(g.id, on ? [...perms, p] : perms.filter((x) => x !== p))
                    }
                  />
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
      {error ? (
        <span className="hz-field-error" role="alert">
          {error}
        </span>
      ) : null}
    </fieldset>
  );
}

/**
 * Edit a friend: games and rights, auto whitelist and (M26b) the right to create own game
 * servers. Name, PIN and expiry stay; for those the admin makes a new link or invitation.
 */
function EditDialog({
  friend,
  games,
  onClose,
}: {
  friend: Friend;
  games: GameSummary[];
  onClose: () => void;
}): ReactElement {
  const t = useT(gameFriendsDict);
  const fc = useT(gameFriendCreateDict);
  const tc = useT(common);
  const qc = useQueryClient();
  const [draft, setDraft] = useState<FriendDraft>(() => draftOfFriend(friend));
  const [errors, setErrors] = useState<FriendDraftErrors>({});
  const templates = useTemplates();
  const servers = useServers();
  const modules = useModules();
  const ingresses = useQuery({
    queryKey: ingressesKey,
    queryFn: ({ signal }) => fetchIngresses(signal),
    enabled: draft.canCreate,
  });
  const requests = useQuery({
    queryKey: friendCreateRequestsKey,
    queryFn: ({ signal }) => fetchCreateRequests(signal),
  });
  const own = ownGameIds(requests.data ?? [], friend.id);
  const save = useMutation({
    mutationFn: (body: Parameters<typeof updateFriend>[1]) => updateFriend(friend.id, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: friendsKey });
      onClose();
    },
  });
  const set = <K extends keyof FriendDraft>(key: K, value: FriendDraft[K]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined, pin: undefined }));
  };
  const setGrant = (gameId: string, perms: SharePerm[] | null): void => {
    const next = Object.fromEntries(Object.entries(draft.grants).filter(([id]) => id !== gameId));
    if (perms !== null) next[gameId] = perms;
    set('grants', next);
  };
  const setQuota = (q: FriendDraft['quota']): void => {
    setDraft((d) => ({ ...d, quota: q }));
    setErrors((e) => ({
      ...e,
      maxRamGb: undefined,
      templateIds: undefined,
      serverIds: undefined,
      address: undefined,
    }));
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { errors: errs, body } = validateFriendUpdate(
      draft,
      friend.hasPin,
      isModuleOn(modules, 'fritzbox'),
    );
    setErrors(errs);
    if (body && !save.isPending) save.mutate(body);
  }

  const noPin = friend.hasPin
    ? undefined
    : fc('noPinHint', { rule: pinForCreate(), name: friend.name });
  return (
    <Dialog
      open
      onClose={onClose}
      title={fc('editName', { name: friend.name })}
      className="app-dialog-wide"
    >
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">{fc('editIntro')}</p>
        <GrantsFieldset
          games={games}
          grants={draft.grants}
          optional={draft.canCreate}
          own={own}
          error={errors.grants}
          onGrant={setGrant}
        />
        <CreateQuotaFields
          canCreate={draft.canCreate}
          quota={draft.quota}
          errors={errors}
          templates={templates.data ?? []}
          servers={servers.data ?? []}
          ingresses={ingresses.data}
          fritzbox={isModuleOn(modules, 'fritzbox')}
          disabledHint={noPin}
          onToggle={(on) => set('canCreate', on)}
          onQuota={setQuota}
        />
        {errors.pin ? <FormError title={errors.pin} /> : null}
        <Toggle
          label={t('autoWl')}
          hint={t('autoWlHint')}
          checked={draft.autoWhitelist}
          onChange={(v) => set('autoWhitelist', v)}
        />
        {shownError(save.error) ? <FormError title={shownError(save.error) ?? ''} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{tc('cancel')}</Button>
          <Button variant="primary" type="submit" icon="check" disabled={save.isPending}>
            {save.isPending ? fc('saving') : tc('save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function CreatedDialog({
  created,
  onClose,
}: {
  created: FriendCreated;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameFriendsDict);
  const ti2 = useT(gameInviteDict);
  const fc = useT(gameFriendCreateDict);
  const url = inviteUrl(created);
  const name = created.friend.name;
  const qr = useMemo(() => {
    try {
      return encodeQr(url);
    } catch {
      return null;
    }
  }, [url]);
  const box = qr ? qr.size + 8 : 0;
  const [shareError, setShareError] = useState<string | null>(null);
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
  async function share(): Promise<void> {
    setShareError(null);
    try {
      await navigator.share({ title: tx('shareTitle'), text: inviteText(name), url });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setShareError(ti('shareFailed'));
      }
    }
  }
  return (
    <Dialog open onClose={onClose} title={t('linkFor', { name })} dismissable={false}>
      <div className="hz-dialog-body">
        <Alert tone="warn" title={ti2('onlyNow')}>
          {t('onlyNowText', { name })}
        </Alert>
        {created.urls.public ? null : (
          <Alert tone="info" title={ti2('tailnetOnly')}>
            {t('tailnetText')}
          </Alert>
        )}
        {qr ? (
          <div className="app-qr" data-theme="light">
            <svg
              className="app-qr-svg"
              viewBox={`0 0 ${box} ${box}`}
              role="img"
              aria-label={t('qrLabel', { name })}
              shapeRendering="crispEdges"
            >
              <rect className="app-qr-light" width={box} height={box} />
              <path className="app-qr-dark" d={qrPath(qr)} />
            </svg>
          </div>
        ) : null}
        <CopyBlock label={t('linkFor', { name })} text={url} inline className="app-wall-url" />
        {shareError ? <FormError title={shareError} /> : null}
        <dl className="app-kv">
          <dt>{t('pinLabel')}</dt>
          <dd>{created.friend.hasPin ? t('pinYes') : t('pinNo')}</dd>
          <dt>{t('gameservers')}</dt>
          <dd>{created.friend.grants.map((g) => g.gameName).join(', ') || fc('none')}</dd>
          {created.friend.create ? (
            <>
              <dt>{fc('ownServers')}</dt>
              <dd>{friendQuotaText(created.friend.create)}</dd>
            </>
          ) : null}
        </dl>
        <div className="hz-dialog-foot">
          {canShare ? (
            <Button icon="link" onClick={() => void share()}>
              {ti2('share')}
            </Button>
          ) : null}
          <Button variant="primary" onClick={onClose} data-autofocus="">
            {ti2('done')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

import { FRIEND_SERVER_TAG, FRIEND_SERVERS_MAX, PRODUCT_NAME, type SharePerm } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Badge, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { ConfirmDialog, shownError } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import {
  ACCOUNT_LOGIN_PATH,
  accountState,
  accountSub,
  createRole,
  deleteAccount,
  deleteRole,
  disableFriend,
  draftOfRole,
  emptyRoleDraft,
  enableFriend,
  fetchRoles,
  friendServerState,
  loginLocked,
  logoutFriend,
  membersText,
  printChoiceOf,
  printOf,
  printOptions,
  resetFriendLogin,
  roleMustConfirm,
  roleName,
  roleOptions,
  rolesKey,
  roleExtrasLine,
  roleOwnServersLine,
  rolePermsLine,
  setFriendAccess,
  TAILSCALE_SETTINGS_HREF,
  updateRole,
  useFriendServerAcl,
  useFriendServers,
  useRemoveFriendServer,
  validateRole,
  type FriendServerAdmin,
  type PrintChoice,
  type Role,
  type RoleDraft,
  type RoleDraftErrors,
} from '../../lib/accounts.js';
import { useServers, useTemplates } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import {
  APPROVAL_OPTIONS,
  fetchFriends,
  FRIENDS_HREF,
  friendsKey,
  inviteUrl,
  SERVER_COUNT_OPTIONS,
  type Friend,
  type FriendCreated,
} from '../../lib/friends.js';
import { PERM_ORDER, PERM_TEXT, permsText } from '../../lib/shares.js';
import { useT } from '../../i18n/dict.js';
import { toggleId } from './FriendCreateParts.js';
import { gameAccountsDict, gameInviteDict } from './i18n.js';

export type RowAction = 'disable' | 'enable' | 'logout' | 'reset' | 'delete';
type ConfirmAction = 'reset' | 'delete';

/**
 * Deleting is irreversible and the password link ends every session: both ask first.
 * Locking, unlocking and signing out run at once (locking must be quick).
 */
export function needsConfirm(kind: RowAction): kind is ConfirmAction {
  return kind === 'reset' || kind === 'delete';
}
type Confirm =
  | { kind: ConfirmAction; friend: Friend }
  | { kind: 'roleDelete'; role: Role }
  | { kind: 'serverRemove'; server: FriendServerAdmin };

/** Where accounts sign in, with the origin of this hub (empty while rendering on the server). */
export function loginUrl(): string {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return `${origin}${ACCOUNT_LOGIN_PATH}`;
}

/**
 * /games/accounts (M44): the friends as lasting accounts. Per user: role, own print
 * access, lock, sign out everywhere, password link and delete. Per role: rights on game
 * servers, own print access and the right to create game servers within a quota.
 */
export function AccountsPage(): ReactElement {
  const t = useT(gameAccountsDict);
  const friends = useQuery({ queryKey: friendsKey, queryFn: ({ signal }) => fetchFriends(signal) });
  const roles = useQuery({ queryKey: rolesKey, queryFn: ({ signal }) => fetchRoles(signal) });
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [created, setCreated] = useState<FriendCreated | null>(null);

  const users = friends.data ?? [];
  const roleList = roles.data ?? [];
  return (
    <>
      <div className="app-toolbar">
        <Link className="hz-btn hz-btn-secondary hz-btn-md" to={FRIENDS_HREF}>
          {t('toFriends')}
        </Link>
        <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
          {t('newRole')}
        </Button>
      </div>
      <div className="hz-grid app-grid">
        <Tile title={t('users')} icon="users" span={4} count={users.length || undefined}>
          <Alert tone="info" title={t('loginAt', { url: loginUrl() })}>
            {t('loginAtText')}
          </Alert>
          {friends.isError && !friends.data ? <FormError title={errorText(friends.error)} /> : null}
          {friends.isPending ? <p className="app-empty">{t('loadingUsers')}</p> : null}
          {friends.data && users.length === 0 ? (
            <p className="app-text">
              {t('emptyBefore')} <Link to={FRIENDS_HREF}>{t('toFriends')}</Link>
              {t('emptyAfter')}
            </p>
          ) : null}
          {users.length ? (
            <div className="app-rows">
              {users.map((f) => (
                <AccountRow
                  key={`${f.id}:${f.account.roleId ?? ''}:${String(f.account.print)}`}
                  friend={f}
                  roles={roleList}
                  onConfirm={(kind) => setConfirm({ kind, friend: f })}
                />
              ))}
            </div>
          ) : null}
        </Tile>
        <Tile title={t('roles')} icon="lock" span={4} count={roleList.length || undefined}>
          {roles.isError && !roles.data ? <FormError title={errorText(roles.error)} /> : null}
          {roles.isPending ? <p className="app-empty">{t('loadingRoles')}</p> : null}
          {roleList.length ? (
            <div className="app-rows">
              {roleList.map((r) => (
                <RoleRow
                  key={r.id}
                  role={r}
                  onEdit={() => setEditing(r)}
                  onDelete={() => setConfirm({ kind: 'roleDelete', role: r })}
                />
              ))}
            </div>
          ) : null}
        </Tile>
        <FriendServersTile onRemove={(server) => setConfirm({ kind: 'serverRemove', server })} />
      </div>
      {editing ? (
        <RoleDialog role={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />
      ) : null}
      {confirm ? (
        <AccountConfirm
          confirm={confirm}
          onClose={() => setConfirm(null)}
          onLink={(c) => {
            setConfirm(null);
            setCreated(c);
          }}
        />
      ) : null}
      {created ? <ResetLinkDialog created={created} onClose={() => setCreated(null)} /> : null}
    </>
  );
}

export function AccountRow({
  friend: f,
  roles,
  onConfirm,
}: {
  friend: Friend;
  roles: readonly Role[];
  onConfirm: (kind: ConfirmAction) => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const qc = useQueryClient();
  const [roleId, setRoleId] = useState(f.account.roleId ?? '');
  const [print, setPrint] = useState<PrintChoice>(printChoiceOf(f.account.print));
  const [error, setError] = useState<unknown>(null);
  const refresh = (): void => {
    void qc.invalidateQueries({ queryKey: friendsKey });
    void qc.invalidateQueries({ queryKey: rolesKey });
  };
  const save = useMutation({
    mutationFn: () => setFriendAccess(f.id, { roleId: roleId || null, print: printOf(print) }),
    onMutate: () => setError(null),
    onError: setError,
    onSuccess: refresh,
  });
  const act = useMutation({
    mutationFn: (kind: 'disable' | 'enable' | 'logout') =>
      kind === 'disable'
        ? disableFriend(f.id)
        : kind === 'enable'
          ? enableFriend(f.id)
          : logoutFriend(f.id),
    onMutate: () => setError(null),
    onError: setError,
    onSuccess: refresh,
  });
  const st = accountState(f);
  const active = f.state === 'active';
  const locked = f.account.disabled || loginLocked(f);
  const dirty = (roleId || null) !== f.account.roleId || printOf(print) !== f.account.print;
  const busy = save.isPending || act.isPending;
  const err = shownError(error);
  const name = f.name;
  const hasLogin = f.account.username !== null;

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (dirty && !busy) save.mutate();
  }
  function run(kind: RowAction): void {
    if (needsConfirm(kind)) onConfirm(kind);
    else if (!busy) act.mutate(kind);
  }

  return (
    <div className="hz-row app-wrap-row" data-testid="account">
      <div className="hz-row-main">
        <span className="hz-row-name">{name}</span>
        <span className="hz-row-sub">{accountSub(f)}</span>
        {st.note ? <span className="hz-row-sub">{st.note}</span> : null}
        {active && loginLocked(f) && !f.account.disabled ? (
          <span className="hz-row-sub">{t('unlockClears')}</span>
        ) : null}
        {active ? (
          <form className="app-inline-field" onSubmit={submit} noValidate>
            <select
              className="hz-input hz-select"
              aria-label={t('roleOf', { name })}
              value={roleId}
              onChange={(e) => setRoleId(e.target.value)}
            >
              {roleOptions(roles, f.account.roleId === null).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <select
              className="hz-input hz-select"
              aria-label={t('printOf', { name })}
              value={print}
              onChange={(e) => setPrint(e.target.value as PrintChoice)}
            >
              {printOptions().map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <Button
              size="sm"
              type="submit"
              disabled={!dirty || busy}
              aria-label={t('saveAccessOf', { name })}
            >
              {save.isPending ? t('saving') : t('save')}
            </Button>
          </form>
        ) : null}
        {err ? (
          <span className="hz-field-error" role="alert">
            {err}
          </span>
        ) : null}
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      <div className="hz-row-actions">
        {active ? (
          <>
            {locked ? (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('enableOf', { name })}
                disabled={busy}
                onClick={() => run('enable')}
              >
                {t('enable')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('disableOf', { name })}
                disabled={busy}
                onClick={() => run('disable')}
              >
                {t('disable')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('logoutOf', { name })}
              disabled={busy || f.account.sessions === 0}
              onClick={() => run('logout')}
            >
              {t('logout')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              aria-label={hasLogin ? t('resetOf', { name }) : t('setupOf', { name })}
              disabled={busy || f.account.disabled}
              onClick={() => run('reset')}
            >
              {hasLogin ? t('resetLink') : t('setupLink')}
            </Button>
          </>
        ) : null}
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('deleteOf', { name })}
          disabled={busy}
          onClick={() => run('delete')}
        >
          {t('delete')}
        </Button>
      </div>
    </div>
  );
}

function RoleRow({
  role: r,
  onEdit,
  onDelete,
}: {
  role: Role;
  onEdit: () => void;
  onDelete: () => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  return (
    <div className="hz-row app-wrap-row" data-testid="role">
      <div className="hz-row-main">
        <span className="hz-row-name">
          {roleName(r)}
          {r.builtin ? <Badge>{t('builtin')}</Badge> : null}
        </span>
        <span className="hz-row-sub">{rolePermsLine(r, permsText)}</span>
        {roleExtrasLine(r) ? <span className="hz-row-sub">{roleExtrasLine(r)}</span> : null}
        <span className="hz-row-sub">{roleOwnServersLine(r)}</span>
      </div>
      <span className="hz-row-meta">{membersText(r.members)}</span>
      <div className="hz-row-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('editOf', { name: roleName(r) })}
          onClick={onEdit}
        >
          {t('edit')}
        </Button>
        {!r.builtin && r.members === 0 ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('deleteRoleOf', { name: roleName(r) })}
            onClick={onDelete}
          >
            {t('delete')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function AccountConfirm({
  confirm: c,
  onClose,
  onLink,
}: {
  confirm: Confirm;
  onClose: () => void;
  onLink: (created: FriendCreated) => void;
}): ReactElement {
  if (c.kind === 'serverRemove') return <FriendServerConfirm server={c.server} onClose={onClose} />;
  return <AccountConfirmFor confirm={c} onClose={onClose} onLink={onLink} />;
}

function AccountConfirmFor({
  confirm: c,
  onClose,
  onLink,
}: {
  confirm: Exclude<Confirm, { kind: 'serverRemove' }>;
  onClose: () => void;
  onLink: (created: FriendCreated) => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: async (): Promise<FriendCreated | null> => {
      if (c.kind === 'roleDelete') await deleteRole(c.role.id);
      else if (c.kind === 'delete') await deleteAccount(c.friend);
      else return resetFriendLogin(c.friend.id);
      return null;
    },
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: friendsKey });
      void qc.invalidateQueries({ queryKey: rolesKey });
      if (res) onLink(res);
      else onClose();
    },
  });
  let text: { title: string; action: string; body: string };
  if (c.kind === 'roleDelete') {
    text = {
      title: t('deleteRoleQ', { name: roleName(c.role) }),
      action: t('delete'),
      body: t('deleteRoleBody'),
    };
  } else if (c.kind === 'delete') {
    const name = c.friend.name;
    text = { title: t('deleteQ', { name }), action: t('delete'), body: t('deleteBody', { name }) };
  } else {
    const name = c.friend.name;
    const login = c.friend.account.username !== null;
    text = {
      title: login ? t('resetQ', { name }) : t('setupQ', { name }),
      action: t('linkCreate'),
      body: login ? t('resetBody', { name }) : t('setupBody', { name }),
    };
  }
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

/** The password (or login) link, shown once with a copy button. */
function ResetLinkDialog({
  created,
  onClose,
}: {
  created: FriendCreated;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const ti = useT(gameInviteDict);
  const name = created.friend.name;
  return (
    <Dialog open onClose={onClose} title={t('linkFor', { name })} dismissable={false}>
      <div className="hz-dialog-body">
        <Alert tone="warn" title={ti('onlyNow')}>
          {t('linkOnlyNow', { name })}
        </Alert>
        <CopyBlock label={t('linkFor', { name })} text={inviteUrl(created)} inline />
        <div className="hz-dialog-foot">
          <Button variant="primary" onClick={onClose} data-autofocus="">
            {ti('done')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

export function RoleDialog({
  role,
  onClose,
}: {
  /** null: new role. */
  role: Role | null;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const qc = useQueryClient();
  const [draft, setDraft] = useState<RoleDraft>(() =>
    role ? draftOfRole(role) : emptyRoleDraft(),
  );
  const [errors, setErrors] = useState<RoleDraftErrors>({});
  const templates = useTemplates(draft.canCreate);
  const servers = useServers();
  const save = useMutation({
    mutationFn: (body: Parameters<typeof createRole>[0]) =>
      role ? updateRole(role.id, body) : createRole(body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: rolesKey });
      void qc.invalidateQueries({ queryKey: friendsKey });
      onClose();
    },
  });
  const set = <K extends keyof RoleDraft>(key: K, value: RoleDraft[K]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };
  const togglePerm = (p: SharePerm, on: boolean): void =>
    set('gamePerms', on ? [...draft.gamePerms, p] : draft.gamePerms.filter((x) => x !== p));

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { errors: errs, body } = validateRole(draft);
    setErrors(errs);
    if (body && !save.isPending) save.mutate(body);
  }

  const confirmOnly = roleMustConfirm(draft);
  const connect = draft.connect.ingressServerId
    ? t('connectIngress')
    : draft.connect.address
      ? t('connectAddress', { address: draft.connect.address })
      : null;
  const err = shownError(save.error);
  return (
    <Dialog
      open
      onClose={onClose}
      title={role ? t('editTitle', { name: roleName(role) }) : t('newTitle')}
      className="app-dialog-wide"
    >
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">{t('roleIntro')}</p>
        <Field
          label={t('name')}
          value={draft.name}
          onChange={(e) => set('name', e.target.value)}
          maxLength={40}
          autoComplete="off"
          disabled={role?.builtin === true}
          hint={role?.builtin ? t('builtinName') : undefined}
          error={errors.name}
          data-autofocus=""
        />
        <fieldset className="app-fieldset" data-testid="role-perms">
          <legend className="hz-label">{t('gameRights')}</legend>
          {PERM_ORDER.map((p) => (
            <label key={p} className="app-check app-check-line">
              <input
                type="checkbox"
                checked={draft.gamePerms.includes(p)}
                onChange={(e) => togglePerm(p, e.target.checked)}
              />
              <span>{PERM_TEXT[p]}</span>
            </label>
          ))}
        </fieldset>
        <Toggle
          label={t('printToggle')}
          hint={t('printHint')}
          checked={draft.print}
          onChange={(v) => set('print', v)}
        />
        <Field
          label={t('ownServers')}
          type="number"
          mono
          min={0}
          max={FRIEND_SERVERS_MAX}
          step={1}
          inputMode="numeric"
          autoComplete="off"
          value={draft.ownServers}
          onChange={(e) => set('ownServers', e.target.value.replace(/\s/g, ''))}
          hint={t('ownServersHint', { max: FRIEND_SERVERS_MAX })}
          error={errors.ownServers}
        />
        <Toggle
          label={t('createToggle')}
          hint={t('createHint')}
          checked={draft.canCreate}
          onChange={(v) => set('canCreate', v)}
        />
        {draft.canCreate ? (
          <fieldset className="app-fieldset" data-testid="role-quota">
            <legend className="hz-label">{t('quota')}</legend>
            <div className="app-form-row">
              <SelectField
                label={t('maxServers')}
                value={draft.maxServers}
                onChange={(e) => set('maxServers', e.target.value)}
                options={SERVER_COUNT_OPTIONS}
              />
              <Field
                label={t('ramTotal')}
                mono
                inputMode="numeric"
                autoComplete="off"
                maxLength={2}
                value={draft.maxRamGb}
                onChange={(e) => set('maxRamGb', e.target.value.replace(/\s/g, ''))}
                error={errors.maxRamGb}
              />
            </div>
            <div className="app-stack" role="group" aria-labelledby="role-quota-games">
              <span className="hz-label" id="role-quota-games">
                {t('games')}
              </span>
              <span className="hz-field-hint">{t('allGames')}</span>
              {(templates.data ?? []).map((tpl) => (
                <label key={tpl.id} className="app-check app-check-line">
                  <input
                    type="checkbox"
                    checked={draft.templateIds.includes(tpl.id)}
                    onChange={(e) =>
                      set('templateIds', toggleId(draft.templateIds, tpl.id, e.target.checked))
                    }
                  />
                  <span>{tpl.name}</span>
                </label>
              ))}
            </div>
            <div className="app-stack" role="group" aria-labelledby="role-quota-servers">
              <span className="hz-label" id="role-quota-servers">
                {t('servers')}
              </span>
              <span className="hz-field-hint">{t('allServers')}</span>
              {(servers.data ?? []).map((s) => {
                const pos = draft.serverIds.indexOf(s.id);
                return (
                  <label key={s.id} className="app-check app-check-line">
                    <input
                      type="checkbox"
                      checked={pos >= 0}
                      onChange={(e) =>
                        set('serverIds', toggleId(draft.serverIds, s.id, e.target.checked))
                      }
                    />
                    <span>
                      {s.name}
                      {pos >= 0 ? t('choice', { n: pos + 1 }) : ''}
                    </span>
                  </label>
                );
              })}
            </div>
            <SelectField
              label={t('approval')}
              value={confirmOnly ? 'confirm' : draft.approval}
              onChange={(e) => set('approval', e.target.value as RoleDraft['approval'])}
              options={APPROVAL_OPTIONS.map((o) => ({
                value: o.value,
                label: o.label,
                disabled: confirmOnly && o.value === 'auto',
              }))}
              hint={confirmOnly ? t('confirmOnly') : t('approvalHint')}
            />
            {connect ? (
              <span className="hz-field-hint">{t('connectKept', { text: connect })}</span>
            ) : null}
          </fieldset>
        ) : null}
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" icon="check" disabled={save.isPending}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * M45 "Server von Freunden": the tailnet rule friends' servers need first, then every
 * server a friend connected, with its state and a remove button (asks first).
 */
export function FriendServersTile({
  onRemove,
}: {
  onRemove: (server: FriendServerAdmin) => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const overview = useFriendServers();
  const acl = useFriendServerAcl();
  const data = overview.data;
  const list = data?.servers ?? [];
  const aclErr = shownError(acl.error);
  return (
    <Tile title={t('fsTitle')} icon="server" span={4} count={list.length || undefined}>
      <p className="app-text">{t('fsIntro', { tag: FRIEND_SERVER_TAG, product: PRODUCT_NAME })}</p>
      {overview.isError && !data ? <FormError title={errorText(overview.error)} /> : null}
      {overview.isPending ? <p className="app-empty">{t('fsLoading')}</p> : null}
      {data?.acl === 'no_tailscale' ? (
        <Alert tone="warn" title={t('fsNoTailscale')}>
          {t('fsNoTailscaleText')} <Link to={TAILSCALE_SETTINGS_HREF}>{t('fsSettings')}</Link>.
        </Alert>
      ) : null}
      {data?.acl === 'missing' ? (
        <div className="app-stack" data-testid="friend-servers-acl">
          <Alert tone="warn" title={t('fsMissing')}>
            {t('fsMissingText')}
          </Alert>
          <div className="app-toolbar">
            <Button
              variant="secondary"
              icon="check"
              disabled={acl.isPending}
              onClick={() => acl.mutate('auto')}
            >
              {acl.isPending && acl.variables === 'auto' ? t('fsSetting') : t('fsAuto')}
            </Button>
          </div>
          <details className="app-wizard-more">
            <summary>{t('fsSnippet')}</summary>
            <div className="app-stack">
              {data.snippet !== null ? (
                <CopyBlock label={t('fsSnippetLabel')} text={data.snippet} />
              ) : (
                <p className="app-text">{t('fsNoSnippet')}</p>
              )}
              <div className="app-toolbar">
                <Button disabled={acl.isPending} onClick={() => acl.mutate('manual')}>
                  {acl.isPending && acl.variables === 'manual' ? t('fsSetting') : t('fsManual')}
                </Button>
              </div>
            </div>
          </details>
          {aclErr ? <FormError title={aclErr} /> : null}
        </div>
      ) : null}
      {data?.acl === 'ready' ? (
        <p className="app-text" data-testid="friend-servers-ready">
          <StatusDot status="ok" label={t('fsReady')} />
        </p>
      ) : null}
      {data && list.length === 0 ? <p className="app-empty">{t('fsEmpty')}</p> : null}
      {list.length ? (
        <div className="app-rows">
          {list.map((s) => (
            <FriendServerRow key={s.id} server={s} onRemove={() => onRemove(s)} />
          ))}
        </div>
      ) : null}
    </Tile>
  );
}

function FriendServerRow({
  server: s,
  onRemove,
}: {
  server: FriendServerAdmin;
  onRemove: () => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const st = friendServerState(s);
  return (
    <div className="hz-row app-wrap-row" data-testid="friend-server">
      <div className="hz-row-main">
        <span className="hz-row-name">{s.name}</span>
        <span className="hz-row-sub">
          {[t('fsOf', { friend: s.friendName }), st.note].filter(Boolean).join(' · ')}
        </span>
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      <div className="hz-row-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('fsRemoveOf', { name: s.name, friend: s.friendName })}
          onClick={onRemove}
        >
          {t('fsRemove')}
        </Button>
      </div>
    </div>
  );
}

function FriendServerConfirm({
  server: s,
  onClose,
}: {
  server: FriendServerAdmin;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameAccountsDict);
  const m = useRemoveFriendServer();
  return (
    <ConfirmDialog
      title={t('fsRemoveQ', { name: s.name })}
      action={t('fsRemove')}
      busy={m.isPending}
      error={m.error}
      onConfirm={() => m.mutate(s, { onSuccess: onClose })}
      onClose={onClose}
    >
      {t('fsRemoveBody', { product: PRODUCT_NAME, friend: s.friendName })}
    </ConfirmDialog>
  );
}

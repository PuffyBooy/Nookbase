import type { GameSummary, SharePerm } from '@hz/shared';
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
import { isApiError } from '../../lib/api.js';
import { useGames } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import {
  createFriend,
  defaultGrantPerms,
  emptyFriendDraft,
  fetchFriends,
  friendState,
  friendsKey,
  friendSub,
  inviteText,
  inviteUrl,
  removeFriend,
  renewFriendLink,
  revokeFriend,
  validateFriend,
  type Friend,
  type FriendCreated,
  type FriendDraft,
  type FriendDraftErrors,
} from '../../lib/friends.js';
import { encodeQr, qrPath } from '../../lib/qr.js';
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
import { gameFriendsDict, gameInviteDict } from './i18n.js';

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
  const [inviting, setInviting] = useState(false);
  const [created, setCreated] = useState<FriendCreated | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'revoke' | 'link' | 'delete'; f: Friend } | null>(
    null,
  );

  const list = friends.data ?? [];
  return (
    <>
      <div className="app-toolbar">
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
                <FriendRow key={f.id} friend={f} onAction={(kind) => setConfirm({ kind, f })} />
              ))}
            </div>
          ) : null}
        </Tile>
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
  onAction,
}: {
  friend: Friend;
  onAction: (kind: 'revoke' | 'link' | 'delete') => void;
}): ReactElement {
  const st = friendState(f);
  const t = useT(gameFriendsDict);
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

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { errors: errs, body } = validateFriend(draft);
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
        <fieldset className="app-fieldset">
          <legend className="hz-label">{ti2('gameAndRights')}</legend>
          {games.length === 0 ? <p className="app-text">{t('noGames')}</p> : null}
          {games.map((g) => {
            const perms = draft.grants[g.id];
            const allowed = permsFor(g.templateId).filter(
              (p) => (p !== 'whitelist_request' || g.rcon) && p !== 'console_write',
            );
            return (
              <div key={g.id} className="app-stack">
                <Toggle
                  label={g.name}
                  hint={g.game}
                  checked={perms !== undefined}
                  onChange={(on) =>
                    setGrant(g.id, on ? defaultGrantPerms(g.templateId, g.rcon) : null)
                  }
                />
                {perms !== undefined ? (
                  <div className="app-stack">
                    {allowed.map((p) => (
                      <Toggle
                        key={p}
                        label={PERM_TEXT[p]}
                        checked={perms.includes(p)}
                        onChange={(on) =>
                          setGrant(g.id, on ? [...perms, p] : perms.filter((x) => x !== p))
                        }
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
          {errors.grants ? (
            <span className="hz-field-error" role="alert">
              {errors.grants}
            </span>
          ) : null}
        </fieldset>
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
            label={t('pin')}
            mono
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            value={draft.pin}
            onChange={(e) => set('pin', e.target.value.replace(/\s/g, ''))}
            placeholder={t('pinPh')}
            hint={t('pinHint')}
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

function CreatedDialog({
  created,
  onClose,
}: {
  created: FriendCreated;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameFriendsDict);
  const ti2 = useT(gameInviteDict);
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
          <dd>{created.friend.grants.map((g) => g.gameName).join(', ')}</dd>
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

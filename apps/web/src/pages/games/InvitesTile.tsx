import type { GameSummary, SharePerm } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  createInvite,
  DOOR_HOUR_OPTIONS,
  emptyInviteDraft,
  fetchInvites,
  doorHint,
  inviteActive,
  invitesKey,
  inviteShareText,
  inviteState,
  inviteSub,
  KIND_TEXT,
  LINK_EXPIRY_OPTIONS,
  revokeInvite,
  validateInvite,
  type Invite,
  type InviteCreated,
  type InviteDraft,
  type InviteDraftErrors,
  type InviteKind,
} from '../../lib/invites.js';
import { fetchRoles, roleName, rolesKey } from '../../lib/accounts.js';
import { fetchProjects, projectsKey } from '../../lib/projects.js';
import { encodeQr, qrPath } from '../../lib/qr.js';
import { EXPIRY_OPTIONS, PERM_TEXT, permsFor, type ShareExpiry } from '../../lib/shares.js';
import { useModules } from '../../lib/useModules.js';
import { common } from '../../i18n/common.js';
import { tr, useT } from '../../i18n/dict.js';
import { gameInviteDict } from './i18n.js';

const tx = tr(gameInviteDict);

const shownError = (err: unknown): string | null =>
  !err || isApiError(err, 'step_up_required') ? null : errorText(err);

/**
 * M39 Teil 2 "Einladungslink für alles" on the page Freunde: one link for a game server,
 * 3D printing, a project (read only) or, as the owner's explicit exception, the front
 * door (guest link, at most 24 h, usable once plus 5 minutes). Creating needs step-up,
 * revoking works at once.
 */
export function InvitesTile({ games }: { games: GameSummary[] }): ReactElement {
  const t = useT(gameInviteDict);
  const invites = useQuery({ queryKey: invitesKey, queryFn: ({ signal }) => fetchInvites(signal) });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<InviteCreated | null>(null);
  const [revoking, setRevoking] = useState<Invite | null>(null);
  const list = invites.data ?? [];
  return (
    <>
      <Tile
        title={t('title')}
        icon="link"
        span={4}
        count={list.filter(inviteActive).length || undefined}
        actions={
          <Button size="sm" icon="plus" onClick={() => setCreating(true)}>
            {t('inviteLink')}
          </Button>
        }
      >
        {invites.isError && !invites.data ? <FormError title={errorText(invites.error)} /> : null}
        {invites.data && list.length === 0 ? <p className="app-text">{t('empty')}</p> : null}
        {list.length ? (
          <div className="app-rows">
            {list.map((i) => (
              <InviteRow key={i.id} invite={i} onRevoke={() => setRevoking(i)} />
            ))}
          </div>
        ) : null}
      </Tile>
      {creating ? (
        <InviteCreateDialog
          games={games}
          onClose={() => setCreating(false)}
          onCreated={(c) => {
            setCreating(false);
            setCreated(c);
          }}
        />
      ) : null}
      {created ? <InviteCreatedDialog created={created} onClose={() => setCreated(null)} /> : null}
      {revoking ? <RevokeDialog invite={revoking} onClose={() => setRevoking(null)} /> : null}
    </>
  );
}

function InviteRow({ invite: i, onRevoke }: { invite: Invite; onRevoke: () => void }) {
  const st = inviteState(i);
  const t = useT(gameInviteDict);
  return (
    <div className="hz-row" data-testid="invite">
      <div className="hz-row-main">
        <span className="hz-row-name">{i.label}</span>
        <span className="hz-row-sub">
          {inviteSub(i)} · {st.when}
        </span>
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      <div className="hz-row-actions">
        {inviteActive(i) ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('revokeFor', { name: i.label })}
            onClick={onRevoke}
          >
            {t('revoke')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function RevokeDialog({ invite, onClose }: { invite: Invite; onClose: () => void }) {
  const t = useT(gameInviteDict);
  const qc = useQueryClient();
  const m = useMutation({
    mutationFn: () => revokeInvite(invite.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: invitesKey });
      void qc.invalidateQueries({ queryKey: ['friends'] });
      onClose();
    },
  });
  return (
    <ConfirmDialog
      title={t('revokeQ', { name: invite.label })}
      action={t('revoke')}
      busy={m.isPending}
      error={m.error}
      onConfirm={() => m.mutate()}
      onClose={onClose}
    >
      {invite.kind === 'door' ? t('revokeDoor') : t('revokeOther')}
    </ConfirmDialog>
  );
}

export function InviteCreateDialog({
  games,
  onClose,
  onCreated,
}: {
  games: GameSummary[];
  onClose: () => void;
  onCreated: (c: InviteCreated) => void;
}): ReactElement {
  const t = useT(gameInviteDict);
  const tc = useT(common);
  const qc = useQueryClient();
  const modules = useModules();
  const projects = useQuery({
    queryKey: projectsKey,
    queryFn: ({ signal }) => fetchProjects(signal),
    enabled: modules.projects,
  });
  const [draft, setDraft] = useState<InviteDraft>(emptyInviteDraft);
  const roles = useQuery({ queryKey: rolesKey, queryFn: ({ signal }) => fetchRoles(signal) });
  const [errors, setErrors] = useState<InviteDraftErrors>({});
  const create = useMutation({
    mutationFn: createInvite,
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: invitesKey });
      onCreated(res);
    },
  });
  const set = <K extends keyof InviteDraft>(key: K, value: InviteDraft[K]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors({});
  };
  const kinds: { value: InviteKind; label: string }[] = [
    { value: 'account', label: KIND_TEXT.account },
    { value: 'game', label: KIND_TEXT.game },
    ...(modules.printer ? [{ value: 'print' as const, label: KIND_TEXT.print }] : []),
    ...(modules.projects ? [{ value: 'project' as const, label: KIND_TEXT.project }] : []),
    ...(modules.door ? [{ value: 'door' as const, label: KIND_TEXT.door }] : []),
  ];
  const game = games.find((g) => g.id === draft.gameId);
  const allowed: SharePerm[] = game
    ? permsFor(game.templateId).filter(
        (p) => (p !== 'whitelist_request' || game.rcon) && p !== 'console_write',
      )
    : [];

  function submit(e: FormEvent): void {
    e.preventDefault();
    const { errors: errs, body } = validateInvite(draft);
    setErrors(errs);
    if (body && !create.isPending) create.mutate(body);
  }

  return (
    <Dialog open onClose={onClose} title={t('createTitle')} className="app-dialog-wide">
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">{t('createIntro')}</p>
        <div className="app-form-row">
          <SelectField
            label={t('what')}
            value={draft.kind}
            onChange={(e) => set('kind', e.target.value as InviteKind)}
            options={kinds}
          />
          <Field
            label={t('forWhom')}
            value={draft.label}
            onChange={(e) => set('label', e.target.value)}
            placeholder={t('forWhomPh')}
            maxLength={40}
            autoComplete="off"
            error={errors.label}
            data-autofocus=""
          />
        </div>
        {draft.kind === 'account' ? <p className="app-text">{t('registerIntro')}</p> : null}
        {draft.kind === 'door' ? null : (
          <SelectField
            label={t('role')}
            value={draft.roleId}
            onChange={(e) => set('roleId', e.target.value)}
            options={(roles.data ?? []).map((r) => ({ value: r.id, label: roleName(r) }))}
            hint={draft.kind === 'account' ? t('roleHint') : `${t('roleHint')} ${t('roleKeep')}`}
          />
        )}
        {draft.kind === 'game' ? (
          <SelectField
            label={t('gameserver')}
            value={draft.gameId}
            onChange={(e) => set('gameId', e.target.value)}
            options={[
              { value: '', label: t('pleasePick') },
              ...games.map((g) => ({ value: g.id, label: g.name })),
            ]}
            error={errors.target}
          />
        ) : null}
        {draft.kind === 'game' ? (
          <details className="app-advanced">
            <summary>{t('advanced')}</summary>
            <div className="app-stack">
              <Toggle
                label={t('except')}
                hint={t('exceptHint')}
                checked={draft.except}
                onChange={(on) => set('except', on)}
              />
              {draft.except
                ? allowed.map((p) => (
                    <Toggle
                      key={p}
                      label={PERM_TEXT[p]}
                      checked={draft.perms.includes(p)}
                      onChange={(on) =>
                        set('perms', on ? [...draft.perms, p] : draft.perms.filter((x) => x !== p))
                      }
                    />
                  ))
                : null}
              {errors.perms ? (
                <span className="hz-field-error" role="alert">
                  {errors.perms}
                </span>
              ) : null}
            </div>
          </details>
        ) : null}
        {draft.kind === 'project' ? (
          <SelectField
            label={t('project')}
            value={draft.projectId}
            onChange={(e) => set('projectId', e.target.value)}
            options={[
              { value: '', label: t('pleasePick') },
              ...(projects.data ?? []).map((p) => ({ value: p.id, label: p.name })),
            ]}
            hint={t('projectHint')}
            error={errors.target}
          />
        ) : null}
        {draft.kind === 'door' ? (
          <>
            <Alert tone="warn" title={t('doorWarn')}>
              {doorHint()}
            </Alert>
            <SelectField
              label={t('validFor')}
              value={draft.hours}
              onChange={(e) => set('hours', e.target.value)}
              options={DOOR_HOUR_OPTIONS}
            />
          </>
        ) : (
          <div className="app-form-row">
            <SelectField
              label={t('redeemable')}
              value={draft.expires}
              onChange={(e) => set('expires', e.target.value as InviteDraft['expires'])}
              options={LINK_EXPIRY_OPTIONS}
            />
            {draft.kind === 'account' ? null : (
              <SelectField
                label={t('rightValid')}
                value={draft.access}
                onChange={(e) => set('access', e.target.value as ShareExpiry)}
                options={EXPIRY_OPTIONS}
              />
            )}
          </div>
        )}
        {shownError(create.error) ? <FormError title={shownError(create.error) ?? ''} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{tc('cancel')}</Button>
          <Button variant="primary" type="submit" icon="link" disabled={create.isPending}>
            {create.isPending ? t('creating') : t('createLink')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function InviteCreatedDialog({
  created,
  onClose,
}: {
  created: InviteCreated;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameInviteDict);
  const url = created.urls.public ?? created.urls.tailnet;
  const name = created.invite.label;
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
      await navigator.share({ title: tx('inviteWord'), text: inviteShareText(created), url });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setShareError(tx('shareFailed'));
      }
    }
  }
  return (
    <Dialog open onClose={onClose} title={t('inviteFor', { name })} dismissable={false}>
      <div className="hz-dialog-body">
        <Alert tone="warn" title={t('onlyNow')}>
          {t('onlyNowText')}
        </Alert>
        {created.urls.public ? null : (
          <Alert tone="info" title={t('tailnetOnly')}>
            {t('tailnetOnlyText')}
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
        <CopyBlock label={t('inviteFor', { name })} text={url} inline className="app-wall-url" />
        {shareError ? <FormError title={shareError} /> : null}
        <dl className="app-kv">
          <dt>{t('what')}</dt>
          <dd>
            {KIND_TEXT[created.invite.kind]}: {created.invite.target}
          </dd>
          <dt>{t('validUntil')}</dt>
          <dd>{inviteState(created.invite).when}</dd>
        </dl>
        <div className="hz-dialog-foot">
          {canShare ? (
            <Button icon="link" onClick={() => void share()}>
              {t('share')}
            </Button>
          ) : null}
          <Button variant="primary" onClick={onClose} data-autofocus="">
            {t('done')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

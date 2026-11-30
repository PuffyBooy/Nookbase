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
import { fetchProjects, projectsKey } from '../../lib/projects.js';
import { encodeQr, qrPath } from '../../lib/qr.js';
import { EXPIRY_OPTIONS, PERM_TEXT, permsFor, type ShareExpiry } from '../../lib/shares.js';
import { useModules } from '../../lib/useModules.js';

const shownError = (err: unknown): string | null =>
  !err || isApiError(err, 'step_up_required') ? null : errorText(err);

/**
 * M39 Teil 2 "Einladungslink für alles" on the page Freunde: one link for a game server,
 * 3D printing, a project (read only) or, as the owner's explicit exception, the front
 * door (guest link, at most 24 h, usable once plus 5 minutes). Creating needs step-up,
 * revoking works at once.
 */
export function InvitesTile({ games }: { games: GameSummary[] }): ReactElement {
  const invites = useQuery({ queryKey: invitesKey, queryFn: ({ signal }) => fetchInvites(signal) });
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<InviteCreated | null>(null);
  const [revoking, setRevoking] = useState<Invite | null>(null);
  const list = invites.data ?? [];
  return (
    <>
      <Tile
        title="Einladungslinks"
        icon="link"
        span={4}
        count={list.filter(inviteActive).length || undefined}
        actions={
          <Button size="sm" icon="plus" onClick={() => setCreating(true)}>
            Einladungslink
          </Button>
        }
      >
        {invites.isError && !invites.data ? <FormError title={errorText(invites.error)} /> : null}
        {invites.data && list.length === 0 ? (
          <p className="app-text">
            Ein Link für einen Gameserver, den 3D-Drucker, ein Projekt oder einmal die Haustür. Wer
            ihn öffnet, wird Freund oder bekommt das Recht dazu. Der Link gilt einmal.
          </p>
        ) : null}
        {list.length ? (
          <div className="app-rows">
            {list.map((i) => (
              <InviteRow key={i.id} invite={i} onRevoke={() => setRevoking(i)} />
            ))}
          </div>
        ) : null}
      </Tile>
      {creating ? (
        <CreateDialog
          games={games}
          onClose={() => setCreating(false)}
          onCreated={(c) => {
            setCreating(false);
            setCreated(c);
          }}
        />
      ) : null}
      {created ? <CreatedDialog created={created} onClose={() => setCreated(null)} /> : null}
      {revoking ? <RevokeDialog invite={revoking} onClose={() => setRevoking(null)} /> : null}
    </>
  );
}

function InviteRow({ invite: i, onRevoke }: { invite: Invite; onRevoke: () => void }) {
  const st = inviteState(i);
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
            aria-label={`Einladung für ${i.label} widerrufen`}
            onClick={onRevoke}
          >
            Widerrufen
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function RevokeDialog({ invite, onClose }: { invite: Invite; onClose: () => void }) {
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
      title={`Einladung für ${invite.label} widerrufen?`}
      action="Widerrufen"
      busy={m.isPending}
      error={m.error}
      onConfirm={() => m.mutate()}
      onClose={onClose}
    >
      {invite.kind === 'door'
        ? 'Der Gast-Link öffnet die Tür ab sofort nicht mehr.'
        : 'Der Link gilt sofort nicht mehr. Wurde er schon eingelöst, ist das Recht gleich weg.'}
    </ConfirmDialog>
  );
}

function CreateDialog({
  games,
  onClose,
  onCreated,
}: {
  games: GameSummary[];
  onClose: () => void;
  onCreated: (c: InviteCreated) => void;
}): ReactElement {
  const qc = useQueryClient();
  const modules = useModules();
  const projects = useQuery({
    queryKey: projectsKey,
    queryFn: ({ signal }) => fetchProjects(signal),
    enabled: modules.projects,
  });
  const [draft, setDraft] = useState<InviteDraft>(emptyInviteDraft);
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
    <Dialog open onClose={onClose} title="Einladungslink erstellen" className="app-dialog-wide">
      <form className="hz-dialog-body" onSubmit={submit} noValidate>
        <p className="hz-dialog-text">
          Der Link gilt einmal. Wer ihn öffnet, wird Freund oder bekommt das Recht zu seinem Link
          dazu. Erstellen braucht einen frischen Code aus der App.
        </p>
        <div className="app-form-row">
          <SelectField
            label="Wofür"
            value={draft.kind}
            onChange={(e) => set('kind', e.target.value as InviteKind)}
            options={kinds}
          />
          <Field
            label="Für wen"
            value={draft.label}
            onChange={(e) => set('label', e.target.value)}
            placeholder="z. B. Lena"
            maxLength={40}
            autoComplete="off"
            error={errors.label}
            data-autofocus=""
          />
        </div>
        {draft.kind === 'game' ? (
          <fieldset className="app-fieldset">
            <legend className="hz-label">Gameserver und Rechte</legend>
            <SelectField
              label="Gameserver"
              value={draft.gameId}
              onChange={(e) => set('gameId', e.target.value)}
              options={[
                { value: '', label: 'Bitte wählen' },
                ...games.map((g) => ({ value: g.id, label: g.name })),
              ]}
              error={errors.target}
            />
            {allowed.map((p) => (
              <Toggle
                key={p}
                label={PERM_TEXT[p]}
                checked={draft.perms.includes(p)}
                onChange={(on) =>
                  set('perms', on ? [...draft.perms, p] : draft.perms.filter((x) => x !== p))
                }
              />
            ))}
            {errors.perms ? (
              <span className="hz-field-error" role="alert">
                {errors.perms}
              </span>
            ) : null}
          </fieldset>
        ) : null}
        {draft.kind === 'project' ? (
          <SelectField
            label="Projekt"
            value={draft.projectId}
            onChange={(e) => set('projectId', e.target.value)}
            options={[
              { value: '', label: 'Bitte wählen' },
              ...(projects.data ?? []).map((p) => ({ value: p.id, label: p.name })),
            ]}
            hint="Der Freund sieht nur Name, Status und die öffentliche Adresse."
            error={errors.target}
          />
        ) : null}
        {draft.kind === 'door' ? (
          <>
            <Alert tone="warn" title="Ausnahme: Dieser Link öffnet die Haustür.">
              Ohne Anmeldung, einmal, danach noch 5 Minuten. Jedes Öffnen schickt dir eine Push mit
              Bild und steht im Verlauf der Tür.
            </Alert>
            <SelectField
              label="Gilt für"
              value={draft.hours}
              onChange={(e) => set('hours', e.target.value)}
              options={DOOR_HOUR_OPTIONS}
            />
          </>
        ) : (
          <div className="app-form-row">
            <SelectField
              label="Link einlösbar"
              value={draft.expires}
              onChange={(e) => set('expires', e.target.value as InviteDraft['expires'])}
              options={LINK_EXPIRY_OPTIONS}
            />
            <SelectField
              label="Recht gilt"
              value={draft.access}
              onChange={(e) => set('access', e.target.value as ShareExpiry)}
              options={EXPIRY_OPTIONS}
            />
          </div>
        )}
        {shownError(create.error) ? <FormError title={shownError(create.error) ?? ''} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>Abbrechen</Button>
          <Button variant="primary" type="submit" icon="link" disabled={create.isPending}>
            {create.isPending ? 'Erstellt …' : 'Link erstellen'}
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
  created: InviteCreated;
  onClose: () => void;
}): ReactElement {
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
      await navigator.share({ title: 'Einladung', text: inviteShareText(created), url });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setShareError('Teilen ging nicht. Link kopieren und selbst schicken.');
      }
    }
  }
  return (
    <Dialog open onClose={onClose} title={`Einladung für ${name}`} dismissable={false}>
      <div className="hz-dialog-body">
        <Alert tone="warn" title="Der Link wird nur jetzt angezeigt.">
          Gespeichert ist nur ein Hash. Verloren? Widerrufen und neu erstellen.
        </Alert>
        {created.urls.public ? null : (
          <Alert tone="info" title="Nur im Tailnet erreichbar.">
            Für Leute ohne Tailscale zuerst unter Einstellungen → Freunde-Zugang das Gateway
            einrichten.
          </Alert>
        )}
        {qr ? (
          <div className="app-qr" data-theme="light">
            <svg
              className="app-qr-svg"
              viewBox={`0 0 ${box} ${box}`}
              role="img"
              aria-label={`QR-Code für die Einladung von ${name}`}
              shapeRendering="crispEdges"
            >
              <rect className="app-qr-light" width={box} height={box} />
              <path className="app-qr-dark" d={qrPath(qr)} />
            </svg>
          </div>
        ) : null}
        <CopyBlock label={`Einladung für ${name}`} text={url} inline className="app-wall-url" />
        {shareError ? <FormError title={shareError} /> : null}
        <dl className="app-kv">
          <dt>Wofür</dt>
          <dd>
            {KIND_TEXT[created.invite.kind]}: {created.invite.target}
          </dd>
          <dt>Gilt bis</dt>
          <dd>{inviteState(created.invite).when}</dd>
        </dl>
        <div className="hz-dialog-foot">
          {canShare ? (
            <Button icon="link" onClick={() => void share()}>
              Teilen
            </Button>
          ) : null}
          <Button variant="primary" onClick={onClose} data-autofocus="">
            Fertig
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

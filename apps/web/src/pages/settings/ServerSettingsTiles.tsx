import { useT } from '../../i18n/dict.js';
import { settingsServersDict } from './i18n-servers.js';
import type { ServerDetail, ServerSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { SelectField } from '../../components/SelectField.js';
import { NETWORK_OPTIONS, NETWORK_SHORT, parseNetwork } from '../../lib/gameFeatures.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import { fetchServer, serverKey, serversKey } from '../../lib/servers.js';
import {
  changedThresholds,
  deleteServer,
  parseThresholds,
  revokeAgent,
  thresholdDraft,
  THRESHOLD_FIELDS,
  updateServer,
  type ThresholdDraft,
  type ThresholdKey,
} from '../../lib/settings.js';

/** The user closed the step-up dialog: no error line for that. */
function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  return errorText(err);
}

type ServerDialog =
  | { kind: 'edit'; server: ServerSummary }
  | { kind: 'delete'; server: ServerSummary }
  | { kind: 'revoke'; server: ServerSummary };

/** Settings → Server (SPEC 13): thresholds, console allowed, remove; Automatik (M10) on the server page. */
export function ServersSettingsTile(): ReactElement {
  const t = useT(settingsServersDict);
  const servers = useServers();
  const [dialog, setDialog] = useState<ServerDialog | null>(null);
  const list = [...(servers.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <Tile title={t('servers')} icon="server" count={servers.data ? list.length : undefined} flush>
        {servers.isPending ? <p className="app-empty app-pad">{t('loadingServers')}</p> : null}
        {servers.isError ? (
          <div className="app-pad">
            <FormError title={errorText(servers.error)} />
          </div>
        ) : null}
        {servers.data && list.length === 0 ? (
          <p className="app-empty app-pad">
            {t('noServer')} <Link to="/servers">{t('addServer')}</Link>
          </p>
        ) : null}
        {list.map((s) => (
          <div className="hz-row" key={s.id} data-testid="settings-server">
            <div className="hz-row-main">
              <span className="hz-row-name">{s.name}</span>
              <span className="hz-row-sub">
                {s.location || t('noLocation')}
                {s.network ? t('netPart', { net: NETWORK_SHORT[s.network] }) : ''}
                {t('consolePart', { state: s.allowTerminal ? t('allowed') : t('off') })}
              </span>
            </div>
            <div className="hz-row-actions">
              <Link
                className="hz-btn hz-btn-ghost hz-btn-sm"
                to={`/servers/${s.id}#automatik`}
                aria-label={t('automationOf', { name: s.name })}
              >
                {t('automation')}
              </Link>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('editName', { name: s.name })}
                onClick={() => setDialog({ kind: 'edit', server: s })}
              >
                {t('edit')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('removeName', { name: s.name })}
                onClick={() => setDialog({ kind: 'delete', server: s })}
              >
                {t('remove')}
              </Button>
            </div>
          </div>
        ))}
      </Tile>
      {dialog?.kind === 'edit' ? (
        <EditServerDialog server={dialog.server} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteServerDialog server={dialog.server} onClose={() => setDialog(null)} />
      ) : null}
    </>
  );
}

/** Settings → Agents (SPEC 13): who is connected, revoke a token. */
export function AgentsSettingsTile(): ReactElement {
  const t = useT(settingsServersDict);
  const servers = useServers();
  const [revoke, setRevoke] = useState<ServerSummary | null>(null);
  const list = [...(servers.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <>
      <Tile title={t('agents')} icon="plug" count={servers.data ? list.length : undefined} flush>
        {servers.data && list.length === 0 ? (
          <p className="app-empty app-pad">{t('noAgent')}</p>
        ) : null}
        {list.map((s) => (
          <div className="hz-row" key={s.id} data-testid="settings-agent">
            <StatusDot status={s.connected ? 'ok' : 'off'} />
            <div className="hz-row-main">
              <span className="hz-row-name">{s.name}</span>
              <span className="hz-row-sub">
                {s.agentVersion
                  ? t('agentVersion', { v: s.agentVersion })
                  : t('agentVersionUnknown')}{' '}
                ·{' '}
                {s.connected
                  ? t('connected')
                  : s.lastSeen
                    ? t('lastSeen', { ago: formatAgo(new Date(s.lastSeen)) })
                    : t('neverConnected')}
              </span>
            </div>
            <div className="hz-row-actions">
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('revokeTokenFor', { name: s.name })}
                onClick={() => setRevoke(s)}
              >
                {t('revokeToken')}
              </Button>
            </div>
          </div>
        ))}
      </Tile>
      {revoke ? <RevokeAgentDialog server={revoke} onClose={() => setRevoke(null)} /> : null}
    </>
  );
}

function EditServerDialog({
  server,
  onClose,
}: {
  server: ServerSummary;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsServersDict);
  const detail = useQuery({
    queryKey: serverKey(server.id),
    queryFn: ({ signal }) => fetchServer(server.id, signal),
  });
  return (
    <Dialog open onClose={onClose} title={t('editName', { name: server.name })}>
      {detail.data ? (
        <EditServerForm detail={detail.data} onClose={onClose} />
      ) : detail.isError ? (
        <div className="hz-dialog-body">
          <FormError title={errorText(detail.error)} />
          <div className="hz-dialog-foot">
            <Button onClick={onClose}>{t('close')}</Button>
          </div>
        </div>
      ) : (
        <div className="hz-dialog-body">
          <p className="hz-dialog-text" role="status">
            {t('loadingSettings')}
          </p>
        </div>
      )}
    </Dialog>
  );
}

function EditServerForm({
  detail,
  onClose,
}: {
  detail: ServerDetail;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsServersDict);
  const qc = useQueryClient();
  const s = detail.server;
  const [location, setLocation] = useState(s.location);
  const [draft, setDraft] = useState<ThresholdDraft>(() => thresholdDraft(detail.thresholds));
  const [errors, setErrors] = useState<Partial<Record<ThresholdKey, string>>>({});
  const [terminal, setTerminal] = useState(s.allowTerminal);
  const [network, setNetwork] = useState<string>(s.network ?? '');

  const done = (next: ServerDetail): void => {
    qc.setQueryData(serverKey(s.id), next);
    void qc.invalidateQueries({ queryKey: serversKey });
  };
  const save = useMutation({
    mutationFn: (body: Parameters<typeof updateServer>[1]) => updateServer(s.id, body),
    onSuccess: (next) => {
      done(next);
      onClose();
    },
  });
  const term = useMutation({
    mutationFn: (allow: boolean) => updateServer(s.id, { allowTerminal: allow }),
    onSuccess: (next) => {
      done(next);
      setTerminal(next.server.allowTerminal);
    },
    onError: () => setTerminal(s.allowTerminal),
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const parsed = parseThresholds(draft);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    const changed = changedThresholds(detail.thresholds, parsed.value);
    const nextNetwork = parseNetwork(network);
    const body = {
      ...(location.trim() !== s.location ? { location: location.trim() } : {}),
      ...(nextNetwork !== s.network ? { network: nextNetwork } : {}),
      ...(Object.keys(changed).length ? { thresholds: changed } : {}),
    };
    if (!Object.keys(body).length) {
      onClose();
      return;
    }
    save.mutate(body);
  }

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <Toggle
        label={t('consoleAllowed')}
        hint={t('consoleHint')}
        checked={terminal}
        disabled={term.isPending}
        onChange={(v) => {
          setTerminal(v);
          term.mutate(v);
        }}
      />
      {shownError(term.error) ? <FormError title={shownError(term.error) ?? ''} /> : null}
      {terminal ? <p className="hz-dialog-text">{t('consoleEnv')}</p> : null}
      <Field
        label={t('location')}
        value={location}
        maxLength={60}
        onChange={(e) => setLocation(e.target.value)}
        placeholder={t('locationPh')}
        data-autofocus=""
      />
      <SelectField
        label={t('network')}
        value={network}
        onChange={(e) => setNetwork(e.target.value)}
        options={[{ value: '', label: t('notGiven') }, ...NETWORK_OPTIONS]}
        hint={t('networkHint')}
      />
      <fieldset className="app-fieldset">
        <legend className="hz-label">{t('thresholds')}</legend>
        <div className="app-threshold-grid">
          {THRESHOLD_FIELDS.map((f) => (
            <Field
              key={f.key}
              label={`${f.label} (${f.unit})`}
              mono
              inputMode="decimal"
              value={draft[f.key]}
              onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
              error={errors[f.key]}
            />
          ))}
        </div>
      </fieldset>
      {shownError(save.error) ? <FormError title={shownError(save.error) ?? ''} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" type="submit" disabled={save.isPending}>
          {t('save')}
        </Button>
      </div>
    </form>
  );
}

function DeleteServerDialog({
  server,
  onClose,
}: {
  server: ServerSummary;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsServersDict);
  const qc = useQueryClient();
  const [typed, setTyped] = useState('');
  const del = useMutation({
    mutationFn: () => deleteServer(server.id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: serversKey });
      onClose();
    },
  });
  const match = typed.trim() === server.name;
  return (
    <Dialog
      open
      onClose={onClose}
      title={t('removeName', { name: server.name })}
      dismissable={false}
    >
      <form
        className="hz-dialog-body"
        onSubmit={(e) => {
          e.preventDefault();
          if (match) del.mutate();
        }}
        noValidate
      >
        <p className="hz-dialog-text">{t('removeText', { name: server.name })}</p>
        <Field
          label={t('serverName')}
          mono
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={server.name}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-autofocus=""
        />
        {shownError(del.error) ? <FormError title={shownError(del.error) ?? ''} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button variant="danger" type="submit" disabled={!match || del.isPending}>
            {t('remove')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RevokeAgentDialog({
  server,
  onClose,
}: {
  server: ServerSummary;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsServersDict);
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeAgent(server.id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: serversKey }),
  });
  return (
    <Dialog open onClose={onClose} title={t('revokeTokenQ', { name: server.name })}>
      <div className="hz-dialog-body">
        {revoke.isSuccess ? (
          <>
            <Alert tone="ok" title={t('tokenRevoked', { name: server.name })}>
              {t('agentGone')}
            </Alert>
            <div className="hz-dialog-foot">
              <Button variant="primary" onClick={onClose} data-autofocus="">
                {t('done')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="hz-dialog-text">{t('revokeText', { name: server.name })}</p>
            {shownError(revoke.error) ? <FormError title={shownError(revoke.error) ?? ''} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={onClose} data-autofocus="">
                {t('cancel')}
              </Button>
              <Button variant="danger" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
                {t('revoke')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

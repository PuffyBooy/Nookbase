import { useT } from '../../i18n/dict.js';
import { tr } from '../../i18n/dict.js';
import { settingsFriendsDict, shareServersDict } from './i18n-friends.js';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { CopyBlock } from '../../components/CopyBlock.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  allowShareServer,
  continueShareSetup,
  fetchShareSetup,
  fetchShareSetupAcl,
  FRIENDS_HREF,
  removeShareSetup,
  SETUP_STEP_STATUS,
  SETUP_STEP_TEXT,
  setupBusy,
  shareSetupKey,
  startShareSetup,
  type ShareSetupView,
} from '../../lib/friends.js';
import { shareGatewayKey } from '../../lib/shares.js';

const shownError = (err: unknown): string | null =>
  !err || isApiError(err, 'step_up_required') ? null : errorText(err);

type TagStatus = 'ok' | 'warn' | 'crit' | 'off' | 'busy';
type TagKey = 'tagOff' | 'tagRunning' | 'tagWaiting' | 'tagFailed' | 'tagOn' | 'tagRemoving';

function stateTag(status: TagStatus, key: TagKey): { status: TagStatus; tag: string } {
  return {
    status,
    get tag() {
      return tr(settingsFriendsDict)(key);
    },
  };
}

const STATE_TAG: Record<ShareSetupView['state'], { status: TagStatus; tag: string }> = {
  off: stateTag('off', 'tagOff'),
  running: stateTag('busy', 'tagRunning'),
  waiting: stateTag('warn', 'tagWaiting'),
  failed: stateTag('crit', 'tagFailed'),
  active: stateTag('ok', 'tagOn'),
  removing: stateTag('busy', 'tagRemoving'),
};

/** Waiting for the manual ACL, or the ACL step failed: show snippet and policy warnings. */
function aclStuck(v: ShareSetupView | undefined): boolean {
  return (
    v?.state === 'waiting' ||
    (v?.state === 'failed' && v.steps.some((s) => s.id === 'acl' && s.status === 'failed'))
  );
}

/**
 * Settings → Freunde-Zugang (M26, Weg A): one click sets up the share gateway as its own
 * Tailscale node with Funnel on a server whose agent allows it (--share). Core and agents
 * stay non-public. Start, continue and remove need step-up (api() asks for the code).
 */
export function FriendAccessTile(): ReactElement {
  const t = useT(settingsFriendsDict);
  const qc = useQueryClient();
  const view = useQuery({
    queryKey: shareSetupKey,
    queryFn: ({ signal }) => fetchShareSetup(signal),
    refetchInterval: (q) => (setupBusy(q.state.data) ? 2000 : false),
  });
  const [serverId, setServerId] = useState('');
  const [acl, setAcl] = useState<'auto' | 'manual'>('manual');
  const [showAcl, setShowAcl] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const aclQ = useQuery({
    queryKey: [...shareSetupKey, 'acl'],
    queryFn: ({ signal }) => fetchShareSetupAcl(signal),
    enabled: showAcl || aclStuck(view.data),
  });
  const onView = (v: ShareSetupView): void => {
    qc.setQueryData(shareSetupKey, v);
    void qc.invalidateQueries({ queryKey: [...shareSetupKey, 'acl'] });
    void qc.invalidateQueries({ queryKey: shareGatewayKey });
  };
  const start = useMutation({ mutationFn: startShareSetup, onSuccess: onView });
  const resume = useMutation({ mutationFn: continueShareSetup, onSuccess: onView });
  const remove = useMutation({
    mutationFn: removeShareSetup,
    onSuccess: (v) => {
      setConfirmRemove(false);
      onView(v);
    },
  });

  const v = view.data;
  const ok = v?.candidates.filter((c) => c.ok) ?? [];
  const chosen = serverId || ok[0]?.serverId || '';
  const st = v ? STATE_TAG[v.state] : undefined;

  return (
    <div id="freunde-zugang" className="app-anchor">
      <Tile title={t('friendAccess')} icon="users" status={st?.status} statusLabel={st?.tag}>
        {view.isError && !v ? <FormError title={errorText(view.error)} /> : null}
        {view.isPending ? <p className="app-empty">{t('loadingFriendAccess')}</p> : null}
        {v ? (
          <div className="app-stack">
            <p className="app-text">{t('friendText')}</p>
            {v.publicUrl ? (
              <dl className="app-kv">
                <dt>{t('address')}</dt>
                <dd>{v.publicUrl}</dd>
                <dt>{t('server')}</dt>
                <dd>{v.serverName ?? '–'}</dd>
              </dl>
            ) : null}
            {v.state !== 'off' ? (
              <div className="app-rows">
                {v.steps.map((s) => (
                  <div className="hz-row" key={s.id}>
                    <div className="hz-row-main">
                      <span className="hz-row-name">{SETUP_STEP_TEXT[s.id]}</span>
                      {s.error ? <span className="hz-row-sub">{s.error}</span> : null}
                    </div>
                    <div className="hz-row-meta">
                      <StatusDot
                        status={SETUP_STEP_STATUS[s.status].status}
                        label={SETUP_STEP_STATUS[s.status].tag}
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {v.hostFunnel === null &&
            v.steps.some((s) => s.id === 'install' && s.status === 'done') ? (
              <Alert tone="warn" title={t('funnelUnchecked')}>
                {t('funnelUnreadable', { server: v.serverName ?? t('theServer') })}
              </Alert>
            ) : null}
            {v.state === 'off' ? (
              <>
                {!v.oauth ? (
                  <Alert tone="warn" title={t('tsFirst')}>
                    {t('tsFirstText')}
                  </Alert>
                ) : null}
                {ok.length === 0 ? (
                  <Alert tone="info" title={t('noGatewayServer')}>
                    {t('noGatewayText')}
                  </Alert>
                ) : (
                  <div className="app-form-row">
                    <SelectField
                      label={t('gatewayServer')}
                      value={chosen}
                      onChange={(e) => setServerId(e.target.value)}
                      options={ok.map((c) => ({ value: c.serverId, label: c.name }))}
                    />
                    <SelectField
                      label={t('aclMode')}
                      value={acl}
                      onChange={(e) => setAcl(e.target.value as 'auto' | 'manual')}
                      options={[
                        { value: 'manual', label: t('aclManual') },
                        { value: 'auto', label: t('aclAuto') },
                      ]}
                      hint={t('aclHint')}
                    />
                  </div>
                )}
              </>
            ) : null}
            {showAcl || aclStuck(v) ? (
              aclQ.data ? (
                <>
                  <CopyBlock label={t('aclSnippet')} text={aclQ.data.snippet} />
                  {aclQ.data.warnings.map((w) => (
                    <Alert key={w} tone="warn" title={w} />
                  ))}
                </>
              ) : aclQ.isError ? (
                <FormError title={errorText(aclQ.error)} />
              ) : (
                <p className="app-empty">{t('loadingAcl')}</p>
              )
            ) : null}
            {v.candidates.length ? (
              <ShareServers
                view={v}
                onChanged={() => void qc.invalidateQueries({ queryKey: shareSetupKey })}
              />
            ) : null}
            {[start.error, resume.error].map(shownError).find(Boolean) ? (
              <FormError title={[start.error, resume.error].map(shownError).find(Boolean) ?? ''} />
            ) : null}
            {v.state === 'active' ? (
              <Alert tone="ok" title={t('friendOn')}>
                {t('newLinksVia', { url: v.publicUrl ?? '' })}{' '}
                <Link to={FRIENDS_HREF}>{t('inviteFriends')}</Link>
              </Alert>
            ) : null}
            <div className="hz-form-actions">
              {v.state === 'off' ? (
                <>
                  <Button onClick={() => setShowAcl((x) => !x)}>
                    {showAcl ? t('hideAcl') : t('showAcl')}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={!v.oauth || !chosen || start.isPending}
                    onClick={() => start.mutate({ serverId: chosen, acl })}
                  >
                    {t('setUpFriend')}
                  </Button>
                </>
              ) : null}
              {v.state === 'waiting' ? (
                <Button
                  variant="primary"
                  disabled={resume.isPending}
                  onClick={() => resume.mutate()}
                >
                  {t('aclDone')}
                </Button>
              ) : null}
              {v.state === 'failed' ? (
                <Button
                  variant="primary"
                  disabled={resume.isPending}
                  onClick={() => resume.mutate()}
                >
                  {t('retry')}
                </Button>
              ) : null}
              {v.state !== 'off' && !setupBusy(v) ? (
                <Button variant="danger" onClick={() => setConfirmRemove(true)}>
                  {t('remove')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Tile>
      {confirmRemove ? (
        <ConfirmDialog
          title={t('removeQ')}
          action={t('remove')}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirmRemove(false)}
        >
          {t('removeText')}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

const ssx = tr(shareServersDict);

/**
 * 2026-11-30: which servers may carry the gateway, with "Erlauben"/"Entziehen" per
 * server (step-up), instead of install-agent.sh --share on the server. The core takes
 * the agent's answer as the new capability, so one refetch shows it.
 */
export function ShareServers({
  view,
  onChanged,
}: {
  view: ShareSetupView;
  onChanged: () => void;
}): ReactElement {
  const ss = useT(shareServersDict);
  const [note, setNote] = useState<{ text: string; fixed: boolean } | null>(null);
  const change = useMutation({
    mutationFn: allowShareServer,
    onSuccess: (r, body) => {
      const name = view.candidates.find((c) => c.serverId === body.serverId)?.name ?? '';
      setNote({
        fixed: r.fixed,
        text: r.fixed
          ? ssx('fixed', { name })
          : r.share
            ? ssx('allowedNow', { name })
            : ssx('notAllowedNow', { name }),
      });
      onChanged();
    },
  });
  const err = shownError(change.error);
  return (
    <section className="app-stack" aria-label={ss('section')}>
      <h3 className="hz-label">{ss('heading')}</h3>
      <div className="app-rows">
        {view.candidates.map((c) => {
          const allowed = c.reason !== 'no_share';
          // After a failed teardown the core still keeps the server: no button then either.
          const holds = view.serverId === c.serverId;
          return (
            <div className="hz-row" key={c.serverId}>
              <div className="hz-row-main">
                <span className="hz-row-name">{c.name}</span>
                <span className="hz-row-sub">
                  {c.reason === 'offline'
                    ? ss('offline')
                    : holds
                      ? view.state === 'off'
                        ? ss('notTornDown')
                        : ss('carries')
                      : allowed
                        ? ss('mayCarry')
                        : ss('mayNotCarry')}
                </span>
              </div>
              <div className="hz-row-meta">
                <StatusDot
                  status={c.reason === 'offline' ? 'off' : allowed ? 'ok' : 'off'}
                  label={c.reason === 'offline' ? 'OFF' : allowed ? ss('tagAllowed') : ss('tagOff')}
                />
                {c.reason !== 'offline' && !holds ? (
                  <Button
                    size="sm"
                    disabled={change.isPending}
                    aria-label={ss('actionLabel', {
                      action: allowed ? ss('revoke') : ss('allow'),
                      name: c.name,
                    })}
                    onClick={() => {
                      setNote(null);
                      change.mutate({ serverId: c.serverId, allow: !allowed });
                    }}
                  >
                    {allowed ? ss('revoke') : ss('allow')}
                  </Button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {note ? <Alert tone={note.fixed ? 'info' : 'ok'} title={note.text} /> : null}
      {err ? <FormError title={err} /> : null}
    </section>
  );
}

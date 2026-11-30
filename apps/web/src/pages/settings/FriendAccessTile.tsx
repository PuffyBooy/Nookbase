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

const STATE_TAG: Record<
  ShareSetupView['state'],
  { status: 'ok' | 'warn' | 'crit' | 'off' | 'busy'; tag: string }
> = {
  off: { status: 'off', tag: 'AUS' },
  running: { status: 'busy', tag: 'LÄUFT' },
  waiting: { status: 'warn', tag: 'WARTET' },
  failed: { status: 'crit', tag: 'FEHLER' },
  active: { status: 'ok', tag: 'AN' },
  removing: { status: 'busy', tag: 'BAUT AB' },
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
      <Tile title="Freunde-Zugang" icon="users" status={st?.status} statusLabel={st?.tag}>
        {view.isError && !v ? <FormError title={errorText(view.error)} /> : null}
        {view.isPending ? <p className="app-empty">Lade Freunde-Zugang …</p> : null}
        {v ? (
          <div className="app-stack">
            <p className="app-text">
              Freunde öffnen ihren Link ohne Tailscale. Dafür läuft auf einem Server ein kleines
              Gateway als eigener Tailscale-Knoten „hz-share“ mit Funnel. Öffentlich ist nur die
              Link-Seite /s/…, nie die Zentrale oder ein Agent.
            </p>
            {v.publicUrl ? (
              <dl className="app-kv">
                <dt>Adresse</dt>
                <dd>{v.publicUrl}</dd>
                <dt>Server</dt>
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
              <Alert tone="warn" title="Funnel am Server selbst nicht prüfbar.">
                Der Agent konnte „tailscale funnel status“ auf {v.serverName ?? 'dem Server'} nicht
                lesen. Dort von Hand prüfen: Für den Server selbst darf nichts freigegeben sein.
              </Alert>
            ) : null}
            {v.state === 'off' ? (
              <>
                {!v.oauth ? (
                  <Alert tone="warn" title="Erst die Tailscale-Anbindung eintragen.">
                    Die Zentrale erzeugt damit den Schlüssel für den Gateway-Knoten.
                  </Alert>
                ) : null}
                {ok.length === 0 ? (
                  <Alert tone="info" title="Noch kein Server darf das Gateway tragen.">
                    Unten bei einem Server auf „Erlauben“ drücken (fragt nach deinem Code). Ein
                    Befehl am Server ist dafür nicht nötig.
                  </Alert>
                ) : (
                  <div className="app-form-row">
                    <SelectField
                      label="Server für das Gateway"
                      value={chosen}
                      onChange={(e) => setServerId(e.target.value)}
                      options={ok.map((c) => ({ value: c.serverId, label: c.name }))}
                    />
                    <SelectField
                      label="ACL eintragen"
                      value={acl}
                      onChange={(e) => setAcl(e.target.value as 'auto' | 'manual')}
                      options={[
                        { value: 'manual', label: 'Ich trage sie selbst ein' },
                        { value: 'auto', label: 'Automatisch (OAuth-Recht policy_file)' },
                      ]}
                      hint="Automatisch schreibt die Policy als JSON neu; Kommentare darin gehen verloren."
                    />
                  </div>
                )}
              </>
            ) : null}
            {showAcl || aclStuck(v) ? (
              aclQ.data ? (
                <>
                  <CopyBlock
                    label="ACL-Ausschnitt für die Tailnet-Policy"
                    text={aclQ.data.snippet}
                  />
                  {aclQ.data.warnings.map((w) => (
                    <Alert key={w} tone="warn" title={w} />
                  ))}
                </>
              ) : aclQ.isError ? (
                <FormError title={errorText(aclQ.error)} />
              ) : (
                <p className="app-empty">Lade ACL …</p>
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
              <Alert tone="ok" title="Freunde-Zugang ist an.">
                Neue Links gehen ab jetzt über {v.publicUrl}.{' '}
                <Link to={FRIENDS_HREF}>Freunde einladen</Link>
              </Alert>
            ) : null}
            <div className="hz-form-actions">
              {v.state === 'off' ? (
                <>
                  <Button onClick={() => setShowAcl((x) => !x)}>
                    {showAcl ? 'ACL ausblenden' : 'ACL ansehen'}
                  </Button>
                  <Button
                    variant="primary"
                    disabled={!v.oauth || !chosen || start.isPending}
                    onClick={() => start.mutate({ serverId: chosen, acl })}
                  >
                    Freunde-Zugang einrichten
                  </Button>
                </>
              ) : null}
              {v.state === 'waiting' ? (
                <Button
                  variant="primary"
                  disabled={resume.isPending}
                  onClick={() => resume.mutate()}
                >
                  ACL ist eingetragen, weiter
                </Button>
              ) : null}
              {v.state === 'failed' ? (
                <Button
                  variant="primary"
                  disabled={resume.isPending}
                  onClick={() => resume.mutate()}
                >
                  Erneut versuchen
                </Button>
              ) : null}
              {v.state !== 'off' && !setupBusy(v) ? (
                <Button variant="danger" onClick={() => setConfirmRemove(true)}>
                  Abbauen
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Tile>
      {confirmRemove ? (
        <ConfirmDialog
          title="Freunde-Zugang abbauen?"
          action="Abbauen"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirmRemove(false)}
        >
          Das Gateway wird gestoppt und gelöscht, der Gateway-Token erneuert. Links gehen danach nur
          noch im Tailnet. Den Knoten „hz-share“ in der Tailscale-Konsole bei Bedarf löschen.
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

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
  const [note, setNote] = useState<{ text: string; fixed: boolean } | null>(null);
  const change = useMutation({
    mutationFn: allowShareServer,
    onSuccess: (r, body) => {
      const name = view.candidates.find((c) => c.serverId === body.serverId)?.name ?? '';
      setNote({
        fixed: r.fixed,
        text: r.fixed
          ? `${name}: Das legt der Server selbst fest (Einstellung am Server).`
          : r.share
            ? `${name} darf jetzt das Gateway tragen.`
            : `${name} darf das Gateway nicht mehr tragen.`,
      });
      onChanged();
    },
  });
  const err = shownError(change.error);
  return (
    <section className="app-stack" aria-label="Server für das Gateway">
      <h3 className="hz-label">Welche Server das Gateway tragen dürfen</h3>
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
                    ? 'offline, erst wenn er wieder da ist'
                    : holds
                      ? view.state === 'off'
                        ? 'Gateway nicht fertig abgebaut'
                        : 'trägt gerade das Gateway'
                      : allowed
                        ? 'darf das Gateway tragen'
                        : 'darf das Gateway nicht tragen'}
                </span>
              </div>
              <div className="hz-row-meta">
                <StatusDot
                  status={c.reason === 'offline' ? 'off' : allowed ? 'ok' : 'off'}
                  label={c.reason === 'offline' ? 'OFF' : allowed ? 'ERLAUBT' : 'AUS'}
                />
                {c.reason !== 'offline' && !holds ? (
                  <Button
                    size="sm"
                    disabled={change.isPending}
                    aria-label={`${allowed ? 'Entziehen' : 'Erlauben'}: ${c.name}`}
                    onClick={() => {
                      setNote(null);
                      change.mutate({ serverId: c.serverId, allow: !allowed });
                    }}
                  >
                    {allowed ? 'Entziehen' : 'Erlauben'}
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

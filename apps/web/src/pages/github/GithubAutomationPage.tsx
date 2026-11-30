import type { RepoOptions, RepoSummary, UpdateLevel } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { useRepos, useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatWhen } from '../../lib/format.js';
import { shortSha } from '../../lib/github.js';
import {
  fetchNotifySettings,
  fetchPreviews,
  fetchRepoOptions,
  fetchUpdates,
  notifyKey,
  notifySnippet,
  PREVIEW_STATUS,
  previewsKey,
  removePreview,
  repoOptionsKey,
  rotateNotifySecret,
  saveRepoOptions,
  scanUpdates,
  setNotifyEnabled,
  UPDATE_LEVEL_TEXT,
  updatesKey,
} from '../../lib/githubExt.js';
import { useLiveTopic } from '../../lib/live.js';
import { useNow } from '../../lib/useNow.js';
import { GithubNav } from './GithubNav.js';
import { RepoPicker, useRepoParam } from './RepoPicker.js';

/**
 * /github/automation (M25): per repo what the core writes back to GitHub
 * (deploy status, issues, update PRs), the preview server, the running
 * previews, and "Push aus dem CI".
 */
export function GithubAutomationPage(): ReactElement {
  useLiveTopic('github');
  const repos = useRepos();
  const { repo, setRepo } = useRepoParam(repos.data);
  return (
    <div className="hz-grid app-grid">
      <GithubNav />
      {repos.isError ? (
        <div className="hz-span-4">
          <FormError title={errorText(repos.error)} />
        </div>
      ) : null}
      {repos.data && repos.data.length === 0 ? (
        <p className="app-empty hz-span-4">Noch keine Repos verfolgt.</p>
      ) : null}
      {repo && repos.data ? (
        <>
          <div className="hz-span-4">
            <RepoPicker repos={repos.data} value={repo.id} onChange={setRepo} />
          </div>
          <OptionsTile key={`o-${repo.id}`} repo={repo} />
          <UpdatesTile key={`u-${repo.id}`} repo={repo} />
        </>
      ) : null}
      <PreviewsTile repos={repos.data ?? []} />
      <NotifyTile repo={repo} />
    </div>
  );
}

function OptionsTile({ repo }: { repo: RepoSummary }): ReactElement {
  const qc = useQueryClient();
  const servers = useServers();
  const opts = useQuery({
    queryKey: repoOptionsKey(repo.id),
    queryFn: ({ signal }) => fetchRepoOptions(repo.id, signal),
  });
  const save = useMutation({
    mutationFn: (o: RepoOptions) => saveRepoOptions(repo.id, o),
    onSuccess: (o) => qc.setQueryData(repoOptionsKey(repo.id), o),
  });
  const o = opts.data;
  const set = (patch: Partial<RepoOptions>): void => {
    if (o) save.mutate({ ...o, ...patch });
  };
  const err = save.error && !isApiError(save.error, 'step_up_required') ? save.error : null;
  const ro = !repo.writeEnabled;
  return (
    <Tile title="Rückmeldung an GitHub" icon="git" span={2}>
      {ro ? (
        <Alert
          tone="info"
          title="Schreibzugriff ist für dieses Repo aus. Einschalten unter Einstellungen → GitHub-Rechte."
        />
      ) : null}
      {opts.isError ? <FormError title={errorText(opts.error)} /> : null}
      {err ? <FormError title={errorText(err)} /> : null}
      {o ? (
        <>
          <Toggle
            label="Deploy-Status"
            hint="Commit-Status homelab/<server> und Deployment pro Deploy"
            checked={o.deployStatus}
            disabled={save.isPending}
            onChange={(v) => set({ deployStatus: v })}
          />
          <Toggle
            label="Meldung als Issue"
            hint="Fehlgeschlagener Deploy oder CRIT eines deployten Containers; schließt sich wieder"
            checked={o.issues}
            disabled={save.isPending}
            onChange={(v) => set({ issues: v })}
          />
          <Toggle
            label="Servernamen verbergen"
            hint="In Issues steht „Ziel 1“ statt des Servernamens"
            checked={o.pseudonymize}
            disabled={save.isPending}
            onChange={(v) => set({ pseudonymize: v })}
          />
          <SelectField
            label="Update-PRs für Images"
            value={o.updates}
            disabled={save.isPending}
            options={(Object.keys(UPDATE_LEVEL_TEXT) as UpdateLevel[]).map((k) => ({
              value: k,
              label: UPDATE_LEVEL_TEXT[k],
            }))}
            onChange={(e) => set({ updates: e.target.value as UpdateLevel })}
          />
          <SelectField
            label="Preview-Server"
            hint="Previews laufen nur im Tailnet, höchstens 7 Tage"
            value={o.previewServerId ?? ''}
            disabled={save.isPending}
            options={[
              { value: '', label: 'keine Previews' },
              ...(servers.data ?? []).map((s) => ({ value: s.id, label: s.name })),
            ]}
            onChange={(e) => set({ previewServerId: e.target.value || null })}
          />
          <Toggle
            label="Preview-Link als PR-Kommentar"
            checked={o.previewComment}
            disabled={save.isPending || o.previewServerId === null}
            onChange={(v) => set({ previewComment: v })}
          />
        </>
      ) : opts.isPending ? (
        <p className="app-empty">Lade Einstellungen …</p>
      ) : null}
    </Tile>
  );
}

function UpdatesTile({ repo }: { repo: RepoSummary }): ReactElement {
  const qc = useQueryClient();
  const now = useNow(60_000);
  const scan = useQuery({
    queryKey: updatesKey(repo.id),
    queryFn: ({ signal }) => fetchUpdates(repo.id, signal),
  });
  const run = useMutation({
    mutationFn: () => scanUpdates(repo.id),
    onSuccess: (s) => qc.setQueryData(updatesKey(repo.id), s),
  });
  const s = scan.data;
  return (
    <Tile
      title="Image-Updates"
      icon="refresh"
      span={2}
      flush
      count={s ? String(s.updates.length) : undefined}
      actions={
        <Button size="sm" icon="refresh" disabled={run.isPending} onClick={() => run.mutate()}>
          Jetzt prüfen
        </Button>
      }
    >
      {scan.isError ? (
        <div className="app-pad">
          <FormError title={errorText(scan.error)} />
        </div>
      ) : null}
      {run.isError ? (
        <div className="app-pad">
          <FormError title={errorText(run.error)} />
        </div>
      ) : null}
      {s ? (
        <>
          <p className="app-text app-pad">
            {s.scannedAt
              ? `Geprüft ${formatAgo(new Date(s.scannedAt), now)}${s.file ? ` (${s.file})` : ''}.`
              : 'Noch nicht geprüft.'}
            {s.note ? ` ${s.note}.` : ''}
          </p>
          {s.updates.map((u) => (
            <div className="hz-row" key={`${u.image}-${u.to}`} data-testid="update-row">
              <div className="hz-row-main">
                <span className="hz-row-name">{u.image}</span>
                <span className="hz-row-sub">
                  {u.from} → {u.to} · {u.kind}
                </span>
              </div>
              <span className="hz-row-meta">
                {u.pull ? `PR #${u.pull}` : u.branch ? 'kein PR (Limit 5)' : 'nur angezeigt'}
              </span>
            </div>
          ))}
        </>
      ) : null}
    </Tile>
  );
}

function PreviewsTile({ repos }: { repos: readonly RepoSummary[] }): ReactElement {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: previewsKey, queryFn: ({ signal }) => fetchPreviews(signal) });
  const remove = useMutation({
    mutationFn: removePreview,
    onSettled: () => void qc.invalidateQueries({ queryKey: previewsKey }),
  });
  const name = (id: string): string => repos.find((r) => r.id === id)?.fullName ?? 'Repo';
  return (
    <Tile title="Previews" icon="globe" span={4} flush count={String(list.data?.length ?? 0)}>
      {list.isError ? (
        <div className="app-pad">
          <FormError title={errorText(list.error)} />
        </div>
      ) : null}
      {remove.isError ? (
        <div className="app-pad">
          <FormError title={errorText(remove.error)} />
        </div>
      ) : null}
      {list.data && list.data.length === 0 ? (
        <p className="app-empty app-pad">
          Keine Previews. Starten unter Pull Requests, sobald ein Preview-Server gewählt ist.
        </p>
      ) : null}
      {list.data?.map((p) => (
        <div className="hz-row" key={p.id} data-testid="preview-row">
          <StatusDot
            status={PREVIEW_STATUS[p.status].status}
            label={PREVIEW_STATUS[p.status].label}
          />
          <div className="hz-row-main">
            <span className="hz-row-name">
              {name(p.repoId)} #{p.pull}
            </span>
            <span className="hz-row-sub">
              <span className="hz-hash">{shortSha(p.sha)}</span> · {p.serverName} · bis{' '}
              {formatWhen(new Date(p.expiresAt))}
              {p.summary ? ` · ${p.summary}` : ''}
            </span>
          </div>
          <div className="hz-row-actions">
            {p.url && p.status === 'running' ? (
              <a className="hz-row-meta" href={p.url} target="_blank" rel="noreferrer noopener">
                Öffnen
              </a>
            ) : null}
            <Button
              size="sm"
              disabled={remove.isPending || p.status === 'deploying'}
              onClick={() => remove.mutate(p.id)}
            >
              Entfernen
            </Button>
          </div>
        </div>
      ))}
    </Tile>
  );
}

function NotifyTile({ repo }: { repo: RepoSummary | null }): ReactElement {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: notifyKey,
    queryFn: ({ signal }) => fetchNotifySettings(signal),
  });
  const [secret, setSecret] = useState<string | null>(null);
  const toggle = useMutation({
    mutationFn: setNotifyEnabled,
    onSuccess: (s) => qc.setQueryData(notifyKey, s),
  });
  const rotate = useMutation({
    mutationFn: rotateNotifySecret,
    onSuccess: (s) => {
      setSecret(s);
      void qc.invalidateQueries({ queryKey: notifyKey });
    },
  });
  const errs = [toggle.error, rotate.error].filter((e) => e && !isApiError(e, 'step_up_required'));
  const s = settings.data;
  return (
    <Tile title="Push aus dem CI" icon="bell" span={4}>
      <p className="app-text">
        Ein Workflow-Schritt auf einem Runner im Tailnet sagt der Zentrale „jetzt abfragen“. Die
        Nachricht ist mit HMAC signiert; die Zentrale vertraut keinem Inhalt und bleibt privat.
      </p>
      {settings.isError ? <FormError title={errorText(settings.error)} /> : null}
      {errs.map((e, i) => (
        <FormError key={i} title={errorText(e)} />
      ))}
      {s ? (
        <>
          <Toggle
            label="Push aus dem CI"
            hint={s.secretSet ? 'Secret ist gesetzt' : 'Noch kein Secret'}
            checked={s.enabled}
            disabled={toggle.isPending}
            onChange={(v) => toggle.mutate(v)}
          />
          <div className="app-actions">
            <Button size="sm" disabled={rotate.isPending} onClick={() => rotate.mutate()}>
              {s.secretSet ? 'Neues Secret erzeugen' : 'Secret erzeugen'}
            </Button>
          </div>
        </>
      ) : null}
      {secret ? (
        <>
          <Alert
            tone="warn"
            title="Das Secret wird nur jetzt angezeigt. Als HZ_NOTIFY_SECRET im Repo unter Settings → Secrets eintragen."
          />
          <CopyBlock label="Secret" text={secret} inline />
        </>
      ) : null}
      {repo ? (
        <CopyBlock
          label={`Workflow-Schritt für ${repo.fullName}`}
          text={notifySnippet(window.location.origin, repo.fullName)}
        />
      ) : null}
    </Tile>
  );
}

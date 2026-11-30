import type { DeployTarget, ReleaseSummary, RepoSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { Badge, Button, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { FormError } from '../../components/FormError.js';
import { useRepos } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo } from '../../lib/format.js';
import { reposKey, shortSha } from '../../lib/github.js';
import { createRelease, deployRelease, fetchReleases, releasesKey } from '../../lib/githubExt.js';
import { useLiveTopic } from '../../lib/live.js';
import { useNow } from '../../lib/useNow.js';
import { GithubNav } from './GithubNav.js';
import { RepoPicker, useRepoParam } from './RepoPicker.js';

/** /github/releases (M25): releases per repo, "Release erstellen" from LIVE, deploy/rollback to a release. */
export function ReleasesPage(): ReactElement {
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
          <ReleasesTile key={repo.id} repo={repo} />
        </>
      ) : null}
    </div>
  );
}

type Pending =
  | { kind: 'create'; target: DeployTarget }
  | { kind: 'deploy'; target: DeployTarget; release: ReleaseSummary };

function ReleasesTile({ repo }: { repo: RepoSummary }): ReactElement {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const now = useNow(60_000);
  const rel = useQuery({
    queryKey: releasesKey(repo.id),
    queryFn: ({ signal }) => fetchReleases(repo.id, signal),
  });
  const [pending, setPending] = useState<Pending | null>(null);
  const act = useMutation({
    mutationFn: async (p: Pending) => {
      if (p.kind === 'create') {
        await createRelease(repo.id, p.target.id);
        return null;
      }
      return deployRelease(p.target.id, p.release.tag);
    },
    onSuccess: (deploy) => {
      setPending(null);
      void qc.invalidateQueries({ queryKey: releasesKey(repo.id) });
      void qc.invalidateQueries({ queryKey: reposKey });
      if (deploy) void navigate(`/github/${repo.id}?deploy=${deploy.id}`);
    },
  });
  const live = repo.targets.filter((t) => t.liveSha);
  return (
    <>
      <Tile
        title="Releases"
        icon="git"
        count={String(rel.data?.releases.length ?? 0)}
        span={4}
        flush
        actions={
          repo.writeEnabled
            ? live.map((t) => (
                <Button
                  key={t.id}
                  size="sm"
                  variant="primary"
                  icon="plus"
                  onClick={() => {
                    act.reset();
                    setPending({ kind: 'create', target: t });
                  }}
                >
                  {live.length > 1 ? `Release von ${t.serverName}` : 'Release erstellen'}
                </Button>
              ))
            : null
        }
      >
        {rel.isError ? (
          <div className="app-pad">
            <FormError title={errorText(rel.error)} />
          </div>
        ) : rel.isPending ? (
          <p className="app-empty app-pad">Lade Releases …</p>
        ) : rel.data.releases.length === 0 ? (
          <p className="app-empty app-pad">
            Noch keine Releases. Das nächste bekommt {rel.data.nextTag}.
          </p>
        ) : (
          rel.data.releases.map((r) => (
            <div className="hz-row" key={r.id} data-testid="release-row">
              <div className="hz-row-main">
                <span className="hz-row-name">{r.tag}</span>
                <span className="hz-row-sub">
                  {r.sha ? <span className="hz-hash">{shortSha(r.sha)}</span> : 'ohne Tag-Commit'} ·{' '}
                  {formatAgo(new Date(r.createdAt), now)}
                  {r.prerelease ? ' · Vorabversion' : ''}
                </span>
              </div>
              <div className="hz-row-actions">
                {repo.targets
                  .filter((t) => r.liveOn.includes(t.id))
                  .map((t) => (
                    <Badge key={t.id} tone="ok">
                      LIVE auf {t.serverName}
                    </Badge>
                  ))}
                {r.sha
                  ? repo.targets
                      .filter((t) => !r.liveOn.includes(t.id))
                      .map((t) => (
                        <Button
                          key={t.id}
                          size="sm"
                          disabled={t.deploying || act.isPending}
                          onClick={() => {
                            act.reset();
                            setPending({ kind: 'deploy', target: t, release: r });
                          }}
                        >
                          Auf {t.serverName} deployen
                        </Button>
                      ))
                  : null}
                <a
                  className="hz-row-meta"
                  href={r.htmlUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  GitHub
                </a>
              </div>
            </div>
          ))
        )}
      </Tile>
      {pending ? (
        <ConfirmDialog
          title={
            pending.kind === 'create'
              ? `Release ${rel.data?.nextTag ?? ''} erstellen?`
              : `${pending.release.tag} auf ${pending.target.serverName} deployen?`
          }
          action={pending.kind === 'create' ? 'Erstellen' : 'Deployen'}
          busy={act.isPending}
          error={act.error}
          onConfirm={() => act.mutate(pending)}
          onClose={() => setPending(null)}
        >
          {pending.kind === 'create'
            ? `Vom LIVE-Commit ${pending.target.liveSha ? shortSha(pending.target.liveSha) : ''} auf ${pending.target.serverName}. Notizen aus den Commits seit dem letzten Release.`
            : 'Schlägt der Deploy fehl, kommt der bisherige LIVE-Stand automatisch zurück.'}
        </ConfirmDialog>
      ) : null}
    </>
  );
}

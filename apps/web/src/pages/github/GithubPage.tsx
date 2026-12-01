import type { GithubSettings } from '@hz/shared';
import { useMemo, type ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { Alert, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { useGithubSettings, useRepos, useServerFilter } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import {
  deployableTargets,
  pollText,
  repoBehind,
  repoOnServer,
  sortRepos,
} from '../../lib/github.js';
import { useLiveTopic } from '../../lib/live.js';
import { ALL_SERVERS } from '../../lib/servers.js';
import { useNow } from '../../lib/useNow.js';
import { GithubNav } from './GithubNav.js';
import { RepoListRow } from './RepoListRow.js';
import { deployErrorText, useDeploy } from './useDeploy.js';
import { GITHUB_SETTINGS_HREF } from '../../lib/github.js';
import { useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

export { GITHUB_SETTINGS_HREF };

/** /github (SPEC 7): one RepoRow per tracked repo, new commits first, live over `github`. */
export function GithubPage(): ReactElement | null {
  const tt = useT(githubDict);
  useLiveTopic('github');
  const settings = useGithubSettings();
  const repos = useRepos();
  const [filter] = useServerFilter();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const deploy = useDeploy((deploys) => {
    const first = deploys[0];
    const repo = repos.data?.find((r) => r.targets.some((t) => t.id === first?.targetId));
    if (first && repo) void navigate(`/github/${repo.id}?deploy=${first.id}`);
  });

  const one = filter !== ALL_SERVERS ? filter : undefined;
  const list = useMemo(() => {
    const all = repos.data ?? [];
    return sortRepos(one ? all.filter((r) => repoOnServer(r, one)) : all);
  }, [repos.data, one]);

  if (settings.isError && !settings.data) return <FormError title={errorText(settings.error)} />;
  if (repos.isError && !repos.data) return <FormError title={errorText(repos.error)} />;
  if (!settings.data || !repos.data) return null;

  if (!settings.data.tokenSet && repos.data.length === 0) return <NoToken />;

  const news = list.filter((r) => repoBehind(r) > 0).length;

  return (
    <div className="hz-grid app-grid">
      <GithubNav />
      <SettingsNote settings={settings.data} />
      <Tile
        title={tt('repos')}
        icon="git"
        count={news ? tt('withNewCommits', { length: list.length, news }) : String(list.length)}
        span={4}
        flush
        footer={<span className="app-foot-text">{pollText(settings.data)}</span>}
      >
        {list.length === 0 ? (
          <p className="app-empty app-pad">
            {one ? (
              tt('noRepoDeploysTo')
            ) : (
              <>
                {tt('noReposYet')} <Link to={GITHUB_SETTINGS_HREF}>{tt('addRepo')}</Link>{' '}
                {tt('inTheSettings')}
              </>
            )}
          </p>
        ) : (
          list.map((r) => (
            <RepoListRow
              key={r.id}
              repo={r}
              now={now}
              deploying={deploy.isPending}
              onDeploy={() => deploy.mutate({ targetIds: deployableTargets(r).map((t) => t.id) })}
              onOpen={() => void navigate(`/github/${r.id}`)}
            />
          ))
        )}
        {deploy.error ? (
          <div className="app-pad">
            <FormError title={deployErrorText(deploy.error)} />
          </div>
        ) : null}
      </Tile>
    </div>
  );
}

/** Empty state without token: one sentence and the way to the settings. */
function NoToken(): ReactElement {
  const tt = useT(githubDict);
  return (
    <Tile title={tt('github')} icon="git" span={4}>
      <p className="app-text">{tt('noGithubTokenStored')}</p>
      <p className="app-text">
        <Link to={GITHUB_SETTINGS_HREF}>{tt('enterTheTokenIn')}</Link>
      </p>
    </Tile>
  );
}

function SettingsNote({ settings }: { settings: GithubSettings }): ReactElement | null {
  const tt = useT(githubDict);
  if (!settings.tokenSet) {
    return (
      <div className="hz-span-4">
        <Alert tone="warn" title={tt('noGithubTokenStored2')}>
          {tt('theReposAreNo')} <Link to={GITHUB_SETTINGS_HREF}>{tt('enterToken')}</Link>
        </Alert>
      </div>
    );
  }
  if (!settings.error) return null;
  return (
    <div className="hz-span-4">
      <Alert tone="warn" title={tt('githubSyncDisrupted', { error: settings.error })}>
        {tt('reposShowTheLast')} <Link to={GITHUB_SETTINGS_HREF}>{tt('settings')}</Link>
      </Alert>
    </div>
  );
}

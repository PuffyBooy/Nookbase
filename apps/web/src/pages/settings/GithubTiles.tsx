import { useT } from '../../i18n/dict.js';
import { tr } from '../../i18n/dict.js';
import { settingsGithubDict } from './i18n-github.js';
import type { GithubSettings, RepoSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Link, useLocation } from 'react-router';
import { Alert, Badge, Button, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { useGithubSettings, useRepos } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatNumber, formatWhen, plural } from '../../lib/format.js';
import {
  addRepo,
  availableKey,
  deleteGithubToken,
  fetchAvailable,
  githubSettingsKey,
  reposKey,
  setGithubToken,
  tokenError,
  type AvailableRepo,
} from '../../lib/github.js';
import { mergeById } from '../../lib/live.js';

/** The user closed the step-up dialog: no error line for that. */
function shownError(err: unknown): string | null {
  if (!err || isApiError(err, 'step_up_required')) return null;
  if (isApiError(err, 'invalid_input')) return tr(settingsGithubDict)('tokenRejected');
  return errorText(err);
}

/**
 * SPEC 13: GitHub token (enter, replace, remove; step-up routes) and "Repo hinzufügen".
 * The token is write-only: the field is cleared after saving and never shown again.
 */
export function GithubTile(): ReactElement {
  const t = useT(settingsGithubDict);
  const qc = useQueryClient();
  const settings = useGithubSettings();
  const repos = useRepos();
  const { hash } = useLocation();
  const anchor = useRef<HTMLDivElement>(null);
  const [token, setToken] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    if (hash === '#github' && settings.data) anchor.current?.scrollIntoView({ block: 'start' });
  }, [hash, settings.data]);

  const save = useMutation({
    mutationFn: (tok: string) => setGithubToken(tok),
    onSuccess: (s) => {
      setToken('');
      qc.setQueryData<GithubSettings>(githubSettingsKey, s);
      void qc.invalidateQueries({ queryKey: availableKey });
      void qc.invalidateQueries({ queryKey: reposKey });
    },
  });
  const remove = useMutation({
    mutationFn: deleteGithubToken,
    onSuccess: () => {
      setRemoving(false);
      void qc.invalidateQueries({ queryKey: githubSettingsKey });
      qc.removeQueries({ queryKey: availableKey });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const err = tokenError(token);
    setFieldError(err);
    if (!err) save.mutate(token.trim());
  }

  const s = settings.data;
  const saveError = shownError(save.error);

  return (
    <div id="github" ref={anchor} className="app-anchor">
      <Tile
        title={t('github')}
        icon="git"
        count={s?.login ?? undefined}
        status={s ? (s.error ? 'warn' : s.tokenSet ? 'ok' : 'off') : undefined}
      >
        {settings.isError && !s ? <FormError title={errorText(settings.error)} /> : null}
        {s ? (
          <>
            <dl className="app-kv">
              <dt>{t('token')}</dt>
              <dd>{s.tokenSet ? t('stored') : t('noToken')}</dd>
              <dt>{t('account')}</dt>
              <dd>{s.login ?? '—'}</dd>
              <dt>{t('sync')}</dt>
              <dd>
                {s.lastPollAt
                  ? `${formatWhen(new Date(s.lastPollAt))} · ${formatAgo(new Date(s.lastPollAt))}`
                  : t('noneYet')}
              </dd>
              <dt>{t('rateLimit')}</dt>
              <dd>
                {s.rateRemaining != null
                  ? t('requestsLeft', { n: formatNumber(s.rateRemaining, 0) })
                  : '—'}
              </dd>
              <dt>{t('repos')}</dt>
              <dd>
                {repos.data ? (
                  <Link to="/github">{plural(repos.data.length, t('repoOne'), t('repoMany'))}</Link>
                ) : (
                  '—'
                )}
              </dd>
            </dl>
            {s.error ? (
              <Alert tone="warn" title={t('syncBroken', { error: s.error })}>
                {t('syncHint')}
              </Alert>
            ) : null}
            <form className="hz-form" onSubmit={submit} noValidate>
              <Field
                label={s.tokenSet ? t('newToken') : t('token')}
                mono
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={token}
                maxLength={255}
                onChange={(e) => {
                  setToken(e.target.value);
                  setFieldError(null);
                }}
                placeholder="github_pat_…"
                hint={t('tokenHint')}
                error={fieldError}
              />
              {saveError ? <FormError title={saveError} /> : null}
              {save.isSuccess && !token ? (
                <Alert tone="ok" title={t('tokenSaved')}>
                  {save.data.login ? t('signedInAs', { login: save.data.login }) : t('firstSync')}
                </Alert>
              ) : null}
              <div className="hz-form-actions">
                {s.tokenSet ? (
                  <Button variant="danger" onClick={() => setRemoving(true)}>
                    {t('removeToken')}
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  variant={s.tokenSet ? 'secondary' : 'primary'}
                  disabled={save.isPending}
                >
                  {s.tokenSet ? t('replaceToken') : t('saveToken')}
                </Button>
                {s.tokenSet ? (
                  <Button variant="primary" icon="plus" onClick={() => setAdding(true)}>
                    {t('addRepo')}
                  </Button>
                ) : null}
              </div>
            </form>
          </>
        ) : settings.isPending ? (
          <p className="app-empty">{t('loadingGithub')}</p>
        ) : null}
      </Tile>
      {removing ? (
        <Dialog open onClose={() => setRemoving(false)} title={t('removeTokenTitle')}>
          <div className="hz-dialog-body">
            <p className="hz-dialog-text">{t('removeTokenText')}</p>
            {shownError(remove.error) ? <FormError title={shownError(remove.error) ?? ''} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={() => setRemoving(false)} data-autofocus="">
                {t('cancel')}
              </Button>
              <Button variant="danger" disabled={remove.isPending} onClick={() => remove.mutate()}>
                {t('remove')}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
      {adding ? <AddRepoDialog onClose={() => setAdding(false)} /> : null}
    </div>
  );
}

const MAX_LIST = 50;

/** "Repo hinzufügen": repos the token can see, from /api/github/available. */
function AddRepoDialog({ onClose }: { onClose: () => void }): ReactElement {
  const t = useT(settingsGithubDict);
  const qc = useQueryClient();
  const [query, setQuery] = useState('');
  const available = useQuery({
    queryKey: availableKey,
    queryFn: ({ signal }) => fetchAvailable(signal),
    staleTime: 60_000,
  });
  const add = useMutation({
    mutationFn: addRepo,
    onSuccess: (repo) => {
      qc.setQueryData<RepoSummary[]>(reposKey, (old) => (old ? mergeById(old, [repo]) : old));
      qc.setQueryData<AvailableRepo[]>(availableKey, (old) =>
        old?.map((r) => (r.fullName === repo.fullName ? { ...r, tracked: true } : r)),
      );
    },
  });
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = available.data ?? [];
    const hits = q ? all.filter((r) => r.fullName.toLowerCase().includes(q)) : all;
    return [...hits].sort(
      (a, b) => Number(a.tracked) - Number(b.tracked) || a.fullName.localeCompare(b.fullName),
    );
  }, [available.data, query]);
  const shown = list.slice(0, MAX_LIST);

  return (
    <Dialog open onClose={onClose} title={t('addRepo')} className="app-dialog-wide hz-dialog-sheet">
      <div className="hz-dialog-body">
        <Field
          label={t('search')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="my-app"
          autoComplete="off"
          spellCheck={false}
          data-autofocus=""
        />
        {available.isError ? <FormError title={errorText(available.error)} /> : null}
        {add.error ? (
          <FormError
            title={isApiError(add.error, 'conflict') ? t('tracked') : errorText(add.error)}
          />
        ) : null}
        <div className="app-pick-list" aria-live="polite">
          {available.isPending ? (
            <p className="app-empty">{t('loadingRepos')}</p>
          ) : shown.length === 0 ? (
            <p className="app-empty">{query ? t('noMatch', { query }) : t('noRepos')}</p>
          ) : (
            shown.map((r) => (
              <div className="hz-row" key={r.fullName} data-testid="available-repo">
                <div className="hz-row-main">
                  <span className="hz-row-name">{r.fullName}</span>
                  <span className="hz-row-sub">{r.private ? t('private') : t('public')}</span>
                </div>
                <div className="hz-row-actions">
                  {r.tracked ? (
                    <Badge tone="ok">{t('trackedBadge')}</Badge>
                  ) : (
                    <Button
                      size="sm"
                      icon="plus"
                      disabled={add.isPending}
                      aria-label={t('addName', { name: r.fullName })}
                      onClick={() => add.mutate(r.fullName)}
                    >
                      {t('add')}
                    </Button>
                  )}
                </div>
              </div>
            ))
          )}
          {list.length > shown.length ? (
            <p className="app-empty">{t('more', { n: list.length - shown.length })}</p>
          ) : null}
        </div>
        <div className="hz-dialog-foot">
          <Button variant="primary" onClick={onClose}>
            {t('done')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

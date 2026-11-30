import type { RepoSummary } from '@hz/shared';
import type { ReactElement } from 'react';
import { useSearchParams } from 'react-router';
import { SelectField } from '../../components/SelectField.js';
import { useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

/** Selected repo from `?repo=` (default: the first tracked repo). */
export function useRepoParam(repos: readonly RepoSummary[] | undefined): {
  repo: RepoSummary | null;
  setRepo: (id: string) => void;
} {
  const [params, setParams] = useSearchParams();
  const id = params.get('repo');
  const repo = repos?.find((r) => r.id === id) ?? repos?.[0] ?? null;
  return {
    repo,
    setRepo: (next) => setParams({ repo: next }, { replace: true }),
  };
}

export function RepoPicker({
  repos,
  value,
  onChange,
}: {
  repos: readonly RepoSummary[];
  value: string;
  onChange: (id: string) => void;
}): ReactElement {
  const t = useT(githubDict);
  return (
    <SelectField
      label={t('repo')}
      value={value}
      options={repos.map((r) => ({ value: r.id, label: r.fullName }))}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

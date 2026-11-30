import type { RepoSummary } from '@hz/shared';
import type { ReactElement } from 'react';
import { useSearchParams } from 'react-router';
import { SelectField } from '../../components/SelectField.js';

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
  return (
    <SelectField
      label="Repo"
      value={value}
      options={repos.map((r) => ({ value: r.id, label: r.fullName }))}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

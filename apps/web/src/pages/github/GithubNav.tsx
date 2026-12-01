import type { ReactElement } from 'react';
import { Link, useLocation } from 'react-router';
import { tr, useT } from '../../i18n/dict.js';
import { githubDict } from './i18n.js';

const t = tr(githubDict);

/** Areas of the GitHub page (M25). */
export const GITHUB_AREAS: readonly { to: string; label: string }[] = [
  {
    to: '/github',
    get label() {
      return t('repos');
    },
  },
  {
    to: '/github/pulls',
    get label() {
      return t('pullRequests');
    },
  },
  {
    to: '/github/actions',
    get label() {
      return t('actions');
    },
  },
  {
    to: '/github/releases',
    get label() {
      return t('releases');
    },
  },
  {
    to: '/github/automation',
    get label() {
      return t('automation');
    },
  },
];

/** Same look as the container areas; the current area is marked with aria-current. */
export function GithubNav(): ReactElement {
  const t = useT(githubDict);
  const { pathname } = useLocation();
  return (
    <nav className="app-settings-nav hz-span-4" aria-label={t('githubSections')}>
      {GITHUB_AREAS.map((a) => (
        <Link
          key={a.to}
          to={a.to}
          className="app-settings-link"
          aria-current={pathname.replace(/\/$/, '') === a.to ? 'page' : undefined}
        >
          {a.label}
        </Link>
      ))}
    </nav>
  );
}

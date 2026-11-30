import type { ReactElement } from 'react';
import { Link, useLocation } from 'react-router';

/** Areas of the GitHub page (M25). */
export const GITHUB_AREAS: readonly { to: string; label: string }[] = [
  { to: '/github', label: 'Repos' },
  { to: '/github/pulls', label: 'Pull Requests' },
  { to: '/github/actions', label: 'Actions' },
  { to: '/github/releases', label: 'Releases' },
  { to: '/github/automation', label: 'Automatik' },
];

/** Same look as the container areas; the current area is marked with aria-current. */
export function GithubNav(): ReactElement {
  const { pathname } = useLocation();
  return (
    <nav className="app-settings-nav hz-span-4" aria-label="Bereiche von GitHub">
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

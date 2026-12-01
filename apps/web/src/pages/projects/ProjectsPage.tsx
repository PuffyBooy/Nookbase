import { useQuery } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Button, ServiceRow, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { plural } from '../../lib/format.js';
import {
  fetchProjects,
  kindText,
  projectStatus,
  projectStatusText,
  projectsKey,
  shortSha,
  sortProjects,
  type Project,
} from '../../lib/projects.js';
import { AddProjectDialog } from './AddProjectDialog.js';
import { useT } from '../../i18n/dict.js';
import { projectsDict } from './i18n.js';

export function useProjects() {
  return useQuery({
    queryKey: projectsKey,
    queryFn: ({ signal }) => fetchProjects(signal),
    refetchInterval: (q) =>
      q.state.data?.some((p) => p.status === 'deploying' || p.status === 'removing')
        ? 3_000
        : 30_000,
  });
}

/** /projects "Projekte" (M28, module projects): list with status, "Projekt hinzufügen". */
export function ProjectsPage(): ReactElement {
  const t = useT(projectsDict);
  const projects = useProjects();
  const servers = useServers();
  const [adding, setAdding] = useState(false);
  const list = sortProjects(projects.data ?? []);
  const bad = list.filter((p) => ['crit', 'warn'].includes(projectStatus(p))).length;
  return (
    <div className="hz-grid app-grid">
      {projects.error && !projects.data ? <FormError title={errorText(projects.error)} /> : null}
      <Tile
        title={t('projects')}
        icon="git"
        count={
          bad ? `${list.length} · ${plural(bad, t('problem'), t('problems'))}` : String(list.length)
        }
        span={4}
        flush
        actions={
          <Button size="sm" variant="primary" icon="plus" onClick={() => setAdding(true)}>
            {t('addProject')}
          </Button>
        }
        footer={<span className="app-foot-text">{t('storedUnderOptHomelab')}</span>}
      >
        {projects.data && list.length === 0 ? (
          <p className="app-empty app-pad">{t('noProjectYetPaste')}</p>
        ) : (
          list.map((p) => <ProjectRow key={p.id} project={p} />)
        )}
      </Tile>
      {adding ? (
        <AddProjectDialog servers={servers.data ?? []} onClose={() => setAdding(false)} />
      ) : null}
    </div>
  );
}

function ProjectRow({ project: p }: { project: Project }): ReactElement {
  const t = useT(projectsDict);
  const host = [
    p.serverName,
    kindText(p.config),
    p.liveSha ? shortSha(p.liveSha) : t('noRevision'),
    p.config.domain ? p.config.domain.name : t('tailnetOnly'),
  ].join(' · ');
  return (
    <ServiceRow
      name={p.name}
      host={host}
      status={projectStatus(p)}
      meta={projectStatusText(p)}
      actions={
        <Link className="hz-btn hz-btn-ghost hz-btn-sm" to={`/projects/${p.id}`}>
          <span>{t('details')}</span>
        </Link>
      }
    />
  );
}

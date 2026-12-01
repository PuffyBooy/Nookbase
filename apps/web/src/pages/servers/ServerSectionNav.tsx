import { useEffect, type ReactElement } from 'react';
import { useLocation } from 'react-router';
import { tr, useT } from '../../i18n/dict.js';
import { serverToolsDict } from './i18n.js';

type SectionKey =
  | 'secOverview'
  | 'secHistory'
  | 'secStorage'
  | 'secServices'
  | 'secProcesses'
  | 'secUpdates'
  | 'secActions';

const section = (id: string, key: SectionKey): { id: string; label: string } => ({
  id,
  get label() {
    return tr(serverToolsDict)(key);
  },
});

/** Anchors of the server detail (ROADMAP M16). The ids sit on the tiles' wrappers. */
export const SERVER_SECTIONS: readonly { id: string; label: string }[] = [
  section('ueberblick', 'secOverview'),
  section('verlauf', 'secHistory'),
  section('speicher', 'secStorage'),
  section('dienste', 'secServices'),
  section('prozesse', 'secProcesses'),
  section('updates', 'secUpdates'),
  section('aktionen', 'secActions'),
];

/** Same look as the settings section links; plain anchors, so keyboard and history work. */
export function ServerSectionNav(): ReactElement {
  const t = useT(serverToolsDict);
  const { hash } = useLocation();
  // Links from elsewhere (Settings → Updates opens #updates) land on the section.
  useEffect(() => {
    const id = decodeURIComponent(hash.slice(1));
    if (SERVER_SECTIONS.some((s) => s.id === id)) {
      document.getElementById(id)?.scrollIntoView({ block: 'start' });
    }
  }, [hash]);
  return (
    <nav id="ueberblick" className="app-settings-nav app-anchor" aria-label={t('sectionsNav')}>
      {SERVER_SECTIONS.map((s) => (
        <a key={s.id} href={`#${s.id}`} className="app-settings-link">
          {s.label}
        </a>
      ))}
    </nav>
  );
}

import type { ModuleId } from '@hz/shared';
import type { ReactElement, ReactNode } from 'react';
import { Link } from 'react-router';
import { Tile } from '@hz/ui';
import { anyModuleOn, MODULE_ICON, moduleLabels, modulePage } from '../lib/modules.js';
import { common } from '../i18n/common.js';
import { useT } from '../i18n/dict.js';
import { useModules } from '../lib/useModules.js';

type ModuleRef = ModuleId | readonly ModuleId[];

const asList = (m: ModuleRef): readonly ModuleId[] => (typeof m === 'string' ? [m] : m);

/**
 * Renders the page only while its module is on (or, for a list, at least one of them);
 * otherwise a short note with the way back on.
 */
export function ModuleGate({
  module,
  children,
}: {
  module: ModuleRef;
  children: ReactNode;
}): ReactElement {
  const modules = useModules();
  if (anyModuleOn(modules, asList(module))) return <>{children}</>;
  return <ModuleOff module={module} />;
}

export function ModuleOff({
  module,
  title,
}: {
  module: ModuleRef;
  /** Tile title; defaults to the page of the module. */
  title?: string | undefined;
}): ReactElement {
  const list = asList(module);
  const first = list[0] ?? 'games';
  const t = useT(common);
  const verb = t(list.length > 1 ? 'moduleOffVerbMany' : 'moduleOffVerbOne');
  return (
    <Tile title={title ?? modulePage(first)} icon={MODULE_ICON[first]}>
      <div className="app-empty-block" data-testid="module-off">
        <p className="app-empty">{t('moduleOff', { names: moduleLabels(list), verb })}</p>
        <div>
          <Link className="hz-btn hz-btn-secondary hz-btn-sm" to="/settings#module">
            <span>{t('moduleOffLink')}</span>
          </Link>
        </div>
      </div>
    </Tile>
  );
}

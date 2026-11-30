import { useT } from '../../i18n/dict.js';
import { settingsBackupDict } from './i18n-backup.js';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Tile } from '@hz/ui';
import { useChecks } from '../../lib/data.js';
import { plural } from '../../lib/format.js';

/** Settings → Checks (SPEC 8/13). Checks are managed on the Websites page. */
export function ChecksSettingsTile(): ReactElement {
  const t = useT(settingsBackupDict);
  const checks = useChecks();
  const list = checks.data ?? [];
  const paused = list.filter((c) => !c.def.enabled).length;
  return (
    <Tile title={t('checksTitle')} icon="globe" count={checks.data ? list.length : undefined}>
      <p className="app-text">
        {checks.data
          ? t('checksLine', {
              checks: plural(list.length, t('checkOne'), t('checkMany')),
              paused: paused ? t('pausedPart', { n: paused }) : '',
            })
          : t('loadingChecks')}
      </p>
      <p className="app-text">
        <Link to="/websites">{t('manageChecks')}</Link>
      </p>
    </Tile>
  );
}

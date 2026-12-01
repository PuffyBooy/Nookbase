import type { ServerSummary } from '@hz/shared';
import { useMemo, type ReactElement, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { Button, ServerList, Tile } from '@hz/ui';
import { sortServers, toServerInfo } from '../../lib/servers.js';
import { useOpenEnroll } from './enroll.js';
import { formatNumber } from '../../lib/format.js';
import { useT } from '../../i18n/dict.js';
import { serversDict } from './i18n.js';

/** "Server hinzufügen" as primary button; the dialog lives in the shell (enroll.tsx). */
export function AddServerButton({
  variant = 'primary',
  size,
}: {
  variant?: 'primary' | 'secondary';
  size?: 'sm' | 'md';
}): ReactElement {
  const t = useT(serversDict);
  const open = useOpenEnroll();
  return (
    <Button variant={variant} size={size} icon="plus" onClick={open}>
      {t('add')}
    </Button>
  );
}

/** Empty state: no server yet. */
export function NoServers(): ReactElement {
  const t = useT(serversDict);
  return (
    <Tile title={t('tileTitle')} icon="server" count="0">
      <div className="app-empty-block">
        <p className="app-empty">{t('none')}</p>
        <div>
          <AddServerButton />
        </div>
      </div>
    </Tile>
  );
}

export interface ServerListTileProps {
  servers: ServerSummary[];
  active?: string | undefined;
  actions?: ReactNode;
}

/** ServerList over the full width, problems first (SPEC 5.1). */
export function ServerListTile({ servers, active, actions }: ServerListTileProps): ReactElement {
  const t = useT(serversDict);
  const navigate = useNavigate();
  const rows = useMemo(() => sortServers(servers).map(toServerInfo), [servers]);
  const bad = servers.filter((s) => s.status === 'crit' || s.status === 'warn').length;
  return (
    <Tile
      title={t('tileTitle')}
      icon="server"
      count={
        bad
          ? t('withProblem', { n: formatNumber(servers.length, 0), bad: formatNumber(bad, 0) })
          : String(servers.length)
      }
      flush
      actions={actions}
    >
      <div className="app-scroll-x">
        <ServerList
          servers={rows}
          active={active}
          onSelect={(id) => void navigate(`/servers/${id}`)}
        />
      </div>
    </Tile>
  );
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Tile } from '@hz/ui';
import { fetchShareSetup, shareSetupKey } from '../../lib/friends.js';
import { ShareServers } from '../settings/FriendAccessTile.js';
import { useT } from '../../i18n/dict.js';
import { shareServersDict } from '../settings/i18n-friends.js';

/**
 * Server page (2026-11-30): may this server carry the friends gateway? One button with
 * the code instead of install-agent.sh --share. Only with the module games (the
 * share setup lives there); the rest of the setup stays under Einstellungen.
 */
export function ShareAllowTile({ serverId }: { serverId: string }): ReactElement | null {
  const ss = useT(shareServersDict);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: shareSetupKey,
    queryFn: ({ signal }) => fetchShareSetup(signal),
  });
  const own = q.data?.candidates.filter((c) => c.serverId === serverId) ?? [];
  if (!q.data || own.length === 0) return null;
  return (
    <Tile title={ss('tileTitle')} icon="users" span={2}>
      <div className="app-stack">
        <p className="app-text">
          {ss('tileBefore')} <Link to="/settings#freunde-zugang">{ss('tileLink')}</Link>.
        </p>
        <ShareServers
          view={{ ...q.data, candidates: own }}
          onChanged={() => void qc.invalidateQueries({ queryKey: shareSetupKey })}
        />
      </div>
    </Tile>
  );
}

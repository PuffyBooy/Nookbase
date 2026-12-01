import { useMemo, type ReactElement } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { useGames, useServerFilter } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { FRIENDS_HREF } from '../../lib/friends.js';
import { sortGames } from '../../lib/games.js';
import { useLiveTopic } from '../../lib/live.js';
import { ALL_SERVERS } from '../../lib/servers.js';
import { GameTile } from './GameTile.js';
import { GameCover } from '../../components/GameCover.js';
import { useT } from '../../i18n/dict.js';
import { gameUiDict } from './i18n.js';

export const NEW_GAME_HREF = '/games/new';

/** /games (SPEC 6.3): one GameServer tile per game, problems first, live over `games`. */
export function GamesPage(): ReactElement | null {
  const t = useT(gameUiDict);
  useLiveTopic('games');
  const games = useGames();
  const [filter] = useServerFilter();
  const navigate = useNavigate();
  const one = filter !== ALL_SERVERS ? filter : undefined;

  const list = useMemo(() => {
    const all = games.data ?? [];
    return sortGames(one ? all.filter((g) => g.serverId === one) : all);
  }, [games.data, one]);

  if (games.isError && !games.data) return <FormError title={errorText(games.error)} />;
  if (!games.data) return null;

  const create = (
    <Button
      variant="primary"
      icon="plus"
      onClick={() =>
        void navigate(one ? `${NEW_GAME_HREF}?server=${encodeURIComponent(one)}` : NEW_GAME_HREF)
      }
    >
      {t('newGame')}
    </Button>
  );

  if (list.length === 0) {
    return (
      <Tile title={t('title')} icon="gamepad" span={4}>
        <p className="app-text">{one ? t('noneOnServer') : t('noneYet')}</p>
        <div className="hz-form-actions">{create}</div>
      </Tile>
    );
  }

  return (
    <>
      <div className="app-toolbar">
        <Button icon="users" onClick={() => void navigate(FRIENDS_HREF)}>
          {t('friends')}
        </Button>
        {create}
      </div>
      <div className="hz-grid app-grid">
        {list.map((g) => (
          <div key={g.id} className="hz-span-2 app-game app-game-store">
            <Link
              to={`/games/${g.id}`}
              className="app-game-cover-link"
              tabIndex={-1}
              aria-hidden={true}
            >
              <GameCover id={g.templateId} className="app-game-cover" />
            </Link>
            <GameTile game={g} onConsole={() => void navigate(`/games/${g.id}#konsole`)} />
            <Link className="app-more" to={`/games/${g.id}`}>
              {t('moreLink', { name: g.name })}
            </Link>
          </div>
        ))}
      </div>
    </>
  );
}

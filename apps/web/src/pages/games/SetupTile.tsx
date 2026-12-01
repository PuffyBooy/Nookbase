import type { GameSummary } from '@hz/shared';
import { useMemo, type ReactElement } from 'react';
import { Alert, Button, StatusDot, Terminal, Tile } from '@hz/ui';
import { lastError, progressLines, setupState, type GameEvent } from '../../lib/games.js';
import { useTerminalFollow } from './useTerminalFollow.js';
import { useT } from '../../i18n/dict.js';
import { gameTabsDict } from './i18n.js';

/**
 * Setup progress (SPEC 6.2 step 3) from topic `game:<id>`: pull image, create world,
 * "bereit". Also shows backup progress, which uses the same events.
 */
export function SetupTile({
  game,
  events,
  onClose,
}: {
  game: GameSummary;
  events: readonly GameEvent[];
  onClose: () => void;
}): ReactElement {
  const t = useT(gameTabsDict);
  const lines = useMemo(() => progressLines(events), [events]);
  const state = setupState(events);
  const wrap = useTerminalFollow(lines, t('setupProgress'));
  const running = state === 'running' || (state === 'none' && game.status === 'busy');
  const err = lastError(events);

  return (
    <Tile
      title={t('setupTitle', { name: game.name })}
      icon="terminal"
      span={4}
      actions={
        <>
          <StatusDot
            status={state === 'ready' ? 'ok' : state === 'error' ? 'crit' : 'busy'}
            label={
              state === 'ready' ? t('ready') : state === 'error' ? t('error') : game.statusText
            }
          />
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t('close')}
          </Button>
        </>
      }
    >
      {state === 'ready' ? (
        <Alert tone="ok" title={t('isReady', { name: game.name })}>
          {t('readyText', { address: game.address })}
        </Alert>
      ) : null}
      {state === 'error' ? (
        <Alert tone="crit" title={t('setupFailed', { name: game.name })}>
          {t('setupFailedText', { reason: err ?? t('reasonAbove') })}
        </Alert>
      ) : null}
      <div className="app-term" ref={wrap}>
        <div className="app-term-scope" data-theme="dark">
          <Terminal
            title={`setup ${game.name}`}
            host={game.serverName}
            lines={lines.length ? lines : [{ text: t('waitAgent'), kind: 'dim' }]}
            height="min(32vh, 280px)"
            cursor={running}
          />
        </div>
      </div>
    </Tile>
  );
}

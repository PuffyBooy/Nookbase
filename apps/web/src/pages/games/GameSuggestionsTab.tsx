import type { GameSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Button, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { installMod, modsKey } from '../../lib/gameFeatures.js';
import {
  actionConfirmText,
  actionLabel,
  fetchGameSuggestions,
  gameSettingsKey,
  gameSuggestionsKey,
  patchGame,
  saveGameSettings,
  SKIPPED_RULE_TEXT,
  type GameSuggestion,
} from '../../lib/gameSettings.js';
import { gamesKey } from '../../lib/games.js';
import { mergeById } from '../../lib/live.js';
import { gameErrorText } from './useGameAction.js';

type Action = NonNullable<GameSuggestion['action']>;

const ORDER: Record<GameSuggestion['severity'], number> = { crit: 0, warn: 1, info: 2 };

/**
 * M24 tab "Vorschläge": stage-1 rules (no AI). Each suggestion shows why and the
 * numbers behind it; "Anwenden" asks first and then calls the same route as by
 * hand (RAM, sleep, mod install, setting). A move opens the migration dialog.
 */
export function GameSuggestionsTab({
  game,
  onMove,
}: {
  game: GameSummary;
  onMove: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: gameSuggestionsKey(game.id),
    queryFn: ({ signal }) => fetchGameSuggestions(game.id, signal),
  });
  const [pending, setPending] = useState<GameSuggestion | null>(null);
  const apply = useMutation({
    mutationFn: async (a: Action): Promise<void> => {
      switch (a.kind) {
        case 'game.setRam': {
          const g = await patchGame(a.gameId, { values: { MEMORY: a.memory } });
          qc.setQueryData<GameSummary[]>(gamesKey, (old) => (old ? mergeById(old, [g]) : old));
          return;
        }
        case 'game.setSleep': {
          const g = await patchGame(a.gameId, { autoStopMinutes: a.autoStopMinutes });
          qc.setQueryData<GameSummary[]>(gamesKey, (old) => (old ? mergeById(old, [g]) : old));
          return;
        }
        case 'game.installMod':
          await installMod(a.gameId, a.projectId);
          await qc.invalidateQueries({ queryKey: modsKey(a.gameId) });
          return;
        case 'game.setSetting':
          await saveGameSettings(a.gameId, { [a.key]: a.value });
          await qc.invalidateQueries({ queryKey: gameSettingsKey(a.gameId) });
          return;
        case 'game.move':
          return;
      }
    },
    onSuccess: () => {
      setPending(null);
      void qc.invalidateQueries({ queryKey: gameSuggestionsKey(game.id) });
    },
  });

  const list = [...(q.data?.suggestions ?? [])].sort(
    (a, b) => ORDER[a.severity] - ORDER[b.severity],
  );
  const skipped = q.data?.skipped ?? [];

  return (
    <div className="hz-grid app-grid">
      <Tile title="Vorschläge" icon="check" span={4} count={q.data ? list.length : undefined}>
        {q.isError && !q.data ? <FormError title={errorText(q.error)} /> : null}
        {q.data && list.length === 0 ? (
          <p className="app-empty">
            Keine Vorschläge. {game.name} läuft so, wie die Zahlen es erwarten lassen.
          </p>
        ) : null}
        {list.length > 0 ? (
          <ul className="app-alert-list">
            {list.map((s) => (
              <li key={s.id}>
                <Alert
                  tone={s.severity}
                  title={s.title}
                  action={
                    s.action ? (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={apply.isPending || game.status === 'busy'}
                        onClick={() => {
                          apply.reset();
                          if (s.action?.kind === 'game.move') onMove();
                          else setPending(s);
                        }}
                      >
                        Anwenden
                      </Button>
                    ) : undefined
                  }
                >
                  <p className="app-text">{s.why}</p>
                  {s.evidence.length > 0 ? (
                    <ul className="app-evidence">
                      {s.evidence.map((e) => (
                        <li key={e}>{e}</li>
                      ))}
                    </ul>
                  ) : null}
                </Alert>
              </li>
            ))}
          </ul>
        ) : null}
        {skipped.length > 0 ? (
          <p className="app-text app-suggest-skipped">
            Noch nicht geprüft:{' '}
            {skipped.map((x) => `${SKIPPED_RULE_TEXT[x.rule]} (${x.reason})`).join(' · ')}
          </p>
        ) : null}
      </Tile>
      {pending?.action ? (
        <ConfirmDialog
          title={`${actionLabel(pending.action)}?`}
          action="Anwenden"
          busy={apply.isPending}
          error={apply.error}
          errorTextOf={gameErrorText}
          onConfirm={() => pending.action && apply.mutate(pending.action)}
          onClose={() => setPending(null)}
        >
          {actionConfirmText(pending.action)}
        </ConfirmDialog>
      ) : null}
    </div>
  );
}

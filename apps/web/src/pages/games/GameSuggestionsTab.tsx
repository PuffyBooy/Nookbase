import type { GameSummary } from '@hz/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatNumber } from '../../lib/format.js';
import {
  fetchGameSuggestions,
  gameSuggestionsKey,
  SKIPPED_RULE_TEXT,
} from '../../lib/gameSettings.js';
import { SuggestionRow } from '../suggestions/SuggestionRow.js';
import { useT } from '../../i18n/dict.js';
import { gameTabsDict } from './i18n.js';

/**
 * M24 tab "Vorschläge": the open suggestions of this game (stage-1 rules, and the
 * AI's when the module is on). They are the same suggestions as on /suggestions:
 * "Anwenden" shows the diff first and runs the same route as by hand (step-up
 * for a move or the whitelist), "Später" and "Ausblenden" work everywhere.
 */
export function GameSuggestionsTab({ game }: { game: GameSummary }): ReactElement {
  const t = useT(gameTabsDict);
  const q = useQuery({
    queryKey: gameSuggestionsKey(game.id),
    queryFn: ({ signal }) => fetchGameSuggestions(game.id, signal),
  });
  const all = q.data?.suggestions ?? [];
  const list = all.filter((s) => s.state === 'open');
  const hidden = all.length - list.length;
  const skipped = q.data?.skipped ?? [];

  return (
    <div className="hz-grid app-grid">
      <Tile title={t('suggestions')} icon="check" span={4} count={q.data ? list.length : undefined}>
        {q.isError && !q.data ? <FormError title={errorText(q.error)} /> : null}
        {q.data && list.length === 0 ? (
          <p className="app-empty">{t('noSuggestions', { name: game.name })}</p>
        ) : null}
        {list.length > 0 ? (
          <div className="app-stack">
            {list.map((s) => (
              <SuggestionRow key={s.id} s={s} />
            ))}
          </div>
        ) : null}
        {hidden > 0 ? (
          <p className="app-steps">
            {t('hiddenBefore', { n: formatNumber(hidden, 0) })}{' '}
            <Link to="/suggestions">{t('hiddenLink')}</Link>.
          </p>
        ) : null}
        {skipped.length > 0 ? (
          <p className="app-text app-suggest-skipped">
            {t('notChecked', {
              list: skipped.map((x) => `${SKIPPED_RULE_TEXT[x.rule]} (${x.reason})`).join(' · '),
            })}
          </p>
        ) : null}
      </Tile>
    </div>
  );
}

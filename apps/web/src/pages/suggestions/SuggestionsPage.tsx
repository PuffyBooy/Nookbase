import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, Tile, Toggle } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatAgo, formatNumber, plural, retryMinutes } from '../../lib/format.js';
import {
  analyzeAi,
  countsLine,
  fetchSuggestions,
  groupByArea,
  refreshSuggestions,
  suggestionsKey,
  worstStatus,
} from '../../lib/suggestions.js';
import { useModules } from '../../lib/useModules.js';
import { SuggestionRow } from './SuggestionRow.js';
import { tr, useT } from '../../i18n/dict.js';
import { suggestionsDict } from './i18n.js';

export function aiErrorText(err: unknown): string {
  if (isApiError(err, 'rate_limited')) {
    return tr(suggestionsDict)('rateLimited', { min: retryMinutes(err.retryAfter) });
  }
  return errorText(err);
}

/**
 * Vorschläge (M24). Stage 1 runs on fixed rules and needs no key; the AI (module `ai`)
 * only adds an optional "KI-Analyse" and the question page.
 */
export function SuggestionsPage(): ReactElement {
  const t = useT(suggestionsDict);
  const qc = useQueryClient();
  const modules = useModules();
  const aiOn = modules.ai;
  const [showHidden, setShowHidden] = useState(false);
  const list = useQuery({
    queryKey: suggestionsKey(undefined, showHidden),
    queryFn: ({ signal }) => fetchSuggestions({ all: showHidden }, signal),
  });
  const refresh = useMutation({
    mutationFn: refreshSuggestions,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suggestions'] }),
  });
  const analyze = useMutation({
    mutationFn: analyzeAi,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['suggestions'] });
      void qc.invalidateQueries({ queryKey: ['ai'] });
    },
  });

  const data = list.data;
  return (
    <div className="hz-grid app-grid">
      <Tile
        title={t('title')}
        icon="check"
        span={4}
        status={data ? worstStatus(data.counts) : undefined}
        statusLabel={data ? countsLine(data.counts) : undefined}
        actions={
          <Button size="sm" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
            {refresh.isPending ? t('checking') : t('checkAgain')}
          </Button>
        }
      >
        <div className="app-stack">
          <p className="app-text">{t('intro')}</p>
          {data ? (
            <p className="app-steps">
              {data.evaluatedAt
                ? t('lastChecked', { ago: formatAgo(new Date(data.evaluatedAt)) })
                : t('notChecked')}
              {data.hidden ? t('hiddenCount', { n: formatNumber(data.hidden, 0) }) : ''}
            </p>
          ) : null}
          {aiOn ? (
            <div className="app-actions">
              <Button size="sm" onClick={() => analyze.mutate()} disabled={analyze.isPending}>
                {analyze.isPending ? t('thinking') : t('aiAnalysis')}
              </Button>
              <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/suggestions/ask">
                {t('askTitle')}
              </Link>
            </div>
          ) : (
            <p className="app-text">{t('aiOff')}</p>
          )}
          {analyze.data ? (
            <Alert
              tone="info"
              title={
                analyze.data.cached
                  ? t('aiCached')
                  : t('aiResult', {
                      n: plural(
                        analyze.data.suggestions.length,
                        t('suggestionOne'),
                        t('suggestionMany'),
                      ),
                    })
              }
            >
              {analyze.data.summary}
              {analyze.data.discarded
                ? t('aiDiscarded', {
                    n: plural(analyze.data.discarded, t('suggestionOne'), t('suggestionMany')),
                  })
                : ''}
            </Alert>
          ) : null}
          {analyze.error ? <FormError title={aiErrorText(analyze.error)} /> : null}
          {refresh.error ? <FormError title={errorText(refresh.error)} /> : null}
          <Toggle
            label={t('showHidden')}
            hint={t('showHiddenHint')}
            checked={showHidden}
            onChange={setShowHidden}
          />
        </div>
      </Tile>

      {list.isError && !data ? (
        <Tile title={t('title')} span={4}>
          <FormError title={errorText(list.error)} />
        </Tile>
      ) : !data ? (
        <Tile span={4}>
          <p className="app-empty" role="status">
            {t('loading')}
          </p>
        </Tile>
      ) : data.suggestions.length === 0 ? (
        <Tile span={4}>
          <p className="app-empty">{t('noneOpen')}</p>
        </Tile>
      ) : (
        groupByArea(data.suggestions).map((g) => (
          <Tile key={g.area} title={g.label} span={4} count={formatNumber(g.items.length, 0)} flush>
            {g.items.map((s) => (
              <SuggestionRow key={s.id} s={s} />
            ))}
          </Tile>
        ))
      )}
    </div>
  );
}

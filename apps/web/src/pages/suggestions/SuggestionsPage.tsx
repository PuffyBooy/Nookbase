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

export function aiErrorText(err: unknown): string {
  if (isApiError(err, 'rate_limited')) {
    return `Höchstens 30 KI-Anfragen pro Stunde. Wieder möglich in ${retryMinutes(err.retryAfter)} Min.`;
  }
  return errorText(err);
}

/**
 * Vorschläge (M24). Stage 1 runs on fixed rules and needs no key; the AI (module `ai`)
 * only adds an optional "KI-Analyse" and the question page.
 */
export function SuggestionsPage(): ReactElement {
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
        title="Vorschläge"
        icon="check"
        span={4}
        status={data ? worstStatus(data.counts) : undefined}
        statusLabel={data ? countsLine(data.counts) : undefined}
        actions={
          <Button size="sm" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
            {refresh.isPending ? 'Prüft …' : 'Neu prüfen'}
          </Button>
        }
      >
        <div className="app-stack">
          <p className="app-text">
            Feste Regeln prüfen nach jeder Meldung der Server Speicher, Docker, Sicherheit und
            Gameserver. Nichts passiert ohne „Anwenden“, und jede Aktion zeigt vorher, was sich
            ändert.
          </p>
          {data ? (
            <p className="app-steps">
              {data.evaluatedAt
                ? `Zuletzt geprüft ${formatAgo(new Date(data.evaluatedAt))}`
                : 'Noch nicht geprüft'}
              {data.hidden ? ` · ${formatNumber(data.hidden, 0)} ausgeblendet` : ''}
            </p>
          ) : null}
          {aiOn ? (
            <div className="app-actions">
              <Button size="sm" onClick={() => analyze.mutate()} disabled={analyze.isPending}>
                {analyze.isPending ? 'KI denkt …' : 'KI-Analyse'}
              </Button>
              <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/suggestions/ask">
                Frag die Zentrale
              </Link>
            </div>
          ) : (
            <p className="app-text">
              Optional: Mit dem Modul „KI-Vorschläge“ (Einstellungen → Module) sortiert und erklärt
              ein Sprachmodell die Vorschläge.
            </p>
          )}
          {analyze.data ? (
            <Alert
              tone="info"
              title={
                analyze.data.cached
                  ? 'KI-Analyse aus dem Zwischenspeicher (gleicher Stand, keine Kosten).'
                  : `KI-Analyse: ${plural(analyze.data.suggestions.length, 'Vorschlag', 'Vorschläge')}.`
              }
            >
              {analyze.data.summary}
              {analyze.data.discarded
                ? ` ${plural(analyze.data.discarded, 'Vorschlag', 'Vorschläge')} verworfen (Aktion nicht erlaubt).`
                : ''}
            </Alert>
          ) : null}
          {analyze.error ? <FormError title={aiErrorText(analyze.error)} /> : null}
          {refresh.error ? <FormError title={errorText(refresh.error)} /> : null}
          <Toggle
            label="Ausgeblendete zeigen"
            hint="Auch „Später“ und „Ausblenden“"
            checked={showHidden}
            onChange={setShowHidden}
          />
        </div>
      </Tile>

      {list.isError && !data ? (
        <Tile title="Vorschläge" span={4}>
          <FormError title={errorText(list.error)} />
        </Tile>
      ) : !data ? (
        <Tile span={4}>
          <p className="app-empty" role="status">
            Lade Vorschläge …
          </p>
        </Tile>
      ) : data.suggestions.length === 0 ? (
        <Tile span={4}>
          <p className="app-empty">Keine offenen Vorschläge. Alles im grünen Bereich.</p>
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

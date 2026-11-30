import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatNumber } from '../../lib/format.js';
import {
  countsLine,
  fetchSuggestions,
  suggestionsKey,
  worstStatus,
} from '../../lib/suggestions.js';
import { SuggestionRow } from './SuggestionRow.js';

/** Server detail: the open suggestions of this server (M24). */
export function ServerSuggestionsTile({ serverId }: { serverId: string }): ReactElement {
  const list = useQuery({
    queryKey: suggestionsKey(serverId),
    queryFn: ({ signal }) => fetchSuggestions({ serverId }, signal),
  });
  const data = list.data;
  return (
    <Tile
      title="Vorschläge"
      icon="check"
      span={4}
      count={data ? formatNumber(data.suggestions.length, 0) : undefined}
      status={data ? worstStatus(data.counts) : undefined}
      statusLabel={data ? countsLine(data.counts) : undefined}
      actions={
        <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/suggestions">
          Alle Vorschläge
        </Link>
      }
      flush
    >
      {list.isError && !data ? (
        <div className="app-pad">
          <FormError title={errorText(list.error)} />
        </div>
      ) : !data ? (
        <p className="app-empty app-pad" role="status">
          Lade Vorschläge …
        </p>
      ) : data.suggestions.length === 0 ? (
        <p className="app-empty app-pad">Keine offenen Vorschläge für diesen Server.</p>
      ) : (
        data.suggestions.map((s) => <SuggestionRow key={s.id} s={s} />)
      )}
    </Tile>
  );
}

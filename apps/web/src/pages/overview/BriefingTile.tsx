import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Button, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import {
  BRIEFING_REFRESH_MS,
  briefingAction,
  briefingCollapsed,
  briefingStatusLabel,
  briefingKey,
  fetchBriefing,
  markBriefingRead,
  sortByTone,
  type BriefingItem,
  type BriefingResponse,
  type BriefingTodo,
} from '../../lib/briefing.js';

/**
 * M35: briefing at the top of the overview (docs/M35-BRIEFING-PLAN.md). Built from
 * Tile, StatusDot and hz-row (Dashboard.html): status first, then what happened since
 * the last visit, then what is waiting. "Gelesen" collapses it to one line until
 * something new happens; "Anzeigen" opens it again.
 */
export function BriefingTile(): ReactElement | null {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: briefingKey,
    queryFn: ({ signal }) => fetchBriefing(signal),
    refetchInterval: BRIEFING_REFRESH_MS,
  });
  const read = useMutation({
    mutationFn: (b: BriefingResponse) => markBriefingRead(b.generatedAt),
    onSuccess: (next) => {
      qc.setQueryData(briefingKey, next);
      setOpen(false);
    },
  });

  const b = q.data;
  if (!b) return null;
  return (
    <BriefingView
      b={b}
      collapsed={briefingCollapsed(b) && !open}
      pending={read.isPending}
      error={read.error ? errorText(read.error) : null}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      onRead={() => read.mutate(b)}
    />
  );
}

/** Pure view of the briefing tile (tested in overview/briefing.test.tsx). */
export function BriefingView({
  b,
  collapsed,
  pending,
  error,
  onOpen,
  onClose,
  onRead,
}: {
  b: BriefingResponse;
  collapsed: boolean;
  pending: boolean;
  error: string | null;
  onOpen: () => void;
  onClose: () => void;
  onRead: () => void;
}): ReactElement {
  const action = briefingAction(b, collapsed);
  return (
    <div className="hz-grid app-grid">
      <Tile
        title="Briefing"
        icon="bell"
        count={b.sinceLabel}
        span={4}
        status={b.status.tone}
        actions={
          action === 'open' ? (
            <Button size="sm" variant="ghost" onClick={onOpen}>
              Anzeigen
            </Button>
          ) : action === 'read' ? (
            <Button size="sm" disabled={pending} onClick={onRead}>
              Gelesen
            </Button>
          ) : action === 'close' ? (
            <Button size="sm" variant="ghost" onClick={onClose}>
              Einklappen
            </Button>
          ) : null
        }
      >
        <div className="app-briefing" data-testid="briefing" data-collapsed={collapsed}>
          <p className="app-briefing-summary">
            {collapsed ? `${b.sinceLabel} nichts Neues.` : b.summary}
          </p>
          {collapsed ? null : <BriefingDetails b={b} />}
          {error ? <FormError title={error} /> : null}
        </div>
      </Tile>
    </div>
  );
}

function BriefingDetails({ b }: { b: BriefingResponse }): ReactElement {
  return (
    <>
      <section aria-labelledby="briefing-happened">
        <h3 className="hz-label app-briefing-head" id="briefing-happened">
          Was passiert ist
        </h3>
        {b.items.length ? (
          sortByTone(b.items).map((i) => <BriefingRow key={i.category} row={i} />)
        ) : (
          <p className="app-empty">Keine Ereignisse.</p>
        )}
      </section>
      <section aria-labelledby="briefing-open">
        <h3 className="hz-label app-briefing-head" id="briefing-open">
          Wartet auf dich
        </h3>
        {b.todos.length ? (
          sortByTone(b.todos).map((t) => <BriefingRow key={t.kind} row={t} />)
        ) : (
          <p className="app-empty">Nichts offen.</p>
        )}
      </section>
    </>
  );
}

function BriefingRow({ row }: { row: BriefingItem | BriefingTodo }): ReactElement {
  return (
    <div className="hz-row" data-testid="briefing-row" data-tone={row.tone}>
      <StatusDot status={row.tone} label={briefingStatusLabel(row.tone)} />
      <div className="hz-row-main">
        <span className="hz-row-name">{row.text}</span>
      </div>
      {row.href ? (
        <div className="hz-row-meta">
          <Link className="app-more" to={row.href} aria-label={`${row.text}: ansehen`}>
            Ansehen
          </Link>
        </div>
      ) : null}
    </div>
  );
}

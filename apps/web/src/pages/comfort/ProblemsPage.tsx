import type { Alert as AlertData } from '@hz/shared';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import {
  fetchProblems,
  problemsKey,
  problemsSummary,
  type Problem,
  type ProblemsResponse,
} from '../../lib/comfort.js';
import { useActiveAlerts, useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { ExplainDialog } from '../alerts/ExplainDialog.js';

/** Polled while the page is open (the sources are live elsewhere, this is a summary). */
const REFRESH_MS = 30_000;

/**
 * M39 "Was ist kaputt?" (docs/M39-KOMFORT-PLAN.md): every current problem in a fixed
 * order, each with the rule explanation, the next step and a link to where it is fixed.
 * Entries with an alert open "Warum?" (M24); the AI is asked only there, with the
 * "Was geht raus?" preview, and only with module ai.
 */
export function ProblemsPage(): ReactElement {
  const [params] = useSearchParams();
  const serverId = params.get('server') ?? undefined;
  const servers = useServers();
  const alerts = useActiveAlerts();
  const [explaining, setExplaining] = useState<AlertData | null>(null);
  const q = useQuery({
    queryKey: problemsKey(serverId),
    queryFn: ({ signal }) => fetchProblems(serverId, signal),
    refetchInterval: REFRESH_MS,
  });
  const serverName = serverId ? servers.data?.find((s) => s.id === serverId)?.name : undefined;
  const alertOf = (id: string | null): AlertData | null =>
    id ? (alerts.data?.find((a) => a.id === id) ?? null) : null;

  return (
    <div className="app-stack">
      {q.error ? <FormError title={errorText(q.error)} /> : null}
      {!q.data && !q.error ? (
        <p className="app-empty" role="status">
          Lade …
        </p>
      ) : null}
      {q.data ? (
        <ProblemsView
          data={q.data}
          scope={serverName ?? (serverId ? 'Server' : null)}
          onWhy={(p) => {
            const a = alertOf(p.alertId);
            if (a) setExplaining(a);
          }}
          canExplain={(p) => alertOf(p.alertId) !== null}
        />
      ) : null}
      {explaining ? <ExplainDialog alert={explaining} onClose={() => setExplaining(null)} /> : null}
    </div>
  );
}

/** Pure view (tested in comfort/m39.test.tsx). */
export function ProblemsView({
  data,
  scope,
  onWhy,
  canExplain,
}: {
  data: ProblemsResponse;
  scope: string | null;
  onWhy: (p: Problem) => void;
  canExplain: (p: Problem) => boolean;
}): ReactElement {
  const worst = data.counts.crit > 0 ? 'crit' : data.counts.warn > 0 ? 'warn' : 'ok';
  return (
    <div className="hz-grid app-grid">
      <Tile
        title={scope ? `Was ist kaputt? ${scope}` : 'Was ist kaputt?'}
        icon="bell"
        count={problemsSummary(data)}
        span={4}
        status={worst}
      >
        <div data-testid="problems">
          {data.problems.length === 0 ? (
            <div className="hz-row" data-testid="problems-none">
              <StatusDot status="ok" />
              <div className="hz-row-main">
                <span className="hz-row-name">Alles in Ordnung.</span>
                <span className="hz-row-sub">
                  Keine offenen Meldungen, alle Server, Container und Websites laufen.
                </span>
              </div>
            </div>
          ) : (
            data.problems.map((p) => (
              <ProblemRow
                key={p.id}
                p={p}
                ai={data.ai}
                onWhy={canExplain(p) ? () => onWhy(p) : null}
              />
            ))
          )}
        </div>
        <p className="app-alert-meta">
          Stand {formatWhen(new Date(data.checkedAt))}. Erklärung aus festen Regeln
          {data.ai ? '; „Warum?“ kann zusätzlich die KI fragen.' : '.'}
        </p>
      </Tile>
    </div>
  );
}

function ProblemRow({
  p,
  ai,
  onWhy,
}: {
  p: Problem;
  ai: boolean;
  onWhy: (() => void) | null;
}): ReactElement {
  return (
    <div
      className="hz-row app-problem"
      data-testid="problem"
      data-kind={p.kind}
      data-level={p.level}
    >
      <StatusDot status={p.level} />
      <div className="hz-row-main">
        <span className="hz-row-name">{p.title}</span>
        <span className="hz-row-sub">
          {p.serverName ? `${p.serverName} · ` : ''}
          {p.since ? `seit ${formatWhen(new Date(p.since))}` : 'jetzt'}
        </span>
        <p className="app-text" data-testid="problem-why">
          {p.why}
        </p>
        <p className="app-text" data-testid="problem-next">
          Nächster Schritt: {p.nextStep}
        </p>
      </div>
      <div className="hz-row-actions">
        {onWhy ? (
          <Button
            size="sm"
            onClick={onWhy}
            title={ai ? 'Feste Hinweise, KI auf Wunsch' : undefined}
          >
            Warum?
          </Button>
        ) : null}
        <Link className="hz-btn hz-btn-sm" to={p.href}>
          {p.hrefLabel}
        </Link>
      </div>
    </div>
  );
}

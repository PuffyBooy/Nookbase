import { useQuery } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Metric, ServiceRow, Tile } from '@hz/ui';
import { formatDateTime } from '../../lib/format.js';
import {
  fetchPrinterHistory,
  fetchPrinters,
  formatMinutes,
  printerHistoryKey,
  printersKey,
  type PrinterView,
} from '../../lib/printer.js';
import { PrinterFilesTile } from './PrinterFilesTile.js';
import { PrinterJobsTile } from './PrinterJobsTile.js';
import { PrinterSettingsTile } from './PrinterSettingsTile.js';
import { PrinterTile } from './PrinterTile.js';
import { useT } from '../../i18n/dict.js';
import { printerDict } from './i18n.js';

const OUTCOME = {
  finished: { status: 'ok', text: 'outcomeFinished' },
  failed: { status: 'crit', text: 'outcomeFailed' },
  cancelled: { status: 'off', text: 'outcomeCancelled' },
} as const;

function HistoryTile({ p }: { p: PrinterView }): ReactElement {
  const t = useT(printerDict);
  const h = useQuery({
    queryKey: printerHistoryKey(p.id),
    queryFn: ({ signal }) => fetchPrinterHistory(p.id, signal),
    refetchInterval: 60_000,
  });
  const s = h.data?.stats;
  return (
    <Tile title={t('history')} icon="refresh" span={2}>
      {s ? (
        <div className="app-printer-metrics">
          <Metric
            label={t('prints')}
            value={String(s.prints)}
            hint={t('printsHint', {
              finished: s.finished,
              failed: s.failed,
              cancelled: s.cancelled,
            })}
          />
          <Metric label={t('printTime')} value={formatMinutes(s.totalMin)} />
        </div>
      ) : null}
      <div className="app-rows">
        {(h.data?.entries ?? []).slice(0, 20).map((e) => (
          <ServiceRow
            key={`${e.startedAt}-${e.endedAt}`}
            name={e.fileName ?? t('printFallback')}
            host={`${formatDateTime(new Date(e.endedAt))} · ${formatMinutes(e.durationMin)}${e.layers ? t('layers', { n: e.layers }) : ''}`}
            status={OUTCOME[e.outcome].status}
            meta={t(OUTCOME[e.outcome].text)}
          />
        ))}
        {h.data && h.data.entries.length === 0 ? <p className="app-text">{t('noPrints')}</p> : null}
      </div>
    </Tile>
  );
}

/**
 * /printer (M30, module printer): one block per printer (status, camera, controls,
 * files, history, settings). Without a printer only the setup form.
 */
export function PrinterPage(): ReactElement {
  const t = useT(printerDict);
  const q = useQuery({
    queryKey: printersKey,
    queryFn: ({ signal }) => fetchPrinters(signal),
    refetchInterval: 5_000,
  });
  if (!q.data) {
    return (
      <p className="app-empty" role="status">
        {q.isError ? t('loadFailed') : t('loading')}
      </p>
    );
  }
  const list = q.data.printers;
  return (
    <>
      {list.map((p) => (
        <section key={p.id} className="hz-grid app-grid" aria-label={p.name}>
          <PrinterTile p={p} />
          <PrinterFilesTile p={p} />
          <PrinterJobsTile p={p} />
          <HistoryTile p={p} />
          <PrinterSettingsTile key={`${p.id}-${p.host}-${p.serial}`} p={p} />
        </section>
      ))}
      {list.length === 0 ? (
        <div className="hz-grid app-grid">
          <PrinterSettingsTile p={null} />
        </div>
      ) : null}
    </>
  );
}

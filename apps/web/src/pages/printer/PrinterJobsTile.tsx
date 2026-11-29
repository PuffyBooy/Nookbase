import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import type { Status } from '@hz/ui';
import { Button, ServiceRow, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes, formatDateTime } from '../../lib/format.js';
import {
  approvePrintJob,
  canControl,
  fetchPrintJobs,
  isActive,
  JOB_STATE_TEXT,
  printersKey,
  printJobsKey,
  rejectPrintJob,
  type PrinterView,
  type PrintJobView,
} from '../../lib/printer.js';

const STATE_SHAPE: Record<PrintJobView['state'], Status> = {
  pending: 'warn',
  sending: 'busy',
  printing: 'busy',
  finished: 'ok',
  failed: 'crit',
  rejected: 'off',
  withdrawn: 'off',
};

/**
 * Friends' print jobs for this printer (share right `print`). Nothing prints before the
 * admin approves: "Drucken" asks for the plate and a code (step-up), then sends the file.
 */
export function PrinterJobsTile({ p }: { p: PrinterView }): ReactElement | null {
  const qc = useQueryClient();
  const jobs = useQuery({
    queryKey: printJobsKey,
    queryFn: ({ signal }) => fetchPrintJobs(signal),
    refetchInterval: 15_000,
  });
  const [confirm, setConfirm] = useState<PrintJobView | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: printJobsKey });
    void qc.invalidateQueries({ queryKey: printersKey });
  };
  const approve = useMutation({
    mutationFn: (id: string) => approvePrintJob(id, {}),
    onSuccess: () => {
      setConfirm(null);
      refresh();
    },
  });
  const reject = useMutation({ mutationFn: rejectPrintJob, onSuccess: refresh });

  const mine = (jobs.data?.jobs ?? []).filter((j) => j.printerId === p.id);
  if (p.friendJobsPerWeek === 0 && mine.length === 0) return null;
  const free = canControl(p) && !isActive(p);
  const err =
    reject.error && !isApiError(reject.error, 'step_up_required') ? errorText(reject.error) : null;

  return (
    <Tile title="Druckaufträge von Freunden" icon="users" span={2}>
      <div className="app-rows" data-testid="printer-jobs">
        {mine.slice(0, 20).map((j) => (
          <ServiceRow
            key={j.id}
            name={j.fileName}
            host={`${j.person} · ${formatBytes(j.bytes)} · ${formatDateTime(new Date(j.createdAt))}`}
            status={STATE_SHAPE[j.state]}
            meta={JOB_STATE_TEXT[j.state]}
            actions={
              j.state === 'pending' ? (
                <div className="app-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon="lock"
                    disabled={!free}
                    onClick={() => setConfirm(j)}
                  >
                    Drucken
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={reject.isPending}
                    onClick={() => reject.mutate(j.id)}
                  >
                    Ablehnen
                  </Button>
                </div>
              ) : undefined
            }
          />
        ))}
        {mine.length === 0 ? <p className="app-text">Keine Aufträge.</p> : null}
      </div>
      {free ? null : (
        <p className="app-text">Drucken geht, wenn der Drucker frei ist und Steuern erlaubt ist.</p>
      )}
      {err ? <FormError title={err} /> : null}
      {confirm ? (
        <ConfirmDialog
          title={`${confirm.fileName} von ${confirm.person} drucken?`}
          action="Drucken"
          busy={approve.isPending}
          error={approve.error}
          onConfirm={() => approve.mutate(confirm.id)}
          onClose={() => setConfirm(null)}
        >
          Ist die Platte leer und das richtige Filament eingelegt? Die Datei geht jetzt an den
          Drucker und startet sofort.
        </ConfirmDialog>
      ) : null}
    </Tile>
  );
}

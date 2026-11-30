import type { ContainerSummary } from '@hz/shared';
import { useState, type ReactElement } from 'react';
import { Button, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { isRunning } from '../../lib/containers.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { autoStoppedText, BY_TEXT, formatCores } from '../../lib/throttle.js';
import { useT } from '../../i18n/dict.js';
import { throttleDict } from './i18n.js';
import { ThrottleDialog } from './ThrottleDialogs.js';
import { useThrottle } from './useThrottle.js';

/** Container detail (M10): current throttle, "Drosseln …" and "Drosselung aufheben". */
export function ContainerThrottleTile({ c }: { c: ContainerSummary }): ReactElement {
  const tt = useT(throttleDict);
  const [open, setOpen] = useState(false);
  const act = useThrottle();
  const running = isRunning(c);
  const t = c.throttled;

  const label = c.protected
    ? tt('neverThrottled')
    : t
      ? tt('throttledTo', { cores: formatCores(t.cpus) })
      : c.autoStopped
        ? autoStoppedText()
        : running
          ? tt('notThrottled')
          : tt('stopped');
  const note = c.protected
    ? tt('noteProtected')
    : c.autoStopped
      ? tt('noteAutoStopped')
      : !running
        ? tt('noteNotRunning')
        : t
          ? null
          : tt('noteLimit');

  return (
    <Tile title={tt('throttling')} icon="cpu" span={2}>
      <dl className="app-kv">
        <dt>{tt('state')}</dt>
        <dd>
          <StatusDot
            status={t || c.autoStopped ? 'warn' : running ? 'ok' : 'off'}
            label={label}
            className="app-status-auto"
          />
        </dd>
        {t ? (
          <>
            <dt>{tt('since')}</dt>
            <dd>
              {formatWhen(new Date(t.since))} · {BY_TEXT[t.by]}
            </dd>
            {t.reason ? (
              <>
                <dt>{tt('reason')}</dt>
                <dd className="app-break">{t.reason}</dd>
              </>
            ) : null}
          </>
        ) : null}
      </dl>
      {note ? <p className="app-text">{note}</p> : null}
      {c.protected ? null : (
        <>
          {act.error ? <FormError title={errorText(act.error)} /> : null}
          <div className="hz-form-actions">
            {t ? (
              <Button
                icon="refresh"
                disabled={act.isPending}
                onClick={() => act.mutate({ kind: 'unthrottle', id: c.id })}
              >
                {act.isPending ? tt('lifting') : tt('lift')}
              </Button>
            ) : null}
            <Button
              icon="cpu"
              aria-haspopup="dialog"
              disabled={!running || act.isPending}
              onClick={() => setOpen(true)}
            >
              {t ? tt('throttleOther') : tt('throttleDots')}
            </Button>
          </div>
        </>
      )}
      {open ? (
        <ThrottleDialog
          target={{ id: c.id, name: c.name, serverName: c.serverName, priority: c.priority }}
          initialCpus={t?.cpus ?? 1}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </Tile>
  );
}

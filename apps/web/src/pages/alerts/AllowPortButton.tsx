import type { Alert as AlertData } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { Button } from '@hz/ui';
import { alertsKey } from '../../lib/alerts.js';
import { allowPort, portAlertTarget, portAuditKey, portText } from '../../lib/ports.js';
import { useT } from '../../i18n/dict.js';
import { alertsDict } from './i18n.js';

/**
 * "Erlauben" on a "Neuer offener Port" alert (ROADMAP M11): adds the port to the
 * allowed list of the server; the core resolves the alert at once.
 */
export function AllowPortButton({
  alert,
  onError,
}: {
  alert: Pick<AlertData, 'key' | 'state'>;
  /** Called with the error, or with null when a new attempt begins. */
  onError: (err: unknown) => void;
}): ReactElement | null {
  const t = useT(alertsDict);
  const qc = useQueryClient();
  const target = portAlertTarget(alert.key);
  const allow = useMutation({
    mutationFn: (p: NonNullable<typeof target>) =>
      allowPort(p.serverId, { port: p.port, proto: p.proto }),
    onSuccess: (res, p) => {
      qc.setQueryData(portAuditKey(p.serverId), res);
      void qc.invalidateQueries({ queryKey: alertsKey });
    },
    onError,
  });
  if (!target || alert.state === 'resolved') return null;
  return (
    <Button
      size="sm"
      icon="check"
      disabled={allow.isPending}
      aria-label={t('allowLabel', { port: portText(target) })}
      onClick={() => {
        onError(null);
        allow.mutate(target);
      }}
    >
      {allow.isPending ? t('allowing') : t('allow')}
    </Button>
  );
}

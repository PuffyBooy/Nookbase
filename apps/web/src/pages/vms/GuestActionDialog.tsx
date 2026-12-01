import type { ProxmoxAction, ProxmoxGuest } from '@hz/shared';
import type { ReactElement } from 'react';
import { Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { ACTION_LABEL, TYPE_LABEL, confirmText } from '../../lib/proxmox.js';
import { useT } from '../../i18n/dict.js';
import { vmsDict } from './i18n.js';

export interface GuestActionDialogProps {
  guest: ProxmoxGuest;
  action: Exclude<ProxmoxAction, 'start'>;
  busy: boolean;
  error: string | null;
  onConfirm: () => void;
  onClose: () => void;
}

const QUESTION = {
  shutdown: 'qShutdown',
  stop: 'qStop',
  reboot: 'qReboot',
} as const satisfies Record<GuestActionDialogProps['action'], keyof typeof vmsDict.en>;

/**
 * Herunterfahren, Stoppen, Neu starten (SPEC 16): confirm first, then the request goes
 * out with `confirm: true`. Step-up comes from lib/api (the code dialog of the shell).
 */
export function GuestActionDialog({
  guest,
  action,
  busy,
  error,
  onConfirm,
  onClose,
}: GuestActionDialogProps): ReactElement {
  const t = useT(vmsDict);
  return (
    <Dialog
      open
      onClose={onClose}
      title={t(QUESTION[action], { name: guest.name })}
      dismissable={!busy}
    >
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">{confirmText(guest, action)}</p>
        <dl className="app-kv">
          <dt>VMID</dt>
          <dd>{guest.vmid}</dd>
          <dt>{t('type')}</dt>
          <dd>{TYPE_LABEL[guest.type]}</dd>
          <dt>{t('node')}</dt>
          <dd>{guest.node}</dd>
        </dl>
        <p className="hz-dialog-text">{t('needsCode')}</p>
        {error ? <FormError title={error} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            icon={action === 'reboot' ? 'refresh' : action === 'stop' ? 'stop' : 'power'}
            disabled={busy}
            onClick={onConfirm}
          >
            {ACTION_LABEL[action]}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { rebootServer } from '../../lib/servers.js';
import type { ServerActionDialogProps } from './CleanupDialog.js';
import { useT } from '../../i18n/dict.js';
import { serverToolsDict } from './i18n.js';

/** SPEC 5.2: Danger, confirmed by typing the server name. Step-up comes from lib/api. */
export function RebootDialog(props: ServerActionDialogProps): ReactElement {
  const t = useT(serverToolsDict);
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title={t('rebootTitle', { name: props.serverName })}
      dismissable={false}
    >
      <RebootBody {...props} />
    </Dialog>
  );
}

function RebootBody({ serverId, serverName, onClose }: ServerActionDialogProps): ReactElement {
  const t = useT(serverToolsDict);
  const [typed, setTyped] = useState('');
  const reboot = useMutation({ mutationFn: () => rebootServer(serverId, serverName) });
  const match = typed.trim() === serverName;

  if (reboot.isSuccess) {
    return (
      <div className="hz-dialog-body">
        <Alert tone="info" title={t('rebootDone', { name: serverName })}>
          {t('rebootDoneText')}
        </Alert>
        <div className="hz-dialog-foot">
          <Button variant="primary" onClick={onClose} data-autofocus="">
            {t('done')}
          </Button>
        </div>
      </div>
    );
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (match) reboot.mutate();
  }

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">{t('rebootText', { name: serverName })}</p>
      <Field
        label={t('serverName')}
        mono
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        placeholder={serverName}
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        data-autofocus=""
      />
      {reboot.error ? <FormError title={errorText(reboot.error)} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="danger" type="submit" icon="power" disabled={!match || reboot.isPending}>
          {t('reboot')}
        </Button>
      </div>
    </form>
  );
}

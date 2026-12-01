import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { shutdownServer } from '../../lib/serverAdmin.js';
import type { ServerActionDialogProps } from './CleanupDialog.js';
import { useT } from '../../i18n/dict.js';
import { serverToolsDict } from './i18n.js';

/**
 * SPEC 5.5: Herunterfahren, danger like Neustart. Confirmed by typing the server name;
 * step-up comes from lib/api (the code dialog appears and the request repeats).
 */
export function ShutdownDialog(props: ServerActionDialogProps): ReactElement {
  const t = useT(serverToolsDict);
  return (
    <Dialog
      open={props.open}
      onClose={props.onClose}
      title={t('shutdownTitle', { name: props.serverName })}
      dismissable={false}
    >
      <ShutdownBody {...props} />
    </Dialog>
  );
}

export function ShutdownBody({
  serverId,
  serverName,
  onClose,
}: ServerActionDialogProps): ReactElement {
  const t = useT(serverToolsDict);
  const [typed, setTyped] = useState('');
  const shutdown = useMutation({ mutationFn: () => shutdownServer(serverId, serverName) });
  const match = typed.trim() === serverName;

  if (shutdown.isSuccess) {
    return (
      <div className="hz-dialog-body">
        <Alert tone="info" title={t('shutdownDone', { name: serverName })}>
          {t('shutdownDoneText')}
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
    if (match) shutdown.mutate();
  }

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">{t('shutdownText', { name: serverName })}</p>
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
      {shutdown.error ? <FormError title={errorText(shutdown.error)} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="danger" type="submit" icon="power" disabled={!match || shutdown.isPending}>
          {t('shutdown')}
        </Button>
      </div>
    </form>
  );
}

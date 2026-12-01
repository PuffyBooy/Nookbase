import { useT } from '../../i18n/dict.js';
import { settingsMiscDict } from './i18n-misc.js';
import { totpCodeSchema } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { sessionsKey } from '../../lib/auth.js';
import { errorText } from '../../lib/errors.js';
import { confirmTotpSetup, startTotpSetup } from '../../lib/settings.js';
import { groupSecret, svgDataUrl } from '../setup/token.js';

/**
 * Konto → TOTP neu einrichten: new secret, scan, confirm with a code of the NEW secret.
 * The old secret stays valid until the confirm. Both steps need step-up (api() asks).
 */
export function TotpDialog({ onClose }: { onClose: (changed: boolean) => void }): ReactElement {
  const t = useT(settingsMiscDict);
  const qc = useQueryClient();
  const start = useMutation({ mutationFn: startTotpSetup });
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const confirm = useMutation({
    mutationFn: confirmTotpSetup,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: sessionsKey });
      onClose(true);
    },
  });
  const started = useRef(false);
  const begin = start.mutate;
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    begin();
  }, [begin]);

  function submit(e: FormEvent): void {
    e.preventDefault();
    const parsed = totpCodeSchema.safeParse(code.replace(/\s/g, ''));
    if (!parsed.success) {
      setCodeError(t('codeSix'));
      return;
    }
    setCodeError(null);
    confirm.mutate(parsed.data);
  }

  const startError =
    start.error && !isApiError(start.error, 'step_up_required') ? errorText(start.error) : null;
  const confirmError = confirm.error
    ? isApiError(confirm.error, 'invalid_credentials')
      ? t('codeWrongNew')
      : isApiError(confirm.error, 'step_up_required')
        ? null
        : errorText(confirm.error)
    : null;
  const setup = start.data;

  return (
    <Dialog open onClose={() => onClose(false)} title={t('renewTotp')} dismissable={false}>
      <div className="hz-dialog-body">
        {startError ? <FormError title={startError} /> : null}
        {start.isError && !startError ? <p className="hz-dialog-text">{t('needsCode')}</p> : null}
        {!setup && start.isPending ? (
          <p className="hz-dialog-text" role="status">
            {t('creatingKey')}
          </p>
        ) : null}
        {setup ? (
          <>
            <p className="hz-dialog-text">{t('totpText')}</p>
            <div className="app-qr" data-theme="light">
              <img src={svgDataUrl(setup.qrSvg)} alt={t('qrLabel')} />
            </div>
            <div className="hz-field">
              <span className="hz-field-label">{t('key')}</span>
              <div className="app-secret">
                <code>{groupSecret(setup.secret)}</code>
              </div>
            </div>
            <form className="hz-form" onSubmit={submit} noValidate>
              <Field
                label={t('codeFromNew')}
                mono
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={7}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                error={codeError}
                data-autofocus=""
              />
              {confirmError ? <FormError title={confirmError} /> : null}
              <div className="hz-dialog-foot">
                <Button onClick={() => onClose(false)}>{t('cancel')}</Button>
                <Button variant="primary" type="submit" disabled={confirm.isPending}>
                  {t('confirm')}
                </Button>
              </div>
            </form>
          </>
        ) : (
          <div className="hz-dialog-foot">
            <Button onClick={() => onClose(false)} data-autofocus="">
              {t('close')}
            </Button>
          </div>
        )}
      </div>
    </Dialog>
  );
}

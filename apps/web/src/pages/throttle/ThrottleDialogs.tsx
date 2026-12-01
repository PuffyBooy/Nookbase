import { useState, type FormEvent, type ReactElement } from 'react';
import type { Priority } from '@hz/shared';
import { Alert, Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { cpusInput, parseCpus } from '../../lib/throttle.js';
import { useThrottle } from './useThrottle.js';
import { tr, useT } from '../../i18n/dict.js';
import { throttleDict } from './i18n.js';

export interface ThrottleTarget {
  /** Core container id. */
  id: string;
  name: string;
  serverName: string;
  /** Set for game containers: "Stoppen" goes through the game route. */
  gameId?: string | null;
  /** `wichtig`: the dialog says the automatic never throttles it. */
  priority?: Priority;
}

/** "Wichtig: wird von der Automatik nie gedrosselt. Trotzdem von Hand drosseln?" */
export function wichtigThrottleHint(): string {
  return tr(throttleDict)('wichtigHint');
}

/** "Drosseln …": CPU share 0,1–64 cores (docker update --cpus). RAM stays as it is. */
export function ThrottleDialog({
  target,
  initialCpus = 1,
  onClose,
}: {
  target: ThrottleTarget;
  initialCpus?: number;
  onClose: () => void;
}): ReactElement {
  const t = useT(throttleDict);
  return (
    <Dialog open onClose={onClose} title={t('throttleTitle', { name: target.name })}>
      <ThrottleForm target={target} initialCpus={initialCpus} onClose={onClose} />
    </Dialog>
  );
}

export function ThrottleForm({
  target,
  initialCpus,
  onClose,
}: {
  target: ThrottleTarget;
  initialCpus: number;
  onClose: () => void;
}): ReactElement {
  const t = useT(throttleDict);
  const [raw, setRaw] = useState(() => cpusInput(initialCpus));
  const [error, setError] = useState<string | null>(null);
  const act = useThrottle();

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = parseCpus(raw);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setError(null);
    act.mutate({ kind: 'throttle', id: target.id, cpus: res.value }, { onSuccess: onClose });
  }

  return (
    <form className="hz-dialog-body" onSubmit={submit} noValidate>
      <p className="hz-dialog-text">
        {t('throttleText', { name: target.name, server: target.serverName })}
      </p>
      {target.priority === 'wichtig' ? <Alert tone="warn" title={t('wichtigHint')} /> : null}
      <Field
        label={t('cpuShare')}
        mono
        inputMode="decimal"
        value={raw}
        onChange={(e) => {
          setRaw(e.target.value);
          setError(null);
        }}
        hint={t('cpuShareHint')}
        error={error}
        autoComplete="off"
        data-autofocus=""
      />
      {act.error ? <FormError title={errorText(act.error)} /> : null}
      <div className="hz-dialog-foot">
        <Button onClick={onClose}>{t('cancel')}</Button>
        <Button variant="primary" type="submit" icon="cpu" disabled={act.isPending}>
          {act.isPending ? t('throttlingNow') : t('throttle')}
        </Button>
      </div>
    </form>
  );
}

/** "Stoppen" from "Wer frisst gerade?" always asks first (ROADMAP M10). */
export function StopConfirmDialog({
  target,
  isGame,
  onClose,
}: {
  target: ThrottleTarget;
  isGame: boolean;
  onClose: () => void;
}): ReactElement {
  const t = useT(throttleDict);
  const act = useThrottle();
  return (
    <Dialog open onClose={onClose} title={t('stopTitle', { name: target.name })}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          {t('stopText', { name: target.name, server: target.serverName })}
          {isGame ? t('stopGame') : ''}
        </p>
        {act.error ? <FormError title={errorText(act.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            icon="stop"
            disabled={act.isPending}
            onClick={() =>
              act.mutate(
                { kind: 'stop', id: target.id, gameId: target.gameId },
                { onSuccess: onClose },
              )
            }
          >
            {act.isPending ? t('stopping') : t('stop')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

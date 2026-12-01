import type { FinanceAccount } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { financeKey, formatMoney, parseEuro, setAccountBalance } from '../../lib/finance.js';
import { useT } from '../../i18n/dict.js';
import { financeDict } from './i18n.js';

/**
 * The bank import brings bookings, never a balance: the admin types the balance of
 * the banking app and the core sets the Firefly opening balance to match (step-up).
 */
export function BalanceDialog({
  account: a,
  onClose,
}: {
  account: FinanceAccount;
  onClose: () => void;
}): ReactElement {
  const t = useT(financeDict);
  const qc = useQueryClient();
  const [amount, setAmount] = useState('');
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: (cents: number) => setAccountBalance(a.id, cents),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: financeKey });
      onClose();
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const c = parseEuro(amount);
    if (c === null) {
      setError(t('realBalanceError'));
      return;
    }
    setError(null);
    save.mutate(c);
  }

  const err =
    save.error && !isApiError(save.error, 'step_up_required') ? errorText(save.error) : null;

  return (
    <Dialog open onClose={onClose} title={t('fixBalanceTitle', { name: a.name })}>
      <form className="hz-dialog-body hz-form" onSubmit={submit} noValidate>
        <p className="app-balance-intro">{t('fixBalanceIntro')}</p>
        <p className="hz-mono">
          {t('fixBalanceNow', { amount: formatMoney(a.balanceCents, a.currency) })}
        </p>
        <Field
          label={t('realBalance')}
          mono
          inputMode="decimal"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setError(null);
          }}
          placeholder={t('realBalancePlaceholder')}
          error={error}
          autoComplete="off"
          data-autofocus=""
        />
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>
            {save.isPending ? t('fixBalanceSaving') : t('fixBalanceSave')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

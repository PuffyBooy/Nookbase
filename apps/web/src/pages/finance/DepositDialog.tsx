import type { GoalView } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Button, GoalFill } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import {
  depositGoal,
  financeKey,
  formatMoney,
  goalAmountText,
  goalErrorText,
  goalImageUrl,
  parseEuro,
} from '../../lib/finance.js';
import { formatWhen } from '../../lib/format.js';
import { useImageVersion } from './imageVersion.js';
import { useT } from '../../i18n/dict.js';
import { financeDict } from './i18n.js';

/** Einzahlung (or, with a minus, a withdrawal) of a manual goal, with the last entries. */
export function DepositDialog({
  goal: g,
  onClose,
}: {
  goal: GoalView;
  onClose: () => void;
}): ReactElement {
  const t = useT(financeDict);
  const qc = useQueryClient();
  const version = useImageVersion(g.id);
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [withdraw, setWithdraw] = useState(false);

  const save = useMutation({
    mutationFn: (amountCents: number) =>
      depositGoal(g.id, { amountCents, ...(note.trim() ? { note: note.trim() } : {}) }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: financeKey });
      onClose();
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const c = parseEuro(amount);
    if (c === null || c <= 0) {
      setError(t('amountInEG'));
      return;
    }
    if (/[<>]/.test(note)) {
      setError(t('noteWithoutAngleBrackets'));
      return;
    }
    setError(null);
    save.mutate(withdraw ? -c : c);
  }

  const err =
    save.error && !isApiError(save.error, 'step_up_required')
      ? goalErrorText(save.error, 'deposit')
      : null;

  return (
    <Dialog open onClose={onClose} title={`${g.name}: ${withdraw ? t('withdraw') : t('deposit')}`}>
      <form className="hz-dialog-body hz-form" onSubmit={submit} noValidate>
        <div className="app-deposit-top">
          <GoalFill
            progress={g.progress}
            preset={g.preset}
            imageUrl={g.hasImage ? goalImageUrl(g.id, version) : undefined}
            label={g.name}
          />
          <p className="app-goal-amount hz-mono">{goalAmountText(g)}</p>
        </div>
        <div className="app-seg" role="group" aria-label={t('direction')}>
          <Button
            size="sm"
            variant={withdraw ? 'ghost' : 'secondary'}
            aria-pressed={!withdraw}
            onClick={() => setWithdraw(false)}
          >
            {t('deposit')}
          </Button>
          <Button
            size="sm"
            variant={withdraw ? 'secondary' : 'ghost'}
            aria-pressed={withdraw}
            onClick={() => setWithdraw(true)}
          >
            {t('withdraw')}
          </Button>
        </div>
        <Field
          label={t('amount')}
          mono
          inputMode="decimal"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setError(null);
          }}
          placeholder="150"
          error={error}
          autoComplete="off"
          data-autofocus=""
        />
        <Field
          label={t('noteOptional')}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t('christmasBonus')}
          maxLength={80}
          autoComplete="off"
        />
        {err ? <FormError title={err} /> : null}
        {g.deposits.length ? (
          <div className="app-stack">
            <span className="hz-label">{t('latestEntries')}</span>
            <ul className="app-deposits">
              {g.deposits.slice(0, 5).map((d) => (
                <li key={`${d.at}-${d.amountCents}`} className="app-deposit">
                  <span className="hz-mono app-deposit-at">{formatWhen(new Date(d.at))}</span>
                  <span className="app-deposit-note">
                    {d.note ?? (d.amountCents < 0 ? t('withdrawal') : t('deposit2'))}
                  </span>
                  <span className="hz-mono">
                    {d.amountCents > 0 ? '+' : ''}
                    {formatMoney(d.amountCents)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>
            {save.isPending ? t('booking') : withdraw ? t('withdraw') : t('deposit')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

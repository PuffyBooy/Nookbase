import type { CloudBudget, CloudOverview } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, Metric, StatusDot, Tile, Toggle, UsageBar } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { budgetStatus, budgetText, cloudKey, formatEur, providerLabel } from '../../lib/cloud.js';
import { saveBudget } from '../../lib/cloud-providers.js';
import { errorText } from '../../lib/errors.js';
import { formatGrouped, formatNumber } from '../../lib/format.js';
import { parseNumber } from '../../lib/games.js';
import { useT } from '../../i18n/dict.js';
import { cloudDict } from './i18n.js';

/**
 * Budget over all clouds (M33): month so far, forecast, limit with the hard stop, per
 * provider. Lifting a reached limit (higher limit, hard stop off) asks for a code.
 */
export function BudgetTile({
  budget: b,
  editable = false,
}: {
  budget: CloudBudget;
  /** Shows the limit form (the Cloud page; off in previews). */
  editable?: boolean;
}): ReactElement {
  const t = useT(cloudDict);
  const st = budgetStatus(b);
  return (
    <Tile title={t('budget')} icon="cpu" status={st.status} statusLabel={st.label} span={2}>
      <div className="app-stack" data-testid="cloud-budget">
        <div className="app-metrics">
          <Metric label={t('monthSoFar')} value={formatGrouped(b.monthEur, 2, 2)} unit="€" />
          <Metric label={t('forecast')} value={formatGrouped(b.forecastEur, 2, 2)} unit="€" />
          <Metric label={t('budget')} value={formatGrouped(b.limitEur, 2, 2)} unit="€" />
        </div>
        <UsageBar
          label={t('budget')}
          value={b.percent}
          detail={t('budgetDetail', {
            eur: formatEur(b.monthEur),
            limit: formatEur(b.limitEur),
            percent: formatNumber(Math.round(b.percent), 0),
          })}
          warnAt={80}
          critAt={100}
        />
        <p className="app-cost-budget">
          <StatusDot status={st.status} label={st.label} className="app-status-auto" />
          <span>{budgetText(b)}</span>
        </p>
        {b.byProvider.length > 1 ? (
          <dl className="app-kv" data-testid="cloud-budget-providers">
            {b.byProvider.map((p) => (
              <BudgetRow key={p.provider} row={p} />
            ))}
          </dl>
        ) : null}
        <p className="app-foot-text">
          {t('forecastFromTheUsage', {
            eur: formatEur(b.projectedEur),
            v: b.hardStop ? t('hardLimitAt100') : '.',
          })}
        </p>
        {editable ? <BudgetForm budget={b} /> : null}
      </div>
    </Tile>
  );
}

function BudgetRow({ row }: { row: CloudBudget['byProvider'][number] }): ReactElement {
  const t = useT(cloudDict);
  return (
    <>
      <dt>{providerLabel(row.provider)}</dt>
      <dd>
        {t('forecastServers', {
          eur: formatEur(row.monthEur),
          eur2: formatEur(row.forecastEur),
          machines: row.machines,
        })}
      </dd>
    </>
  );
}

function BudgetForm({ budget: b }: { budget: CloudBudget }): ReactElement {
  const t = useT(cloudDict);
  const qc = useQueryClient();
  const [limit, setLimit] = useState(formatNumber(b.limitEur, 2));
  const [hardStop, setHardStop] = useState(b.hardStop);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: saveBudget,
    onSuccess: (next) => {
      qc.setQueryData<CloudOverview>(cloudKey, (old) => (old ? { ...old, budget: next } : old));
      void qc.invalidateQueries({ queryKey: cloudKey });
      setLimit(formatNumber(next.limitEur, 2));
      setHardStop(next.hardStop);
      setNotice(t('saved'));
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    setNotice(null);
    const n = parseNumber(limit);
    if (!Number.isFinite(n) || n < 1 || n > 10_000) {
      setError(t('amountFrom1To'));
      return;
    }
    setError(null);
    const body: { limitEur?: number; hardStop?: boolean } = {};
    const rounded = Math.round(n * 100) / 100;
    if (Math.abs(rounded - b.limitEur) > 0.001) body.limitEur = rounded;
    if (hardStop !== b.hardStop) body.hardStop = hardStop;
    if (body.limitEur === undefined && body.hardStop === undefined) {
      setNotice(t('nothingChanged'));
      return;
    }
    save.mutate(body);
  }

  const lifts =
    b.state === 'over' && (parseNumber(limit) > b.limitEur || (b.hardStop && !hardStop));
  const err =
    save.error && !isApiError(save.error, 'step_up_required') ? errorText(save.error) : null;
  return (
    <form className="hz-form" onSubmit={submit} noValidate data-testid="cloud-budget-form">
      <Field
        label={t('budgetMonthAllClouds')}
        mono
        inputMode="decimal"
        value={limit}
        onChange={(e) => {
          setLimit(e.target.value);
          setError(null);
          setNotice(null);
        }}
        error={error}
        autoComplete="off"
      />
      <Toggle
        label={t('hardLimitAt1002')}
        hint={t('noMoreOrdersRunning')}
        checked={hardStop}
        onChange={(v) => {
          setHardStop(v);
          setNotice(null);
        }}
      />
      {lifts ? <p className="app-foot-text">{t('theBudgetIsUsed')}</p> : null}
      {err ? <FormError title={err} /> : null}
      {notice ? <Alert tone="ok" title={notice} /> : null}
      <div className="hz-form-actions">
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? t('saving') : t('saveBudget')}
        </Button>
      </div>
    </form>
  );
}

import { FINANCE_MAX_GOALS, type GoalView } from '@hz/shared';
import type { ReactElement } from 'react';
import { Button, GoalFill, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import {
  SOURCE_LABEL,
  goalAmountText,
  goalForecast,
  goalImageUrl,
  goalStatus,
} from '../../lib/finance.js';
import { useImageVersion } from './imageVersion.js';
import { useT } from '../../i18n/dict.js';
import { financeDict } from './i18n.js';

/** Sparziele: one card per goal with the picture that fills up, amount and forecast. */
export function GoalsTile({
  goals,
  error,
  currency,
  onNew,
  onEdit,
  onDeposit,
}: {
  goals: GoalView[] | undefined;
  error: string | null;
  currency: string;
  onNew: () => void;
  onEdit: (g: GoalView) => void;
  onDeposit: (g: GoalView) => void;
}): ReactElement {
  const t = useT(financeDict);
  const active = (goals ?? []).filter((g) => !g.archived).sort((a, b) => a.order - b.order);
  const full = (goals?.length ?? 0) >= FINANCE_MAX_GOALS;
  return (
    <Tile
      title={t('savingsGoals')}
      icon="check"
      span={4}
      count={goals ? active.length : undefined}
      actions={
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          onClick={onNew}
          disabled={!goals || full}
          title={full ? t('atMostGoals', { FINANCE_MAX_GOALS }) : undefined}
        >
          {t('newGoal')}
        </Button>
      }
    >
      {error ? <FormError title={error} /> : null}
      {goals && active.length === 0 ? <p className="app-empty">{t('noSavingsGoalYet')}</p> : null}
      {active.length ? (
        <ul className="app-goals" data-testid="finance-goals">
          {active.map((g) => (
            <GoalCard
              key={g.id}
              goal={g}
              currency={currency}
              onEdit={() => onEdit(g)}
              onDeposit={() => onDeposit(g)}
            />
          ))}
        </ul>
      ) : null}
    </Tile>
  );
}

function GoalCard({
  goal: g,
  currency,
  onEdit,
  onDeposit,
}: {
  goal: GoalView;
  currency: string;
  onEdit: () => void;
  onDeposit: () => void;
}): ReactElement {
  const t = useT(financeDict);
  const version = useImageVersion(g.id);
  const st = goalStatus(g);
  const lines = goalForecast(g, currency);
  return (
    <li className="app-goal" data-testid={`goal-${g.id}`}>
      <div className="app-goal-head">
        <h3 className="app-goal-name">{g.name}</h3>
        {st ? <StatusDot status={st.status} label={st.label} /> : null}
      </div>
      <GoalFill
        progress={g.progress}
        preset={g.preset}
        imageUrl={g.hasImage ? goalImageUrl(g.id, version) : undefined}
        label={g.name}
        stale={g.sourceError !== null}
      />
      <p className="app-goal-amount hz-mono">{goalAmountText(g, currency)}</p>
      <div className="app-goal-notes">
        {lines.map((l) => (
          <p key={l} className="app-goal-note">
            {l}
          </p>
        ))}
        <p className="app-goal-source">{SOURCE_LABEL[g.source.kind]}</p>
      </div>
      <div className="app-goal-actions">
        {g.source.kind === 'manual' ? (
          <Button size="sm" icon="plus" onClick={onDeposit} aria-label={`${g.name}: Einzahlen`}>
            {t('deposit')}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onEdit} aria-label={`${g.name} bearbeiten`}>
          {t('edit')}
        </Button>
      </div>
    </li>
  );
}

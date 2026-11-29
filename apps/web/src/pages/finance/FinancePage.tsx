import type { FinanceOverview, GoalView } from '@hz/shared';
import { useState, type ReactElement } from 'react';
import { Alert, Badge, Button, Metric, MonthBars, StatusDot, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import {
  accountStatus,
  accountSub,
  categoryChange,
  currentMonth,
  financeErrorText,
  formatMoney,
  formatRate,
  formatSignedPercent,
  hintStatus,
  hintText,
  monthShort,
  monthTitle,
  moneyUnit,
  moneyValue,
  shiftMonth,
  useFinanceOverview,
  useFinanceSettings,
  useGoals,
} from '../../lib/finance.js';
import { formatTime } from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';
import { DepositDialog } from './DepositDialog.js';
import { FinanceSetupTile } from './FinanceSetupTile.js';
import { GoalDialog } from './GoalDialog.js';
import { GoalsTile } from './GoalsTile.js';

type GoalEdit = { kind: 'new' } | { kind: 'edit'; goal: GoalView } | null;

/**
 * /finance (M43, module finance): connection problems first, then the month in numbers,
 * the savings goals as pictures that fill up, 12 months, categories, accounts, hints, the
 * depot and at the end the connections. Without Firefly the setup guide comes first.
 */
export function FinancePage(): ReactElement | null {
  const now = useNow(60_000);
  const settings = useFinanceSettings();
  const configured = !!settings.data?.firefly.url && !!settings.data.firefly.tokenSet;
  const [month, setMonth] = useState<string | null>(null);
  // Always asked: with HZ_DEMO=1 the core answers with demo data while nothing is set up.
  const overview = useFinanceOverview(month, !!settings.data);
  const goals = useGoals();
  const [edit, setEdit] = useState<GoalEdit>(null);
  const [deposit, setDeposit] = useState<GoalView | null>(null);

  if (settings.isError && !settings.data) return <FormError title={errorText(settings.error)} />;
  if (!settings.data) return null;
  const s = settings.data;
  const ov = overview.data;
  // Numbers exist once Firefly is set up, or the core answers anyway (demo data).
  const hasData = configured || !!ov?.firefly.ok;
  const sourcesOn = {
    firefly: hasData,
    ghostfolio: (!!s.ghostfolio.url && s.ghostfolio.tokenSet) || !!ov?.portfolio,
  };
  const shown = ov?.month ?? month ?? currentMonth(now);
  const latest = currentMonth(now);

  const goalsTile = (
    <GoalsTile
      goals={goals.data}
      error={goals.isError ? errorText(goals.error) : null}
      currency={ov?.currency ?? 'EUR'}
      onNew={() => setEdit({ kind: 'new' })}
      onEdit={(goal) => setEdit({ kind: 'edit', goal })}
      onDeposit={setDeposit}
    />
  );

  return (
    <>
      <div className="hz-grid app-grid" data-testid="finance">
        {!hasData ? (
          <>
            <FinanceSetupTile settings={s} now={now} guideOpen />
            {goalsTile}
          </>
        ) : (
          <>
            {ov ? <ConnectionAlerts overview={ov} /> : null}
            {overview.isError && !ov ? (
              <div className="hz-span-4">
                <FormError title={errorText(overview.error)} />
              </div>
            ) : null}
            <MonthTile
              overview={ov}
              month={shown}
              canNext={shown < latest}
              onMonth={(m) => setMonth(m === latest ? null : m)}
            />
            {goalsTile}
            {ov ? (
              <>
                <YearTile overview={ov} onMonth={(m) => setMonth(m === latest ? null : m)} />
                <CategoriesTile overview={ov} />
                <AccountsTile overview={ov} now={now} />
                <HintsTile overview={ov} />
                {ov.portfolio ? <PortfolioTile overview={ov} /> : null}
              </>
            ) : null}
            <FinanceSetupTile settings={s} now={now} guideOpen={false} />
          </>
        )}
      </div>
      {edit ? (
        <GoalDialog
          goal={edit.kind === 'edit' ? edit.goal : null}
          sourcesOn={sourcesOn}
          onClose={() => setEdit(null)}
        />
      ) : null}
      {deposit ? <DepositDialog goal={deposit} onClose={() => setDeposit(null)} /> : null}
    </>
  );
}

/** Firefly or Ghostfolio not reachable: a crit line on top, the numbers below are older. */
function ConnectionAlerts({ overview: ov }: { overview: FinanceOverview }): ReactElement | null {
  const lines: string[] = [];
  if (!ov.firefly.ok) lines.push(`Firefly III: ${financeErrorText(ov.firefly.error)}`);
  if (!ov.ghostfolio.ok && ov.ghostfolio.error && ov.ghostfolio.error !== 'not_configured')
    lines.push(`Ghostfolio: ${financeErrorText(ov.ghostfolio.error)}`);
  if (!lines.length) return null;
  return (
    <div className="hz-span-4 app-stack" data-testid="finance-problems">
      {lines.map((l) => (
        <Alert key={l} tone="crit" title={l}>
          Die Zahlen unten sind vom letzten erfolgreichen Abruf. Zugang unten prüfen.
        </Alert>
      ))}
    </div>
  );
}

function MonthSwitch({
  month,
  canNext,
  onMonth,
}: {
  month: string;
  canNext: boolean;
  onMonth: (m: string) => void;
}): ReactElement {
  return (
    <div className="app-month" role="group" aria-label="Monat wählen">
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Vormonat: ${monthTitle(shiftMonth(month, -1))}`}
        onClick={() => onMonth(shiftMonth(month, -1))}
      >
        ←
      </Button>
      <span className="app-month-name" aria-live="polite" data-testid="finance-month">
        {monthTitle(month)}
      </span>
      <Button
        size="sm"
        variant="ghost"
        aria-label={`Nächster Monat: ${monthTitle(shiftMonth(month, 1))}`}
        disabled={!canNext}
        onClick={() => onMonth(shiftMonth(month, 1))}
      >
        →
      </Button>
    </div>
  );
}

function MonthTile({
  overview: ov,
  month,
  canNext,
  onMonth,
}: {
  overview: FinanceOverview | undefined;
  month: string;
  canNext: boolean;
  onMonth: (m: string) => void;
}): ReactElement {
  const cur = ov?.currency ?? 'EUR';
  const unit = moneyUnit(cur);
  const rateTone =
    ov?.savingsRate == null
      ? undefined
      : ov.savingsRate < 0
        ? 'crit'
        : ov.savingsRate >= 0.1
          ? 'ok'
          : 'warn';
  return (
    <Tile
      title={monthTitle(month)}
      icon="cpu"
      span={4}
      actions={<MonthSwitch month={month} canNext={canNext} onMonth={onMonth} />}
      footer={
        ov?.fetchedAt ? (
          <span>Stand {formatTime(new Date(ov.fetchedAt))} · Firefly III, nur lesend</span>
        ) : undefined
      }
    >
      {ov ? (
        <div className="app-finance-metrics" data-testid="finance-metrics">
          <Metric label="Kontostand" value={moneyValue(ov.balanceCents)} unit={unit} />
          <Metric label="Einnahmen" value={moneyValue(ov.incomeCents)} unit={unit} />
          <Metric label="Ausgaben" value={moneyValue(ov.expenseCents)} unit={unit} />
          <Metric
            label="Sparquote"
            value={formatRate(ov.savingsRate)}
            delta={`${ov.netCents >= 0 ? '+' : ''}${formatMoney(ov.netCents, cur)}`}
            deltaTone={rateTone}
            hint={ov.netCents >= 0 ? 'übrig' : 'Minus'}
          />
          {ov.portfolio ? (
            <Metric
              label="Vermögen"
              value={moneyValue(ov.netWorthCents)}
              unit={unit}
              hint="Konten + Depot"
            />
          ) : null}
        </div>
      ) : (
        <p className="app-empty">Lade Zahlen aus Firefly III …</p>
      )}
    </Tile>
  );
}

function YearTile({
  overview: ov,
  onMonth,
}: {
  overview: FinanceOverview;
  onMonth: (m: string) => void;
}): ReactElement {
  const idx = ov.months.findIndex((m) => m.month === ov.month);
  return (
    <Tile title="12 Monate" icon="cpu" span={2}>
      {ov.months.length ? (
        <MonthBars
          months={ov.months.map((m) => ({
            label: monthShort(m.month),
            title: monthTitle(m.month),
            income: m.incomeCents,
            expense: m.expenseCents,
          }))}
          activeIndex={idx >= 0 ? idx : undefined}
          onSelect={(i) => {
            const m = ov.months[i];
            if (m) onMonth(m.month);
          }}
          formatValue={(c) => formatMoney(c, ov.currency)}
        />
      ) : (
        <p className="app-empty">Noch keine Buchungen.</p>
      )}
    </Tile>
  );
}

function CategoriesTile({ overview: ov }: { overview: FinanceOverview }): ReactElement {
  const max = Math.max(1, ...ov.categories.map((c) => c.expenseCents));
  return (
    <Tile title="Ausgaben nach Kategorie" icon="cpu" span={2} count={ov.categories.length}>
      {ov.categories.length ? (
        <ul className="app-cats" data-testid="finance-categories">
          {ov.categories.map((c) => {
            const ch = categoryChange(c.expenseCents, c.prevExpenseCents);
            return (
              <li key={c.name} className="app-cat">
                <span className="app-cat-name">{c.name}</span>
                <span className="app-cat-val hz-mono">
                  {formatMoney(c.expenseCents, ov.currency)}
                </span>
                <span
                  className={`app-cat-delta hz-delta${ch.tone ? ` hz-delta-${ch.tone}` : ''}`}
                  title={ch.sr}
                >
                  <span aria-hidden="true">{ch.text}</span>
                  <span className="hz-sr">{ch.sr}</span>
                </span>
                <span className="app-cat-bar" aria-hidden="true">
                  <i style={{ width: `${Math.round((c.expenseCents / max) * 100)}%` }} />
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="app-empty">Keine Ausgaben im {monthTitle(ov.month)}.</p>
      )}
    </Tile>
  );
}

function AccountsTile({
  overview: ov,
  now,
}: {
  overview: FinanceOverview;
  now: Date;
}): ReactElement {
  const stale = ov.accounts.filter((a) => a.stale).length;
  return (
    <Tile
      title="Konten"
      icon="lock"
      span={2}
      count={ov.accounts.length}
      status={stale ? 'warn' : undefined}
      statusLabel={stale ? `${stale} Abgleich prüfen` : undefined}
    >
      {ov.accounts.length ? (
        <ul className="app-accounts" data-testid="finance-accounts">
          {ov.accounts.map((a) => {
            const st = accountStatus(a);
            return (
              <li key={a.id} className="app-account">
                <StatusDot status={st.status} label={st.label} hideLabel />
                <span className="app-account-main">
                  <span className="app-account-name">{a.name}</span>
                  <span className="app-account-sub">{accountSub(a, now)}</span>
                </span>
                {a.stale ? <Badge tone="warn">Abgleich prüfen</Badge> : null}
                <span className="app-account-val hz-mono">
                  {formatMoney(a.balanceCents, a.currency)}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="app-empty">Keine Konten in Firefly III.</p>
      )}
    </Tile>
  );
}

function HintsTile({ overview: ov }: { overview: FinanceOverview }): ReactElement {
  return (
    <Tile title="Hinweise" icon="bell" span={2} count={ov.hints.length || undefined}>
      {ov.hints.length ? (
        <ul className="app-hints" data-testid="finance-hints">
          {ov.hints.map((h, i) => {
            const st = hintStatus(h);
            return (
              <li key={`${h.kind}-${h.subject ?? ''}-${i}`} className="app-hint">
                <StatusDot status={st} />
                <span>{hintText(h, ov.month, ov.currency)}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="app-empty">Keine Auffälligkeiten im {monthTitle(ov.month)}.</p>
      )}
    </Tile>
  );
}

function PortfolioTile({ overview: ov }: { overview: FinanceOverview }): ReactElement | null {
  const p = ov.portfolio;
  if (!p) return null;
  const gain = p.valueCents - p.investedCents;
  return (
    <Tile
      title="Depot"
      icon="cpu"
      span={2}
      status={ov.ghostfolio.ok ? undefined : 'off'}
      statusLabel={ov.ghostfolio.ok ? undefined : 'Stand veraltet'}
      footer={<span>Ghostfolio · Kurse über Yahoo Finance</span>}
    >
      <div className="app-metrics" data-testid="finance-portfolio">
        <Metric label="Depotwert" value={moneyValue(p.valueCents)} unit={moneyUnit(p.currency)} />
        <Metric
          label="Eingezahlt"
          value={moneyValue(p.investedCents)}
          unit={moneyUnit(p.currency)}
        />
        <Metric
          label="Entwicklung"
          value={p.performance === null ? '—' : formatSignedPercent(p.performance)}
          delta={`${gain >= 0 ? '+' : ''}${formatMoney(gain, p.currency)}`}
          deltaTone={gain >= 0 ? 'ok' : 'crit'}
        />
      </div>
    </Tile>
  );
}

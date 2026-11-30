import type {
  CloudBudget,
  CloudMachine,
  CloudMachineUpdateRequest,
  CloudOverview,
} from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import {
  CLOUD_TARGET,
  budgetText,
  cloudConflict,
  cloudKey,
  fetchCloud,
  formatEurHour,
  MACHINE_PARAM,
  startMachine,
  stopMachine,
  updateMachine,
  useCloudOverview,
  validateMachine,
  type MachineErrors,
} from '../../lib/cloud.js';
import { useGames } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { isModuleOn } from '../../lib/modules.js';
import { useModules } from '../../lib/useModules.js';
import { useNow } from '../../lib/useNow.js';
import { AzureTile } from './AzureTile.js';
import { BudgetTile } from './BudgetTile.js';
import { DeleteMachineDialog } from './DeleteMachineDialog.js';
import { MachinesTile, type MachineAction } from './MachinesTile.js';
import { OrderFields } from './OrderFields.js';
import { ProviderOrderTile } from './ProviderOrderTile.js';
import { ProviderTile } from './ProviderTile.js';
import { useMachineOrder } from './useMachineOrder.js';
import { useT } from '../../i18n/dict.js';
import { cloudDict } from './i18n.js';

export { BudgetTile } from './BudgetTile.js';

/**
 * /cloud (M22, module cloud; M33: budget over all clouds and the provider modules): problems first (budget, Azure errors), then the machines
 * with state, costs and actions, then the Azure account and the order form.
 */
export function CloudPage(): ReactElement | null {
  const t = useT(cloudDict);
  const qc = useQueryClient();
  const overview = useCloudOverview();
  const modules = useModules();
  const games = useGames(isModuleOn(modules, 'games'));
  const [params] = useSearchParams();
  const focusId = params.get(MACHINE_PARAM);
  const now = useNow(30_000);
  const [deleting, setDeleting] = useState<CloudMachine | null>(null);
  const [overBudgetStart, setOverBudgetStart] = useState<CloudMachine | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);

  const replace = (m: CloudMachine): void => {
    qc.setQueryData<CloudOverview>(cloudKey, (old) =>
      old ? { ...old, machines: old.machines.map((x) => (x.id === m.id ? m : x)) } : old,
    );
    void qc.invalidateQueries({ queryKey: cloudKey });
  };

  const act = useMutation({
    mutationFn: async (v: { m: CloudMachine; action: 'start' | 'stop'; overBudget?: boolean }) =>
      v.action === 'start' ? startMachine(v.m.id, v.overBudget ?? false) : stopMachine(v.m.id),
    onMutate: () => setRowError(null),
    onSuccess: (m) => {
      setOverBudgetStart(null);
      replace(m);
    },
    onError: async (err, v) => {
      if (isApiError(err, 'step_up_required')) return;
      if (v.action === 'start' && !v.overBudget && isApiError(err) && err.status === 409) {
        const fresh = await qc
          .fetchQuery({
            queryKey: cloudKey,
            queryFn: ({ signal }) => fetchCloud(signal),
            staleTime: 0,
          })
          .catch(() => undefined);
        const budget = fresh?.budget ?? overview.data?.budget;
        if (cloudConflict(err, budget ? { budget } : {}) === 'budget') {
          setOverBudgetStart(v.m);
          return;
        }
      }
      setOverBudgetStart(null);
      setRowError({ id: v.m.id, text: errorText(err) });
    },
  });

  const idle = useMutation({
    mutationFn: (v: { m: CloudMachine; body: CloudMachineUpdateRequest }) =>
      updateMachine(v.m.id, v.body),
    onMutate: () => setRowError(null),
    onSuccess: replace,
    onError: (err, v) => {
      if (isApiError(err, 'step_up_required')) return;
      setRowError({ id: v.m.id, text: errorText(err) });
    },
  });

  function onAction(m: CloudMachine, action: MachineAction): void {
    if (action === 'delete') setDeleting(m);
    else act.mutate({ m, action });
  }

  if (overview.isError && !overview.data) return <FormError title={errorText(overview.error)} />;
  if (!overview.data) return null;
  const data = overview.data;

  return (
    <>
      <div className="hz-grid app-grid">
        <MachinesTile
          machines={data.machines}
          games={games.data}
          focusId={focusId}
          pendingId={
            act.isPending ? act.variables.m.id : idle.isPending ? idle.variables.m.id : null
          }
          rowError={rowError}
          onAction={onAction}
          onIdle={(m, minutes) => idle.mutate({ m, body: { idleMinutes: minutes } })}
          onUpdate={(m, body) => idle.mutate({ m, body })}
        />
        <BudgetTile budget={data.budget} editable />
        <AzureTile settings={data.azure} now={now} />
        {data.providers.map((p) => (
          <ProviderTile key={p.provider} settings={p} now={now} />
        ))}
        {data.azure.status === 'ok' ? (
          <OrderTile overview={data} gamesOn={isModuleOn(modules, 'games')} />
        ) : (
          <Tile title={t('orderAServer')} icon="plus" span={4}>
            <p className="app-empty">{t('orderingWorksOnceThe')}</p>
          </Tile>
        )}
        <ProviderOrderTile overview={data} />
      </div>
      {deleting ? (
        <DeleteMachineDialog machine={deleting} onClose={() => setDeleting(null)} />
      ) : null}
      {overBudgetStart ? (
        <OverBudgetDialog
          machine={overBudgetStart}
          budget={data.budget}
          busy={act.isPending}
          onConfirm={() => act.mutate({ m: overBudgetStart, action: 'start', overBudget: true })}
          onClose={() => setOverBudgetStart(null)}
        />
      ) : null}
    </>
  );
}

function OverBudgetDialog({
  machine,
  budget,
  busy,
  onConfirm,
  onClose,
}: {
  machine: CloudMachine;
  budget: CloudBudget;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}): ReactElement {
  const t = useT(cloudDict);
  return (
    <Dialog open onClose={onClose} title={t('startDespiteTheBudget', { name: machine.name })}>
      <div className="hz-dialog-body">
        <p className="hz-dialog-text">
          {t('whileTheServerRuns', {
            budgetText: budgetText(budget),
            eurHour: formatEurHour(machine.cost.runningEurPerHour),
          })}
        </p>
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{t('cancel')}</Button>
          <Button
            variant="danger"
            icon="play"
            disabled={busy}
            onClick={onConfirm}
            data-autofocus=""
          >
            {t('startAnyway')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Order without a game: same fields as in the gameserver form. */
function OrderTile({
  overview,
  gamesOn,
}: {
  overview: CloudOverview;
  gamesOn: boolean;
}): ReactElement {
  const t = useT(cloudDict);
  const [, setParams] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [errors, setErrors] = useState<MachineErrors>({});
  const order = useMachineOrder({
    region: overview.azure.region,
    name: '',
    gameRamGb: 0,
    overview,
    onCreated: (m) => {
      setOpen(false);
      setParams((p) => {
        const next = new URLSearchParams(p);
        next.set(MACHINE_PARAM, m.id);
        return next;
      });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = validateMachine(
      order.draft,
      overview.machines.map((m) => m.name),
    );
    setErrors(res.ok ? {} : res.errors);
    if (!res.ok || !order.ready) return;
    order.submit();
  }

  return (
    <Tile
      title={t('orderAServer')}
      icon="plus"
      span={4}
      actions={
        open ? null : (
          <Button size="sm" icon="plus" onClick={() => setOpen(true)}>
            {t('orderAServerWithout')}
          </Button>
        )
      }
    >
      {open ? (
        <form className="hz-form" onSubmit={submit} noValidate>
          <OrderFields
            order={order}
            budget={overview.budget}
            errors={errors}
            onNameTyped={() => setErrors(({ name: _drop, ...rest }) => rest)}
          />
          <div className="hz-form-actions">
            <Button onClick={() => setOpen(false)}>{t('cancel')}</Button>
            <Button
              variant="primary"
              type="submit"
              icon="cloud"
              disabled={!order.ready || order.pending}
            >
              {order.pending ? t('ordering') : t('order')}
            </Button>
          </div>
        </form>
      ) : (
        <p className="app-text">
          {t('usuallyYouOrderA')}
          {gamesOn ? (
            <>
              {', '}
              <Link to={`/games/new?server=${encodeURIComponent(CLOUD_TARGET)}`}>
                {t('gameServerOnA')}
              </Link>
            </>
          ) : null}
          {t('hereItAlsoWorks')}
        </p>
      )}
    </Tile>
  );
}

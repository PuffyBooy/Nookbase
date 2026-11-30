import {
  CLOUD_IDLE_MINUTES_DEFAULT,
  OCI_BOOT_GB,
  type CloudExtraProvider,
  type CloudMachine,
  type CloudOverview,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import { useSearchParams } from 'react-router';
import { Alert, Button, Tile } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import {
  MACHINE_PARAM,
  cloudConflict,
  cloudKey,
  createMachine,
  formatEurHour,
  regionLabel,
  samePrice,
  type CloudConflict,
} from '../../lib/cloud.js';
import {
  BILLED_WHILE_OFF_TEXT,
  USD_NOTE,
  fetchProviderPrices,
  providerMachineBody,
  providerName,
  providerPricesKey,
  providerSizeOptions,
  validateProviderDraft,
  type ProviderDraft,
  type ProviderDraftErrors,
} from '../../lib/cloud-providers.js';
import { errorText } from '../../lib/errors.js';
import { AutoOffFields } from './AutoOffFields.js';
import { CostBox } from './OrderFields.js';

function emptyDraft(provider: CloudExtraProvider, region: string): ProviderDraft {
  return {
    provider,
    name: '',
    size: '',
    region,
    diskGb: 50,
    publicIp: true,
    idleMinutes: String(CLOUD_IDLE_MINUTES_DEFAULT),
    protected: false,
    offAt: '',
    offDays: [],
  };
}

/**
 * M33: order a server at Hetzner, DigitalOcean, Vultr or Oracle (only providers with a
 * working account). Same rules as Azure: the shown price is confirmed, over budget a
 * second tick and a code. The agent comes with cloud-init and joins over Tailscale.
 */
export function ProviderOrderTile({ overview }: { overview: CloudOverview }): ReactElement | null {
  const ready = overview.providers.filter((p) => p.status === 'ok');
  const [open, setOpen] = useState(false);
  const first = ready[0];
  if (!first) return null;
  return (
    <Tile
      title="Server bei anderen Anbietern"
      icon="plus"
      span={4}
      actions={
        open ? null : (
          <Button size="sm" icon="plus" onClick={() => setOpen(true)}>
            Server bestellen
          </Button>
        )
      }
    >
      {open ? (
        <ProviderOrderForm overview={overview} onDone={() => setOpen(false)} />
      ) : (
        <p className="app-text">
          Verbunden: {ready.map((p) => providerName(p.provider)).join(', ')}. Der Server holt sich
          den Agent per cloud-init und kommt über Tailscale in die Zentrale, nichts davon ist
          öffentlich.
        </p>
      )}
    </Tile>
  );
}

function ProviderOrderForm({
  overview,
  onDone,
}: {
  overview: CloudOverview;
  onDone: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const [, setParams] = useSearchParams();
  const ready = overview.providers.filter((p) => p.status === 'ok');
  const start = ready[0];
  const [draft, setDraft] = useState<ProviderDraft>(() =>
    emptyDraft(start?.provider ?? 'hetzner', start?.region ?? ''),
  );
  const [errors, setErrors] = useState<ProviderDraftErrors>({});
  const [confirmedEur, setConfirmedEur] = useState<number | null>(null);
  const [overBudget, setOverBudget] = useState(false);
  const [conflict, setConflict] = useState<CloudConflict | null>(null);

  const q = {
    region: draft.region,
    diskGb: draft.provider === 'oracle' ? draft.diskGb : undefined,
    publicIp: draft.publicIp,
  };
  const prices = useQuery({
    queryKey: providerPricesKey(draft.provider, q),
    queryFn: ({ signal }) => fetchProviderPrices(draft.provider, q, signal),
    staleTime: 60_000,
  });
  const options = useMemo(
    () => (prices.data ? providerSizeOptions(prices.data.sizes, 0) : []),
    [prices.data],
  );
  const chosen = options.find((o) => o.size === draft.size && !o.disabledReason);
  const selected = chosen ?? options.find((o) => !o.disabledReason);
  const size = selected?.size ?? '';
  const shownEur = selected?.cost.runningEurPerHour;
  const confirmed =
    confirmedEur !== null && shownEur !== undefined && samePrice(confirmedEur, shownEur);
  const needsOverBudget = overview.budget.state === 'over' || conflict === 'budget';
  const settings = ready.find((p) => p.provider === draft.provider);

  const create = useMutation({
    mutationFn: (eur: number) =>
      createMachine(
        providerMachineBody({ ...draft, size }, eur, { overBudget: needsOverBudget && overBudget }),
      ),
    onMutate: () => setConflict(null),
    onSuccess: (m: CloudMachine) => {
      void qc.invalidateQueries({ queryKey: cloudKey });
      onDone();
      setParams((p) => {
        const next = new URLSearchParams(p);
        next.set(MACHINE_PARAM, m.id);
        return next;
      });
    },
    onError: async (err, eur) => {
      if (!isApiError(err) || err.status !== 409) return;
      const fresh = await prices.refetch();
      const current =
        err.currentEurPerHour ??
        fresh.data?.sizes.find((s) => s.size === size)?.cost.runningEurPerHour;
      const kind = cloudConflict(err, {
        confirmed: eur,
        ...(current !== undefined ? { current } : {}),
        budget: overview.budget,
      });
      setConflict(kind);
      if (kind === 'price') setConfirmedEur(null);
      if (kind === 'budget') setOverBudget(false);
    },
  });

  const set = (patch: Partial<ProviderDraft>): void => {
    setDraft((d) => ({ ...d, ...patch }));
    setErrors({});
    if (!('name' in patch) && !('idleMinutes' in patch)) setConflict(null);
  };

  function submit(e: FormEvent): void {
    e.preventDefault();
    const res = validateProviderDraft(
      { ...draft, size },
      overview.machines.map((m) => m.name),
    );
    setErrors(res.ok ? {} : res.errors);
    if (!res.ok || shownEur === undefined || !confirmed) return;
    if (needsOverBudget && !overBudget) return;
    create.mutate(shownEur);
  }

  const regions = prices.data?.regions ?? [{ id: draft.region, label: regionLabel(draft.region) }];
  const canSubmit =
    !!selected && confirmed && (!needsOverBudget || overBudget) && !create.isPending;
  const err =
    create.error &&
    conflict !== 'price' &&
    conflict !== 'budget' &&
    !isApiError(create.error, 'step_up_required')
      ? errorText(create.error)
      : null;

  return (
    <form className="hz-form" onSubmit={submit} noValidate data-testid="provider-order">
      <div className="app-fields">
        <SelectField
          label="Anbieter"
          value={draft.provider}
          onChange={(e) => {
            const p = e.target.value as CloudExtraProvider;
            const s = ready.find((x) => x.provider === p);
            set({ provider: p, region: s?.region ?? '', size: '' });
            setConfirmedEur(null);
          }}
          options={ready.map((p) => ({ value: p.provider, label: providerName(p.provider) }))}
        />
        <Field
          label="Name des Servers"
          mono
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          hint="Name beim Anbieter und Hostname im Tailnet"
          error={errors.name}
          maxLength={32}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <SelectField
          label="Größe"
          value={size}
          onChange={(e) => set({ size: e.target.value })}
          options={
            options.length
              ? options.map((o) => ({
                  value: o.size,
                  label: o.label,
                  disabled: o.disabledReason !== null,
                }))
              : [
                  {
                    value: '',
                    label: prices.isLoading ? 'Preise werden geladen …' : 'Keine Größen',
                  },
                ]
          }
          error={errors.size}
        />
        <SelectField
          label="Region"
          value={draft.region}
          onChange={(e) => set({ region: e.target.value })}
          options={regions.map((r) => ({ value: r.id, label: r.label }))}
        />
        {draft.provider === 'oracle' ? (
          <SelectField
            label="Boot-Volume"
            value={String(draft.diskGb)}
            onChange={(e) => set({ diskGb: Number(e.target.value) as ProviderDraft['diskGb'] })}
            options={OCI_BOOT_GB.map((n) => ({ value: String(n), label: `${n} GB` }))}
            hint="Bis 200 GB im Free-Tier, kostet sonst auch im Schlaf."
          />
        ) : null}
        <Field
          label="Schlafen nach … Min ohne Spiel"
          mono
          inputMode="numeric"
          value={draft.idleMinutes}
          onChange={(e) => set({ idleMinutes: e.target.value })}
          hint="0 = nie."
          error={errors.idleMinutes}
          autoComplete="off"
        />
      </div>
      <AutoOffFields
        offAt={draft.offAt}
        offDays={draft.offDays}
        error={errors.offAt}
        onChange={(v) => set(v)}
      />
      <label className="app-check">
        <input
          type="checkbox"
          checked={draft.publicIp}
          onChange={(e) => set({ publicIp: e.target.checked })}
        />
        <span>
          Öffentliche IP für Freunde (nur die Spiel-Ports sind offen, nie SSH). Ohne nur über
          Tailscale.
        </span>
      </label>
      <label className="app-check">
        <input
          type="checkbox"
          checked={draft.protected}
          onChange={(e) => set({ protected: e.target.checked })}
        />
        <span>Löschschutz: Löschen geht erst, nachdem der Schutz mit Code entfernt wurde</span>
      </label>
      {prices.data?.fetchedAt === null ? (
        <p className="app-foot-text">
          Preise aus der eingebauten Tabelle vom {prices.data.priceDate} (ohne USt.).
        </p>
      ) : null}
      {draft.provider === 'digitalocean' || draft.provider === 'vultr' ? (
        <p className="app-foot-text">{USD_NOTE}</p>
      ) : null}
      {settings?.billedWhileOff ? <p className="app-foot-text">{BILLED_WHILE_OFF_TEXT}</p> : null}
      {prices.error ? <FormError title={errorText(prices.error)} /> : null}
      <CostBox order={{ selected }} budget={overview.budget} />
      {conflict === 'price' && shownEur !== undefined ? (
        <Alert tone="warn" title={`Preis hat sich geändert: jetzt ${formatEurHour(shownEur)}.`}>
          Bitte den neuen Preis bestätigen.
        </Alert>
      ) : null}
      {needsOverBudget ? (
        <Alert tone="crit" title="Cloud-Budget aufgebraucht.">
          Eine Bestellung geht nur mit ausdrücklicher Bestätigung und Code.
        </Alert>
      ) : null}
      <label className="app-check">
        <input
          type="checkbox"
          checked={confirmed}
          disabled={shownEur === undefined || create.isPending}
          onChange={(e) =>
            setConfirmedEur(e.target.checked && shownEur !== undefined ? shownEur : null)
          }
          required
        />
        <span>
          {shownEur !== undefined
            ? `Ich bestelle diesen Server für ca. ${formatEurHour(shownEur)} bei ${providerName(draft.provider)}`
            : `Ich bestelle diesen Server bei ${providerName(draft.provider)}`}
        </span>
      </label>
      {needsOverBudget ? (
        <label className="app-check">
          <input
            type="checkbox"
            checked={overBudget}
            disabled={create.isPending}
            onChange={(e) => setOverBudget(e.target.checked)}
          />
          <span>Trotz aufgebrauchtem Budget bestellen</span>
        </label>
      ) : null}
      {err ? <FormError title={err} /> : null}
      <div className="hz-form-actions">
        <Button onClick={onDone}>Abbrechen</Button>
        <Button variant="primary" type="submit" icon="cloud" disabled={!canSubmit}>
          {create.isPending ? 'Wird bestellt …' : 'Bestellen'}
        </Button>
      </div>
    </form>
  );
}

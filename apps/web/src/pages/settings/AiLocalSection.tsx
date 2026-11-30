import { useT } from '../../i18n/dict.js';
import { settingsAiDict } from './i18n-ai.js';
import {
  LOCAL_AI_APP_ID,
  LOCAL_AI_ROUTING_LABELS,
  LOCAL_AI_ROUTINGS,
  type LocalAiCheck,
  type LocalAiModelId,
  type LocalAiRouting,
  type LocalAiStatus,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button, StatusDot } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import {
  benchmarkLocalAi,
  benchStatus,
  checkLocalAi,
  dataLine,
  fetchLocalAi,
  installLocalAi,
  localAiKey,
  localBusy,
  localStateStatus,
  mbText,
  modelLine,
  removeLocalAi,
  saveLocalRouting,
  switchLocalModel,
  verdictStatus,
} from '../../lib/ai-local.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatDateTime } from '../../lib/format.js';
import { aiUsageKey } from '../../lib/suggestions.js';

/**
 * Einstellungen → KI → "Lokale KI" (M36). Optional: nothing happens without a
 * click. Check first, then install (step-up), then measure. No own nav entry.
 */
export function AiLocalSection(): ReactElement {
  const t = useT(settingsAiDict);
  const status = useQuery({
    queryKey: localAiKey,
    queryFn: ({ signal }) => fetchLocalAi(signal),
    refetchInterval: (q) => (q.state.data && localBusy(q.state.data.state) ? 3000 : false),
  });
  const s = status.data;
  return (
    <section className="app-stack" aria-labelledby="ki-lokal">
      <h3 id="ki-lokal" className="hz-label app-subhead">
        {t('localAi')}
      </h3>
      {status.isError ? <FormError title={errorText(status.error)} /> : null}
      {!s && !status.isError ? <p className="app-empty">{t('loading')}</p> : null}
      {s && s.state === 'none' ? <LocalSetup s={s} /> : null}
      {s && s.state !== 'none' ? <LocalInstalled s={s} /> : null}
    </section>
  );
}

function LocalSetup({ s }: { s: LocalAiStatus }): ReactElement {
  const t = useT(settingsAiDict);
  const qc = useQueryClient();
  const servers = useServers();
  const list = (servers.data ?? []).filter((x) => x.agentVersion !== null);
  const [serverId, setServerId] = useState('');
  const [model, setModel] = useState<LocalAiModelId | ''>('');
  const check = useMutation({
    mutationFn: checkLocalAi,
    onSuccess: (c) => setModel(c.recommended ?? ''),
  });
  const install = useMutation({
    mutationFn: installLocalAi,
    onSuccess: (next) => qc.setQueryData(localAiKey, next),
  });
  const chosen = serverId || list[0]?.id || '';
  const c = check.data && check.data.serverId === chosen ? check.data : null;
  const installError = shownError(install.error);
  return (
    <div className="app-stack">
      <p className="app-text">{t('localText')}</p>
      <div className="app-fields">
        <SelectField
          label={t('server')}
          value={chosen}
          onChange={(e) => {
            setServerId(e.target.value);
            setModel('');
            check.reset();
          }}
          options={list.map((x) => ({ value: x.id, label: x.name }))}
        />
      </div>
      <div className="app-actions">
        <Button
          size="sm"
          variant="ghost"
          disabled={!chosen || check.isPending}
          onClick={() => check.mutate(chosen)}
        >
          {check.isPending ? t('checking') : t('checkPerf')}
        </Button>
      </div>
      {check.error ? <FormError title={errorText(check.error)} /> : null}
      {c ? <CheckResult c={c} /> : null}
      {c && c.verdict !== 'too_weak' ? (
        <form
          className="hz-form"
          noValidate
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (model) install.mutate({ serverId: c.serverId, model });
          }}
        >
          <SelectField
            label={t('model')}
            value={model}
            onChange={(e) => {
              const m = c.fits.find((x) => x === e.target.value);
              if (m) setModel(m);
            }}
            options={s.models.map((m) => ({
              value: m.id,
              label: `${modelLine(m)}${m.id === c.recommended ? t('recommended') : ''}`,
              disabled: !c.fits.includes(m.id),
            }))}
            hint={t('modelHint')}
          />
          <p className="app-text">
            {t('installText', { app: LOCAL_AI_APP_ID, server: c.serverName })}
          </p>
          {installError ? <FormError title={installError} /> : null}
          <div className="hz-form-actions">
            <Button type="submit" disabled={!model || install.isPending}>
              {install.isPending ? 'Startet …' : 'Installieren'}
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}

function CheckResult({ c }: { c: LocalAiCheck }): ReactElement {
  const t = useT(settingsAiDict);
  const v = verdictStatus(c.verdict);
  return (
    <div className="app-stack">
      <p className="app-cost-budget">
        <StatusDot status={v.status} label={v.label} pulse={false} />
        {c.serverName}
      </p>
      <dl className="app-kv">
        <dt>{t('cores')}</dt>
        <dd>{c.cores ?? t('unknown')}</dd>
        <dt>AVX2</dt>
        <dd>{c.avx2 === null ? t('unknown') : c.avx2 ? t('yes') : t('no')}</dd>
        <dt>{t('ramFree')}</dt>
        <dd>{t('ofTotal', { free: mbText(c.freeRamMb), total: mbText(c.totalRamMb) })}</dd>
        <dt>{t('diskFree')}</dt>
        <dd>{mbText(c.freeDiskMb)}</dd>
      </dl>
      <ul className="app-suggestion-evidence">
        {c.reasons.map((r) => (
          <li key={r}>{r}</li>
        ))}
      </ul>
      {c.verdict === 'too_weak' ? (
        <Alert tone="warn" title={t('tooWeak')}>
          {t('cloudStays')}
        </Alert>
      ) : null}
    </div>
  );
}

function LocalInstalled({ s }: { s: LocalAiStatus }): ReactElement {
  const t = useT(settingsAiDict);
  const qc = useQueryClient();
  const st = localStateStatus(s.state);
  const [routing, setRouting] = useState<LocalAiRouting>(s.routing);
  const [model, setModel] = useState<LocalAiModelId | ''>(s.model ?? '');
  const [removing, setRemoving] = useState(false);
  const onStatus = (next: LocalAiStatus) => {
    qc.setQueryData(localAiKey, next);
    void qc.invalidateQueries({ queryKey: aiUsageKey });
    void qc.invalidateQueries({ queryKey: ['ai', 'preview'] });
  };
  const saveRouting = useMutation({ mutationFn: saveLocalRouting, onSuccess: onStatus });
  const switchModel = useMutation({ mutationFn: switchLocalModel, onSuccess: onStatus });
  const bench = useMutation({
    mutationFn: benchmarkLocalAi,
    onSuccess: () => void qc.invalidateQueries({ queryKey: localAiKey }),
  });
  const routingError = shownError(saveRouting.error);
  const b = s.benchmark;
  const ready = s.state === 'ready';
  return (
    <div className="app-stack">
      <p className="app-cost-budget">
        <StatusDot status={st.status} label={st.label} pulse={localBusy(s.state)} />
        {s.serverName ?? '—'}
      </p>
      <dl className="app-kv">
        <dt>{t('target')}</dt>
        <dd className="hz-mono">{s.host ?? '—'}</dd>
        <dt>{t('model')}</dt>
        <dd className="hz-mono">{s.model ?? '—'}</dd>
        <dt>{t('data')}</dt>
        <dd>{dataLine(s)}</dd>
      </dl>
      {s.lastError ? <Alert tone="crit" title={s.lastError} /> : null}
      {b ? (
        <p className="app-cost-budget">
          <StatusDot
            status={benchStatus(b.verdict)}
            label={b.verdict === 'ok' ? 'OK' : b.verdict === 'slow' ? t('slow') : t('tooSlow')}
            pulse={false}
          />
          {b.text} {t('measuredAt', { when: formatDateTime(new Date(b.at)) })}
        </p>
      ) : null}

      <form
        className="hz-form"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (routing !== s.routing) saveRouting.mutate(routing);
        }}
      >
        <SelectField
          label={t('order')}
          value={routing}
          onChange={(e) => {
            const v = LOCAL_AI_ROUTINGS.find((r) => r === e.target.value);
            if (v) setRouting(v);
          }}
          options={LOCAL_AI_ROUTINGS.map((r) => ({ value: r, label: LOCAL_AI_ROUTING_LABELS[r] }))}
          hint={s.cloudReady ? t('switchNeedsCode') : t('noFallback')}
        />
        {routingError ? <FormError title={routingError} /> : null}
        <div className="hz-form-actions">
          <Button type="submit" disabled={routing === s.routing || saveRouting.isPending}>
            {t('saveOrder')}
          </Button>
        </div>
      </form>

      <form
        className="hz-form"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (model && model !== s.model) switchModel.mutate(model);
        }}
      >
        <SelectField
          label={t('otherModel')}
          value={model}
          onChange={(e) => {
            const m = s.models.find((x) => x.id === e.target.value);
            if (m) setModel(m.id);
          }}
          options={s.models.map((m) => ({
            value: m.id,
            label: `${modelLine(m)}${s.pulled.includes(m.id) ? t('pulled') : ''}`,
          }))}
        />
        {switchModel.error ? <FormError title={errorText(switchModel.error)} /> : null}
        <div className="hz-form-actions">
          <Button
            type="submit"
            variant="ghost"
            disabled={!ready || !model || model === s.model || switchModel.isPending}
          >
            {t('loadModel')}
          </Button>
        </div>
      </form>

      <div className="app-actions">
        <Button
          size="sm"
          variant="ghost"
          disabled={!ready || bench.isPending || s.busy}
          onClick={() => bench.mutate()}
        >
          {bench.isPending ? 'Misst …' : 'Geschwindigkeit messen'}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={s.state === 'removing'}
          onClick={() => setRemoving(true)}
        >
          {t('removeLocal')}
        </Button>
      </div>
      {bench.error ? <FormError title={errorText(bench.error)} /> : null}
      {removing ? <RemoveDialog onDone={onStatus} onClose={() => setRemoving(false)} /> : null}
    </div>
  );
}

function RemoveDialog({
  onDone,
  onClose,
}: {
  onDone: (s: LocalAiStatus) => void;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsAiDict);
  const [typed, setTyped] = useState('');
  const del = useMutation({
    mutationFn: () => removeLocalAi(typed.trim()),
    onSuccess: (next) => {
      onDone(next);
      onClose();
    },
  });
  const match = typed.trim() === LOCAL_AI_APP_ID;
  const err = shownError(del.error);
  return (
    <Dialog open onClose={onClose} title={t('removeLocalQ')} dismissable={false}>
      <form
        className="hz-dialog-body"
        noValidate
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (match && !del.isPending) del.mutate();
        }}
      >
        <p className="hz-dialog-text">
          {t('removeLocalPre')} <code>{LOCAL_AI_APP_ID}</code> {t('removeLocalPost')}
        </p>
        <Field
          label={t('folderName')}
          mono
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={LOCAL_AI_APP_ID}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-autofocus=""
        />
        {err ? <FormError title={err} /> : null}
        <div className="hz-dialog-foot">
          <Button type="button" onClick={onClose}>
            {t('cancel')}
          </Button>
          <Button type="submit" variant="danger" disabled={!match || del.isPending}>
            {del.isPending ? t('running') : t('remove')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

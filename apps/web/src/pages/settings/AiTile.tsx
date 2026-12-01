import { useT } from '../../i18n/dict.js';
import { settingsAiDict } from './i18n-ai.js';
import {
  AI_PROVIDERS,
  aiKeySchema,
  aiModelSchema,
  aiTimeSchema,
  type AiPreview,
  type AiProvider,
  type AiSettings,
  type AiSettingsUpdate,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { useLocation } from 'react-router';
import { Alert, Button, StatusDot, Tile, Toggle, UsageBar } from '@hz/ui';
import { ConfirmDialog, shownError } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { AiLocalSection } from './AiLocalSection.js';
import { errorText } from '../../lib/errors.js';
import { formatNumber } from '../../lib/format.js';
import {
  aiSettingsKey,
  aiUsageKey,
  deleteAiKey,
  fetchAiSettings,
  fetchAiUsage,
  previewAi,
  PROVIDER_LABEL,
  saveAiKey,
  saveAiSettings,
  testAi,
  usageLine,
  usageStatus,
} from '../../lib/suggestions.js';

/** "5", "2,50" -> number; null when not a valid amount 0..1000. */
export function parseBudget(raw: string): number | null {
  const s = raw.trim().replace(/\s*€$/, '').replace(',', '.');
  if (!/^\d{1,4}(?:\.\d{1,2})?$/.test(s)) return null;
  const v = Number(s);
  return v >= 0 && v <= 1000 ? v : null;
}

/** Only the fields that changed; provider resets the model on the core. */
export function settingsPatch(
  s: AiSettings,
  f: {
    provider: AiProvider;
    model: string;
    ollamaUrl: string;
    budgetEur: number;
    pseudonymize: boolean;
    autoEnabled: boolean;
    autoTime: string;
  },
): AiSettingsUpdate | null {
  const p: Record<string, unknown> = {};
  if (f.provider !== s.provider) p.provider = f.provider;
  else if (f.model.trim() !== s.model) p.model = f.model.trim();
  if (f.provider === 'ollama' && f.ollamaUrl.trim() !== (s.ollamaUrl ?? '')) {
    p.ollamaUrl = f.ollamaUrl.trim() || null;
  }
  if (f.budgetEur !== s.budgetEur) p.budgetEur = f.budgetEur;
  if (f.pseudonymize !== s.pseudonymize) p.pseudonymize = f.pseudonymize;
  if (f.autoEnabled !== s.autoAnalysis.enabled || f.autoTime !== s.autoAnalysis.time) {
    p.autoAnalysis = { enabled: f.autoEnabled, time: f.autoTime };
  }
  return Object.keys(p).length ? (p as AiSettingsUpdate) : null;
}

/** Einstellungen → KI (module ai). The key is write-only, shown as "gesetzt" afterwards. */
export function AiTile(): ReactElement {
  const t = useT(settingsAiDict);
  const settings = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => fetchAiSettings(signal),
  });
  const { hash } = useLocation();
  const anchor = useRef<HTMLDivElement>(null);
  const loaded = settings.data !== undefined;
  useEffect(() => {
    if (hash === '#ki' && loaded) anchor.current?.scrollIntoView({ block: 'start' });
  }, [hash, loaded]);
  return (
    <div id="ki" ref={anchor} className="app-anchor">
      {settings.data ? (
        <AiSettingsForm
          // A provider switch sets the model on the core: start the form fresh.
          key={`${settings.data.provider}:${settings.data.model}:${settings.data.ollamaUrl ?? ''}`}
          s={settings.data}
        />
      ) : (
        <Tile title={t('ai')} icon="check">
          {settings.isError ? (
            <FormError title={errorText(settings.error)} />
          ) : (
            <p className="app-empty">{t('loading')}</p>
          )}
        </Tile>
      )}
    </div>
  );
}

function AiSettingsForm({ s }: { s: AiSettings }): ReactElement {
  const t = useT(settingsAiDict);
  const qc = useQueryClient();
  const usage = useQuery({ queryKey: aiUsageKey, queryFn: ({ signal }) => fetchAiUsage(signal) });
  const [provider, setProvider] = useState<AiProvider>(s.provider);
  const [model, setModel] = useState(s.model);
  const [ollamaUrl, setOllamaUrl] = useState(s.ollamaUrl ?? '');
  const [budget, setBudget] = useState(formatNumber(s.budgetEur, 2));
  const [pseudonymize, setPseudonymize] = useState(s.pseudonymize);
  const [autoEnabled, setAutoEnabled] = useState(s.autoAnalysis.enabled);
  const [autoTime, setAutoTime] = useState(s.autoAnalysis.time);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [key, setKey] = useState('');
  const [keyError, setKeyError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [preview, setPreview] = useState(false);
  const [saved, setSaved] = useState(false);

  const onSettings = (next: AiSettings) => {
    qc.setQueryData(aiSettingsKey, next);
    void qc.invalidateQueries({ queryKey: aiUsageKey });
  };
  const save = useMutation({
    mutationFn: saveAiSettings,
    onSuccess: (next) => {
      onSettings(next);
      setSaved(true);
    },
  });
  const saveKey = useMutation({
    mutationFn: saveAiKey,
    onSuccess: (next) => {
      setKey('');
      onSettings(next);
    },
  });
  const removeKey = useMutation({
    mutationFn: deleteAiKey,
    onSuccess: (next) => {
      setRemoving(false);
      onSettings(next);
    },
  });
  const test = useMutation({
    mutationFn: testAi,
    onSuccess: () => void qc.invalidateQueries({ queryKey: aiUsageKey }),
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const next: Record<string, string> = {};
    const budgetEur = parseBudget(budget);
    if (budgetEur === null) next.budget = t('budgetErr');
    if (!aiModelSchema.safeParse(model.trim()).success) next.model = t('modelErr');
    if (!aiTimeSchema.safeParse(autoTime.trim()).success) next.time = t('timeErr');
    if (provider === 'ollama' && !ollamaUrl.trim()) next.ollama = t('ollamaErr');
    setErrors(next);
    if (Object.keys(next).length || budgetEur === null) return;
    const patch = settingsPatch(s, {
      provider,
      model,
      ollamaUrl,
      budgetEur,
      pseudonymize,
      autoEnabled,
      autoTime: autoTime.trim(),
    });
    if (patch) save.mutate(patch);
  }

  function submitKey(e: FormEvent): void {
    e.preventDefault();
    if (!aiKeySchema.safeParse(key.trim()).success) {
      setKeyError(t('keyErr'));
      return;
    }
    setKeyError(null);
    saveKey.mutate(key.trim());
  }

  const u = usage.data;
  const us = u ? usageStatus(u) : null;
  const needsKey = s.provider !== 'ollama';
  const saveError = shownError(save.error);
  const keySaveError = shownError(saveKey.error);
  return (
    <Tile
      title={t('ai')}
      icon="check"
      status={needsKey && !s.keySet ? 'off' : us?.status}
      statusLabel={needsKey && !s.keySet ? t('noKey') : us?.label}
    >
      <div className="app-stack">
        <p className="app-text">{t('aiText')}</p>
        <form className="hz-form" onSubmit={submit} noValidate>
          <div className="app-fields">
            <SelectField
              label={t('provider')}
              value={provider}
              onChange={(e) => {
                const v = AI_PROVIDERS.find((p) => p === e.target.value);
                if (v) setProvider(v);
                setSaved(false);
              }}
              options={AI_PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABEL[p] }))}
              hint={t('switchNeedsCode')}
            />
            <Field
              label={t('model')}
              mono
              value={provider === s.provider ? model : 'Standard des Anbieters'}
              disabled={provider !== s.provider}
              onChange={(e) => {
                setModel(e.target.value);
                setSaved(false);
              }}
              error={errors.model}
            />
            {provider === 'ollama' ? (
              <Field
                label={t('ollamaUrl')}
                mono
                value={ollamaUrl}
                onChange={(e) => {
                  setOllamaUrl(e.target.value);
                  setSaved(false);
                }}
                placeholder="http://100.64.0.9:11434"
                hint={t('ollamaHint')}
                error={errors.ollama}
              />
            ) : null}
            <Field
              label={t('budget')}
              mono
              inputMode="decimal"
              value={budget}
              onChange={(e) => {
                setBudget(e.target.value);
                setSaved(false);
              }}
              hint={t('budgetHint')}
              error={errors.budget}
            />
          </div>
          <Toggle
            label={t('pseudonymize')}
            hint={t('pseudonymizeHint')}
            checked={pseudonymize}
            onChange={(v) => {
              setPseudonymize(v);
              setSaved(false);
            }}
          />
          <Toggle
            label={t('daily')}
            hint={t('dailyHint')}
            checked={autoEnabled}
            onChange={(v) => {
              setAutoEnabled(v);
              setSaved(false);
            }}
          />
          {autoEnabled ? (
            <Field
              label={t('time')}
              mono
              inputMode="numeric"
              maxLength={5}
              value={autoTime}
              onChange={(e) => {
                setAutoTime(e.target.value);
                setSaved(false);
              }}
              error={errors.time}
            />
          ) : null}
          {saveError ? <FormError title={saveError} /> : null}
          {saved ? (
            <p className="app-text" role="status">
              {t('saved')}
            </p>
          ) : null}
          <div className="hz-form-actions">
            <Button type="button" variant="ghost" onClick={() => setPreview(true)}>
              {t('whatGoesOut')}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {t('save')}
            </Button>
          </div>
        </form>

        {needsKey ? (
          <form className="hz-form" onSubmit={submitKey} noValidate>
            <dl className="app-kv">
              <dt>{t('apiKey')}</dt>
              <dd>{s.keySet ? 'gesetzt' : t('noKey')}</dd>
            </dl>
            <Field
              label={s.keySet ? t('newApiKey') : t('apiKey')}
              mono
              type="password"
              autoComplete="off"
              spellCheck={false}
              maxLength={400}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setKeyError(null);
              }}
              hint={t('keyHint')}
              error={keyError}
            />
            {keySaveError ? <FormError title={keySaveError} /> : null}
            <div className="hz-form-actions">
              {s.keySet ? (
                <Button type="button" variant="ghost" onClick={() => setRemoving(true)}>
                  {t('removeKey')}
                </Button>
              ) : null}
              <Button type="submit" disabled={saveKey.isPending || !key}>
                {t('saveKey')}
              </Button>
            </div>
          </form>
        ) : null}

        {u && us ? (
          <div className="app-stack">
            <UsageBar label={t('usage')} value={Math.min(u.percent, 100)} detail={usageLine(u)} />
            <p className="app-cost-budget">
              <StatusDot status={us.status} label={us.label} pulse={false} />
              {t('requestsLine', {
                n: formatNumber(u.requests, 0),
                hour: formatNumber(u.requestsLastHour, 0),
                max: formatNumber(u.maxRequestsPerHour, 0),
              })}
            </p>
          </div>
        ) : null}

        <div className="app-actions">
          <Button
            size="sm"
            disabled={test.isPending || (needsKey && !s.keySet)}
            onClick={() => test.mutate()}
          >
            {test.isPending ? 'Testet …' : 'Verbindung testen'}
          </Button>
        </div>
        {test.data ? <Alert tone={test.data.ok ? 'ok' : 'warn'} title={test.data.message} /> : null}
        {test.error ? <FormError title={errorText(test.error)} /> : null}
        <AiLocalSection />
      </div>
      {removing ? (
        <ConfirmDialog
          title={t('removeKeyQ')}
          action={t('remove')}
          busy={removeKey.isPending}
          error={removeKey.error}
          onConfirm={() => removeKey.mutate()}
          onClose={() => setRemoving(false)}
        >
          {t('removeKeyText')}
        </ConfirmDialog>
      ) : null}
      {preview ? <AiPreviewDialog onClose={() => setPreview(false)} /> : null}
    </Tile>
  );
}

/** "Was geht raus?": the exact text the next request would send, after redaction. */
export function AiPreviewDialog({
  question,
  onClose,
}: {
  question?: string | undefined;
  onClose: () => void;
}): ReactElement {
  const t = useT(settingsAiDict);
  const p = useQuery({
    queryKey: ['ai', 'preview', question ?? ''],
    queryFn: () => previewAi(question),
    staleTime: 0,
  });
  return (
    <Dialog open onClose={onClose} title={t('whatGoesOut')}>
      <div className="hz-dialog-body app-stack">
        {p.isError ? <FormError title={errorText(p.error)} /> : null}
        {!p.data && !p.isError ? (
          <p className="app-empty" role="status">
            {t('loading')}
          </p>
        ) : null}
        {p.data ? <AiPreviewBody p={p.data} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('close')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** The preview itself: target, model, redactions and the exact text. */
export function AiPreviewBody({ p }: { p: AiPreview }): ReactElement {
  const t = useT(settingsAiDict);
  return (
    <>
      <dl className="app-kv">
        <dt>{t('target')}</dt>
        <dd className="hz-mono">{p.host}</dd>
        {p.scope === 'home' ? (
          <>
            <dt>{t('where')}</dt>
            <dd>{t('staysHome')}</dd>
          </>
        ) : null}
        {p.fallback ? (
          <>
            <dt>{t('fallback')}</dt>
            <dd>
              <span className="hz-mono">{p.fallback.host}</span>
              {t('fallbackOnly')}
            </dd>
          </>
        ) : null}
        <dt>{t('model')}</dt>
        <dd className="hz-mono">{p.model}</dd>
        <dt>{t('names')}</dt>
        <dd>{p.pseudonymized ? t('pseudonymized') : t('realNames')}</dd>
        <dt>{t('redacted')}</dt>
        <dd>{t('values', { n: formatNumber(p.redactions, 0) })}</dd>
        <dt>{t('length')}</dt>
        <dd>{t('chars', { n: formatNumber(p.chars, 0) })}</dd>
      </dl>
      <pre className="app-copy-code app-ai-preview" aria-label={t('instruction')}>
        {p.system}
      </pre>
      <pre className="app-copy-code app-ai-preview" aria-label={t('sentText')}>
        {p.input}
      </pre>
    </>
  );
}

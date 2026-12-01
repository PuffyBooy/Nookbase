import { EXPLAIN_CERTAINTY_LABEL, type Alert as AlertData, type Suggestion } from '@hz/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Badge, Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { explainAi, fetchAlertExplain, previewExplain, usageLine } from '../../lib/suggestions.js';
import { AiPreviewBody } from '../settings/AiTile.js';
import { ApplyDialog } from '../suggestions/SuggestionRow.js';
import { aiErrorText } from '../suggestions/SuggestionsPage.js';
import { useT } from '../../i18n/dict.js';
import { alertsDict } from './i18n.js';

type Step = 'hints' | 'preview' | 'answer';

/**
 * "Warum?" (M24 extra 1): stage-1 hints without a key, the next step as a suggestion
 * ("Anwenden" opens the usual preview). With the AI module: "Was geht raus?" first,
 * then "Senden". Nothing runs without a click in the apply dialog.
 */
export function ExplainDialog({
  alert,
  onClose,
}: {
  alert: AlertData;
  onClose: () => void;
}): ReactElement {
  const t = useT(alertsDict);
  const [step, setStep] = useState<Step>('hints');
  const [applying, setApplying] = useState<Suggestion | null>(null);
  const stage1 = useQuery({
    queryKey: ['alert-explain', alert.id],
    queryFn: ({ signal }) => fetchAlertExplain(alert.id, signal),
    staleTime: 0,
  });
  const preview = useQuery({
    queryKey: ['ai', 'explain-preview', alert.id],
    queryFn: () => previewExplain(alert.id),
    enabled: step === 'preview',
    staleTime: 0,
  });
  const ask = useMutation({
    mutationFn: () => explainAi(alert.id),
    onSuccess: () => setStep('answer'),
  });

  if (applying) return <ApplyDialog s={applying} onClose={() => setApplying(null)} />;

  const d = stage1.data;
  const a = ask.data;
  const sug = (step === 'answer' ? a?.suggestion : null) ?? d?.suggestion ?? null;
  return (
    <Dialog open onClose={onClose} title={t('whyTitle', { title: alert.title })}>
      <div className="hz-dialog-body app-stack" data-testid="explain-dialog">
        {stage1.isError ? <FormError title={errorText(stage1.error)} /> : null}
        {!d && !stage1.isError ? (
          <p className="app-empty" role="status">
            {t('loadingShort')}
          </p>
        ) : null}
        {d && step === 'hints' ? (
          <>
            {d.hints.length ? (
              <ul className="app-suggestion-evidence" aria-label={t('hints')}>
                {d.hints.map((h) => (
                  <li key={h.cause} data-testid="explain-hint">
                    <strong>{h.cause}</strong> <Badge>{EXPLAIN_CERTAINTY_LABEL[h.certainty]}</Badge>
                    {h.text ? <span className="app-text"> {h.text}</span> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="app-text">{t('noCause')}</p>
            )}
            {d.nextStep ? (
              <p className="app-text" data-testid="explain-next">
                {t('nextStep', { step: d.nextStep })}
              </p>
            ) : null}
          </>
        ) : null}
        {step === 'preview' ? (
          <>
            {preview.isError ? <FormError title={aiErrorText(preview.error)} /> : null}
            {!preview.data && !preview.isError ? (
              <p className="app-empty" role="status">
                {t('loadingShort')}
              </p>
            ) : null}
            {preview.data ? <AiPreviewBody p={preview.data} /> : null}
            {ask.error ? <FormError title={aiErrorText(ask.error)} /> : null}
          </>
        ) : null}
        {step === 'answer' && a ? (
          <div data-testid="explain-ai">
            <p className="app-text">
              <strong>{a.cause}</strong> <Badge>{EXPLAIN_CERTAINTY_LABEL[a.certainty]}</Badge>
            </p>
            <p className="app-text">{a.text}</p>
            <p className="app-alert-meta">
              {a.cached ? t('fromCache') : ''}
              {usageLine(a.usage)}
            </p>
          </div>
        ) : null}
        {step === 'hints' && d && !d.ai ? <Alert tone="info" title={t('aiHint')} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('close')}
          </Button>
          {step === 'hints' && d?.ai ? (
            <Button onClick={() => setStep('preview')}>{t('askAi')}</Button>
          ) : null}
          {step === 'preview' ? (
            <Button
              variant="primary"
              disabled={!preview.data || ask.isPending}
              onClick={() => ask.mutate()}
            >
              {ask.isPending ? t('running') : t('send')}
            </Button>
          ) : null}
          {step !== 'preview' && sug ? (
            <Button variant="primary" onClick={() => setApplying(sug)}>
              {t('apply')}
            </Button>
          ) : null}
        </div>
      </div>
    </Dialog>
  );
}

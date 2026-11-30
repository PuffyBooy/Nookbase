import { AI_LIMITS } from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, Tile } from '@hz/ui';
import { FormError } from '../../components/FormError.js';
import { TextareaField } from '../../components/TextareaField.js';
import { plural } from '../../lib/format.js';
import { askAi, usageLine } from '../../lib/suggestions.js';
import { AiPreviewDialog } from '../settings/AiTile.js';
import { SuggestionRow } from './SuggestionRow.js';
import { aiErrorText } from './SuggestionsPage.js';
import { useT } from '../../i18n/dict.js';
import { suggestionsDict } from './i18n.js';

/** "Frag die Zentrale" (module ai): a free question about the current snapshot. */
export function AskPage(): ReactElement {
  const t = useT(suggestionsDict);
  const qc = useQueryClient();
  const [question, setQuestion] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const ask = useMutation({
    mutationFn: askAi,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['suggestions'] });
      void qc.invalidateQueries({ queryKey: ['ai'] });
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    const q = question.trim();
    if (!q) {
      setError(t('askEmpty'));
      return;
    }
    setError(null);
    ask.mutate(q);
  }

  const a = ask.data;
  return (
    <div className="hz-grid app-grid">
      <Tile
        title={t('askTitle')}
        icon="check"
        span={4}
        actions={
          <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/suggestions">
            {t('toSuggestions')}
          </Link>
        }
      >
        <form className="hz-form" onSubmit={submit} noValidate>
          <TextareaField
            label={t('question')}
            rows={3}
            maxLength={AI_LIMITS.maxQuestionChars}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={t('questionPlaceholder')}
            hint={t('questionHint')}
            error={error}
          />
          {ask.error ? <FormError title={aiErrorText(ask.error)} /> : null}
          <div className="hz-form-actions">
            <Button type="button" variant="ghost" onClick={() => setPreview(true)}>
              {t('whatGoesOut')}
            </Button>
            <Button type="submit" variant="primary" disabled={ask.isPending}>
              {ask.isPending ? t('thinking') : t('ask')}
            </Button>
          </div>
        </form>
      </Tile>
      {a ? (
        <Tile
          title={t('answer')}
          span={4}
          flush
          footer={
            <span className="app-steps">
              {a.cached ? t('fromCache') : ''}
              {usageLine(a.usage)}
            </span>
          }
        >
          <div className="app-pad app-stack">
            <p className="app-ai-answer">{a.answer}</p>
            {a.discarded ? (
              <Alert
                tone="warn"
                title={t('discarded', {
                  n: plural(a.discarded, t('suggestionOne'), t('suggestionMany')),
                })}
              />
            ) : null}
          </div>
          {a.suggestions.map((s) => (
            <SuggestionRow key={s.id} s={s} />
          ))}
        </Tile>
      ) : null}
      {preview ? (
        <AiPreviewDialog
          question={question.trim() || undefined}
          onClose={() => setPreview(false)}
        />
      ) : null}
    </div>
  );
}

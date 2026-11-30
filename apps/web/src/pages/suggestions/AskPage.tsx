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

/** "Frag die Zentrale" (module ai): a free question about the current snapshot. */
export function AskPage(): ReactElement {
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
      setError('Frage eintragen, z. B. „Warum ist heimserver langsam?“');
      return;
    }
    setError(null);
    ask.mutate(q);
  }

  const a = ask.data;
  return (
    <div className="hz-grid app-grid">
      <Tile
        title="Frag die Zentrale"
        icon="check"
        span={4}
        actions={
          <Link className="hz-btn hz-btn-ghost hz-btn-sm" to="/suggestions">
            Zu den Vorschlägen
          </Link>
        }
      >
        <form className="hz-form" onSubmit={submit} noValidate>
          <TextareaField
            label="Frage"
            rows={3}
            maxLength={AI_LIMITS.maxQuestionChars}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Warum ist heimserver langsam?"
            hint="Geht mit einem geschwärzten Schnappschuss an den KI-Anbieter. Keine Aktion ohne „Anwenden“."
            error={error}
          />
          {ask.error ? <FormError title={aiErrorText(ask.error)} /> : null}
          <div className="hz-form-actions">
            <Button type="button" variant="ghost" onClick={() => setPreview(true)}>
              Was geht raus?
            </Button>
            <Button type="submit" variant="primary" disabled={ask.isPending}>
              {ask.isPending ? 'KI denkt …' : 'Fragen'}
            </Button>
          </div>
        </form>
      </Tile>
      {a ? (
        <Tile
          title="Antwort"
          span={4}
          flush
          footer={
            <span className="app-steps">
              {a.cached ? 'aus dem Zwischenspeicher · ' : ''}
              {usageLine(a.usage)}
            </span>
          }
        >
          <div className="app-pad app-stack">
            <p className="app-ai-answer">{a.answer}</p>
            {a.discarded ? (
              <Alert
                tone="warn"
                title={`${plural(a.discarded, 'Vorschlag', 'Vorschläge')} der KI verworfen: Aktion nicht erlaubt.`}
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

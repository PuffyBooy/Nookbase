import type { GameSummary, Suggestion, Wish } from '@hz/shared';
import { WISH_NOTE_MAX } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Badge, Button, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import { fetchSuggestions } from '../../lib/suggestions.js';
import {
  acceptWish,
  fetchWishes,
  rejectWish,
  sortWishes,
  votesText,
  WISH_STATE_TEXT,
  wishesKey,
} from '../../lib/wishes.js';
import { ApplyDialog } from '../suggestions/SuggestionRow.js';

/**
 * M24 extra "Wunschliste": what friends with the share right `wish` suggested. The
 * note is the friend's text and only shown as text. "Annehmen" makes a normal
 * suggestion ("Anwenden" asks as by hand), "Ablehnen" may carry a sentence for them.
 */
export function GameWishesTab({ game }: { game: GameSummary }): ReactElement {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: wishesKey(game.id),
    queryFn: ({ signal }) => fetchWishes(game.id, signal),
  });
  const [rejecting, setRejecting] = useState<Wish | null>(null);
  const [applying, setApplying] = useState<Suggestion | null>(null);
  const accept = useMutation({
    mutationFn: (w: Wish) => acceptWish(game.id, w.id),
    onSuccess: async (r) => {
      await qc.invalidateQueries({ queryKey: wishesKey(game.id) });
      const list = await fetchSuggestions({ all: true });
      const s = list.suggestions.find((x) => x.id === r.suggestionId);
      if (s?.action) setApplying(s);
    },
  });
  const list = sortWishes(q.data ?? []);
  const open = list.filter((w) => w.state === 'open').length;

  return (
    <div className="hz-grid app-grid">
      <Tile title="Wünsche von Freunden" icon="users" span={4} count={q.data ? open : undefined}>
        {q.isError && !q.data ? <FormError title={errorText(q.error)} /> : null}
        {accept.error ? <FormError title={errorText(accept.error)} /> : null}
        {q.data && list.length === 0 ? (
          <p className="app-empty">
            Noch keine Wünsche. Freunde brauchen dafür einen Link mit „Wünsche äußern“.
          </p>
        ) : null}
        {list.length ? (
          <ul className="app-wish-list" aria-label="Wünsche">
            {list.map((w) => (
              <li key={w.id} className="hz-row" data-testid="wish">
                <div className="hz-row-main">
                  <span className="hz-row-name">{w.label}</span>
                  <span className="hz-row-sub">
                    {w.person} · {formatWhen(new Date(w.createdAt))} · {votesText(w.votes)}
                  </span>
                  {w.note ? <span className="app-text">„{w.note}“</span> : null}
                  {w.reply ? <span className="app-alert-meta">Antwort: {w.reply}</span> : null}
                </div>
                <div className="hz-row-meta app-meta-gap">
                  <Badge>{WISH_STATE_TEXT[w.state]}</Badge>
                  {w.state === 'open' ? (
                    <>
                      <Button
                        size="sm"
                        disabled={accept.isPending}
                        onClick={() => accept.mutate(w)}
                      >
                        Annehmen
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setRejecting(w)}>
                        Ablehnen …
                      </Button>
                    </>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </Tile>
      {rejecting ? (
        <RejectDialog gameId={game.id} wish={rejecting} onClose={() => setRejecting(null)} />
      ) : null}
      {applying ? <ApplyDialog s={applying} onClose={() => setApplying(null)} /> : null}
    </div>
  );
}

function RejectDialog({
  gameId,
  wish,
  onClose,
}: {
  gameId: string;
  wish: Wish;
  onClose: () => void;
}): ReactElement {
  const qc = useQueryClient();
  const [reply, setReply] = useState('');
  const reject = useMutation({
    mutationFn: () => rejectWish(gameId, wish.id, reply.trim()),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: wishesKey(gameId) });
      onClose();
    },
  });
  return (
    <Dialog open onClose={onClose} title={`${wish.label} ablehnen?`}>
      <div className="hz-dialog-body app-stack">
        <Field
          label="Ein Satz für die Freunde (optional)"
          value={reply}
          maxLength={WISH_NOTE_MAX}
          onChange={(e) => setReply(e.target.value)}
        />
        {reject.error ? <FormError title={errorText(reject.error)} /> : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            Abbrechen
          </Button>
          <Button variant="danger" disabled={reject.isPending} onClick={() => reject.mutate()}>
            Ablehnen
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

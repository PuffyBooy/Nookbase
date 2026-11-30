import type { ShareLink } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import { fetchShareConsole, saveShareConsole, shareConsoleKey } from '../../lib/gamePlus.js';
import { useT } from '../../i18n/dict.js';
import { gameUiDict } from './i18n.js';

/**
 * M27: which console building blocks a friend with the right `console` may use.
 * Only fixed commands (e.g. `time set day`), never free text.
 */
export function ShareConsoleDialog({
  share,
  onClose,
}: {
  share: ShareLink;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameUiDict);
  const qc = useQueryClient();
  const cfg = useQuery({
    queryKey: shareConsoleKey(share.id),
    queryFn: ({ signal }) => fetchShareConsole(share.id, signal),
  });
  const [picked, setPicked] = useState<string[] | null>(null);
  const blocks = picked ?? cfg.data?.blocks ?? [];
  const save = useMutation({
    mutationFn: () => saveShareConsole(share.id, blocks),
    onSuccess: (res) => {
      qc.setQueryData(shareConsoleKey(share.id), res);
      onClose();
    },
  });
  const toggle = (id: string, on: boolean): void =>
    setPicked(on ? [...blocks, id] : blocks.filter((b) => b !== id));

  return (
    <Dialog open onClose={onClose} title={t('consoleFor', { name: share.person })}>
      <div className="hz-dialog-body app-stack">
        <p className="hz-dialog-text">{t('consoleText', { name: share.person })}</p>
        {cfg.error && !cfg.data ? <FormError title={errorText(cfg.error)} /> : null}
        {cfg.data ? (
          <div className="app-stack" role="group" aria-label={t('commands')}>
            {cfg.data.available.map((b) => (
              <label key={b.id} className="app-check app-check-line">
                <input
                  type="checkbox"
                  checked={blocks.includes(b.id)}
                  onChange={(e) => toggle(b.id, e.target.checked)}
                />
                <span>
                  {b.label} <code>{b.usage}</code>: {b.description}
                </span>
              </label>
            ))}
          </div>
        ) : null}
        {save.error && !isApiError(save.error, 'step_up_required') ? (
          <FormError title={errorText(save.error)} />
        ) : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose} data-autofocus="">
            {t('cancel')}
          </Button>
          <Button
            variant="primary"
            disabled={!cfg.data || save.isPending}
            onClick={() => save.mutate()}
          >
            {t('save')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

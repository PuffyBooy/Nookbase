import type { Suggestion } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Badge, Button, StatusDot } from '@hz/ui';
import { shownError } from '../../components/ConfirmDialog.js';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { NameConfirmBody } from '../../components/NameConfirmDialog.js';
import { errorText } from '../../lib/errors.js';
import { formatDateTime } from '../../lib/format.js';
import {
  applySuggestion,
  changeSuggestion,
  fetchSuggestionPreview,
  severityStatus,
} from '../../lib/suggestions.js';
import { useT } from '../../i18n/dict.js';
import { suggestionsDict } from './i18n.js';

/** One suggestion: what + where, severity (shape and text), why, evidence, actions. */
export function SuggestionRow({ s }: { s: Suggestion }): ReactElement {
  const t = useT(suggestionsDict);
  const qc = useQueryClient();
  const [applying, setApplying] = useState(false);
  const change = useMutation({
    mutationFn: (verb: 'dismiss' | 'snooze' | 'restore') => changeSuggestion(s.id, verb),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['suggestions'] }),
  });
  const sev = severityStatus(s.severity);
  const where = [s.serverName, s.target && s.target.name !== s.serverName ? s.target.name : null]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className="app-suggestion" data-testid="suggestion" data-rule={s.ruleId ?? 'ai'}>
      <div className="hz-row">
        <div className="hz-row-main">
          <span className="hz-row-name">{s.title}</span>
          <span className="hz-row-sub">
            {where || t('allServers')}
            {s.source === 'ai' ? t('fromAi') : ''}
          </span>
        </div>
        <div className="hz-row-meta app-meta-gap">
          {s.state === 'snoozed' && s.snoozedUntil ? (
            <Badge>{t('until', { when: formatDateTime(new Date(s.snoozedUntil)) })}</Badge>
          ) : s.state === 'dismissed' ? (
            <Badge>{t('hidden')}</Badge>
          ) : null}
          <StatusDot status={sev.status} label={sev.label} pulse={false} />
        </div>
      </div>
      <div className="app-suggestion-body">
        <p className="app-text">{s.why}</p>
        {s.evidence.length ? (
          <ul className="app-suggestion-evidence" aria-label={t('evidence')}>
            {s.evidence.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        ) : null}
        <div className="app-actions">
          {s.state === 'open' ? (
            <>
              {s.action ? (
                <Button size="sm" onClick={() => setApplying(true)}>
                  {t('apply')}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => change.mutate('snooze')}
              >
                {t('later')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={change.isPending}
                onClick={() => change.mutate('dismiss')}
              >
                {t('dismiss')}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={change.isPending}
              onClick={() => change.mutate('restore')}
            >
              {t('restore')}
            </Button>
          )}
        </div>
        {change.error ? <FormError title={errorText(change.error)} /> : null}
      </div>
      {applying ? <ApplyDialog s={s} onClose={() => setApplying(false)} /> : null}
    </div>
  );
}

/** Diff preview first, then "Anwenden" (the one amber action). Reboot: type the name. */
export function ApplyDialog({ s, onClose }: { s: Suggestion; onClose: () => void }): ReactElement {
  const t = useT(suggestionsDict);
  const qc = useQueryClient();
  const preview = useQuery({
    // Not under ['suggestions']: refreshing the list after "Anwenden" must not refetch
    // the preview (the cause may be gone already, the dialog keeps showing the diff).
    queryKey: ['suggestion-preview', s.id],
    queryFn: ({ signal }) => fetchSuggestionPreview(s.id, signal),
    staleTime: 0,
  });
  const apply = useMutation({
    mutationFn: (confirmName?: string) => applySuggestion(s.id, confirmName),
  });
  // The list is refreshed when the dialog closes: the row (and this dialog) goes away
  // as soon as the cause is gone, which may be right after "Anwenden".
  const close = (): void => {
    if (apply.isSuccess) void qc.invalidateQueries({ queryKey: ['suggestions'] });
    onClose();
  };
  const done = apply.isSuccess ? t('applied') : null;
  const p = preview.data;

  return (
    <Dialog open onClose={close} title={p ? p.label : t('preview')} dismissable={false}>
      {preview.isError ? (
        <div className="hz-dialog-body">
          <FormError title={errorText(preview.error)} />
          <div className="hz-dialog-foot">
            <Button onClick={close} data-autofocus="">
              {t('close')}
            </Button>
          </div>
        </div>
      ) : !p ? (
        <div className="hz-dialog-body">
          <p className="app-empty" role="status">
            {t('loadingPreview')}
          </p>
        </div>
      ) : (
        <>
          <div className="hz-dialog-body app-stack">
            <p className="hz-dialog-text">{s.title}</p>
            {p.changes.length ? (
              <div className="app-scroll-x">
                <table className="app-cves" aria-label={t('changes')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('what')}</th>
                      <th scope="col">{t('before')}</th>
                      <th scope="col">{t('after')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {p.changes.map((c) => (
                      <tr key={c.field}>
                        <td>{c.field}</td>
                        <td className="hz-mono">{c.before}</td>
                        <td className="hz-mono">{c.after}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            <p className="app-steps">
              {p.method} {p.path}
            </p>
            {p.stepUp ? <Alert tone="info" title={t('stepUp')} /> : null}
          </div>
          {p.confirmName !== null ? (
            <NameConfirmBody
              title={p.label}
              name={p.confirmName}
              label={t('serverName')}
              action={t('applyAction')}
              busy={apply.isPending}
              error={apply.error}
              done={done}
              onConfirm={() => apply.mutate(p.confirmName ?? undefined)}
              onClose={close}
            >
              {t('typeName')}
            </NameConfirmBody>
          ) : done ? (
            <div className="hz-dialog-body">
              <Alert tone="ok" title={done} />
              <div className="hz-dialog-foot">
                <Button variant="primary" onClick={close} data-autofocus="">
                  {t('done')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="hz-dialog-body">
              {shownError(apply.error) ? <FormError title={shownError(apply.error) ?? ''} /> : null}
              <div className="hz-dialog-foot">
                <Button onClick={close} disabled={apply.isPending} data-autofocus="">
                  {t('cancel')}
                </Button>
                <Button
                  variant="primary"
                  disabled={apply.isPending}
                  onClick={() => apply.mutate(undefined)}
                >
                  {apply.isPending ? t('running') : t('applyAction')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}

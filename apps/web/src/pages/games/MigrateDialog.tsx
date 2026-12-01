import type { GameSummary, MigrationSuggestResponse, ServerSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Button } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { useServers } from '../../lib/data.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes } from '../../lib/format.js';
import { portLabel } from '../../lib/games.js';
import {
  changedPortLines,
  fetchMigrationSuggest,
  migrateErrorText,
  migrationKey,
  migrationSuggestKey,
  migrationTargets,
  startMigration,
} from '../../lib/migrate.js';
import { common } from '../../i18n/common.js';
import { useT } from '../../i18n/dict.js';
import { gameMoveDict } from './i18n.js';

export interface MigrateDialogProps {
  game: GameSummary;
  onClose: () => void;
}

/**
 * "Umziehen …" (ROADMAP M11): pick an online target, see the new ports and RAM, then
 * confirm (step-up via api()). Progress is shown by MigrationTile on the game page.
 */
export function MigrateDialog({ game, onClose }: MigrateDialogProps): ReactElement {
  const t = useT(gameMoveDict);
  const tc = useT(common);
  const servers = useServers();
  const targets = migrationTargets(servers.data ?? [], game);
  const [targetId, setTargetId] = useState('');
  const target = targets.find((s) => s.id === targetId);
  const qc = useQueryClient();
  const suggest = useQuery({
    queryKey: migrationSuggestKey(game.id, targetId),
    queryFn: ({ signal }) => fetchMigrationSuggest(game.id, targetId, signal),
    enabled: targetId !== '',
    staleTime: 0,
  });
  const migrate = useMutation({
    mutationFn: () => startMigration(game.id, { targetServerId: targetId }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: migrationKey(game.id) });
      onClose();
    },
  });

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (target && suggest.data && !migrate.isPending) migrate.mutate();
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={t('moveTitle', { name: game.name })}
      className="app-dialog-wide"
      dismissable={false}
    >
      <form className="hz-dialog-body" onSubmit={submit} noValidate data-testid="migrate-dialog">
        <MigrateIntro game={game} />
        {servers.data && targets.length === 0 ? (
          <p className="app-empty">{t('noOtherServer')}</p>
        ) : (
          <SelectField
            label={t('targetServer')}
            value={targetId}
            onChange={(e) => {
              setTargetId(e.target.value);
              migrate.reset();
            }}
            options={[
              { value: '', label: t('pickServer') },
              ...targets.map((s) => ({ value: s.id, label: targetLabel(s) })),
            ]}
            data-autofocus=""
          />
        )}
        {target && suggest.isPending ? (
          <p className="app-empty">{t('checking', { name: target.name })}</p>
        ) : null}
        {suggest.error ? <FormError title={errorText(suggest.error)} /> : null}
        {target && suggest.data ? (
          <SuggestView game={game} target={target} s={suggest.data} />
        ) : null}
        {migrateErrorText(migrate.error) ? (
          <FormError title={migrateErrorText(migrate.error) ?? ''} />
        ) : null}
        <div className="hz-dialog-foot">
          <Button onClick={onClose}>{tc('cancel')}</Button>
          <Button
            variant="primary"
            type="submit"
            disabled={!target || !suggest.data || migrate.isPending}
          >
            {migrate.isPending
              ? t('starting')
              : target
                ? t('moveTo', { name: target.name })
                : t('move')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function targetLabel(s: ServerSummary): string {
  return s.location ? `${s.name} · ${s.location}` : s.name;
}

export function MigrateIntro({ game }: { game: Pick<GameSummary, 'name' | 'serverName'> }) {
  const t = useT(gameMoveDict);
  return (
    <p className="hz-dialog-text">{t('intro', { name: game.name, server: game.serverName })}</p>
  );
}

/** Ports, forwarding and RAM on the target (pure, unit tested). */
export function SuggestView({
  game,
  target,
  s,
}: {
  game: Pick<GameSummary, 'name' | 'ports'> & Partial<Pick<GameSummary, 'relay'>>;
  target: Pick<ServerSummary, 'name'>;
  s: MigrationSuggestResponse;
}): ReactElement {
  const protocols = new Map(game.ports.map((p) => [p.name, p]));
  const changed = changedPortLines(s.changed);
  const t = useT(gameMoveDict);
  return (
    <div className="app-stack" data-testid="migrate-suggest">
      <dl className="app-kv">
        <dt>{t('portsOnTarget')}</dt>
        <dd>
          {Object.entries(s.ports)
            .map(([name, port]) => {
              const p = protocols.get(name);
              return p ? `${name} ${portLabel(port, p.protocol)}` : `${name} ${port}`;
            })
            .join(' · ') || '—'}
        </dd>
        <dt>{t('changed')}</dt>
        <dd>{changed.length ? changed.join(' · ') : t('noneSame')}</dd>
        <dt>{t('ramFree')}</dt>
        <dd>
          {s.freeRamBytes == null
            ? '—'
            : t('onServer', { size: formatBytes(s.freeRamBytes), name: target.name })}
        </dd>
      </dl>
      {s.ramWarning ? <Alert tone="warn" title={s.ramWarning} /> : null}
      {game.relay ? (
        <Alert tone="info" title={t('addressSame', { name: game.relay.ingressName })}>
          {t('addressSameText', { target: target.name })}
        </Alert>
      ) : s.forwardingHint ? (
        <Alert tone="warn" title={s.forwardingHint}>
          {t('forwardText', { name: game.name, target: target.name })}
        </Alert>
      ) : (
        <Alert tone="info" title={t('noNewForward')} />
      )}
    </div>
  );
}

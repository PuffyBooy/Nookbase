import type { GameRelay, GameSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Link } from 'react-router';
import { Alert, Button, StatusDot, Tile } from '@hz/ui';
import { CopyBlock } from '../../components/CopyBlock.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { gamesKey } from '../../lib/games.js';
import {
  DIRECT,
  DOMAINS_PATH,
  fetchGameRelay,
  fetchIngresses,
  gameRelayErrorText,
  gameRelayKey,
  ingressesKey,
  parseDnsName,
  relayChoiceLabel,
  relayChoices,
  relayDnsStatus,
  relayStatus,
  saveGameRelay,
  type GameRelayInput,
} from '../../lib/relay.js';
import { useT } from '../../i18n/dict.js';
import { gameRelayDict } from './i18n.js';

/**
 * Gameserver → "Erreichbar über" (ROADMAP M15): direct, or through an ingress that relays
 * the game ports via Tailscale. Optional fixed DNS name. Changing it needs step-up.
 */
export function RelayTile({ game }: { game: GameSummary }): ReactElement {
  const t = useT(gameRelayDict);
  const relayQuery = useQuery({
    queryKey: gameRelayKey(game.id),
    queryFn: ({ signal }) => fetchGameRelay(game.id, signal),
    // Pending means "waiting for the ingress agent": ask again until it settles.
    refetchInterval: (q) => (q.state.data?.state === 'pending' ? 5000 : false),
  });
  const relay: GameRelay | null =
    relayQuery.data !== undefined ? relayQuery.data : (game.relay ?? null);

  return (
    <Tile
      title={t('title')}
      icon="door"
      span={2}
      status={relay ? relayStatus(relay).status : 'off'}
      statusLabel={relay ? relayStatus(relay).label : t('direct')}
    >
      {relayQuery.isError && relayQuery.data === undefined ? (
        <FormError title={gameRelayErrorText(relayQuery.error) ?? ''} />
      ) : null}
      {relay ? <RelayView relay={relay} /> : <DirectView game={game} />}
      <RelayForm key={relay?.ingressServerId ?? DIRECT} game={game} relay={relay} />
    </Tile>
  );
}

function DirectView({ game }: { game: GameSummary }): ReactElement {
  const t = useT(gameRelayDict);
  return (
    <p className="app-text">
      {t('directText', { address: game.address, server: game.serverName })}
    </p>
  );
}

function RelayView({ relay }: { relay: GameRelay }): ReactElement {
  const st = relayStatus(relay);
  const dns = relayDnsStatus(relay);
  const t = useT(gameRelayDict);
  return (
    <div className="app-stack" data-testid="game-relay">
      <dl className="app-kv">
        <dt>{t('ingress')}</dt>
        <dd>
          <Link to="/settings#eingaenge">{relay.ingressName}</Link>
        </dd>
        <dt>{t('state')}</dt>
        <dd>
          <StatusDot status={st.status} label={st.label} />
        </dd>
        <dt>{t('dnsName')}</dt>
        <dd className="app-break">{relay.dnsName ?? t('none')}</dd>
        <dt>{t('dns')}</dt>
        <dd>{dns ? <StatusDot status={dns.status} label={dns.label} /> : t('noName')}</dd>
      </dl>
      {relay.dnsOk === false ? (
        <Alert tone="warn" title={relay.dnsError ?? t('dnsNotYet')}>
          {t('providersBefore')} <Link to={DOMAINS_PATH}>{t('domainsLink')}</Link>.
        </Alert>
      ) : null}
      {relay.address ? (
        <CopyBlock label={t('addressForFriends')} text={relay.address} inline />
      ) : (
        <p className="app-empty">{t('addressMissing')}</p>
      )}
      {relay.state === 'error' ? (
        <Alert tone="crit" title={t('forwardFailed')}>
          {relay.error ?? t('checkLog')}
        </Alert>
      ) : null}
    </div>
  );
}

function RelayForm({ game, relay }: { game: GameSummary; relay: GameRelay | null }): ReactElement {
  const t = useT(gameRelayDict);
  const qc = useQueryClient();
  const ingresses = useQuery({
    queryKey: ingressesKey,
    queryFn: ({ signal }) => fetchIngresses(signal),
  });
  const [target, setTarget] = useState(relay?.ingressServerId ?? DIRECT);
  const [dnsName, setDnsName] = useState(relay?.dnsName ?? '');
  const [nameError, setNameError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (body: GameRelayInput) => saveGameRelay(game.id, body),
    onSuccess: (next) => {
      qc.setQueryData(gameRelayKey(game.id), next);
      void qc.invalidateQueries({ queryKey: gamesKey });
      void qc.invalidateQueries({ queryKey: ingressesKey });
    },
  });

  const choices = relayChoices(ingresses.data ?? [], game);
  const options = [
    { value: DIRECT, label: t('directOption') },
    ...choices.map((i) => ({ value: i.serverId, label: relayChoiceLabel(i) })),
  ];
  // Keep the current ingress selectable even if it is no longer capable.
  if (relay && !choices.some((i) => i.serverId === relay.ingressServerId)) {
    options.push({
      value: relay.ingressServerId,
      label: t('notReady', { name: relay.ingressName }),
    });
  }
  const dirty =
    target !== (relay?.ingressServerId ?? DIRECT) ||
    (target !== DIRECT && dnsName.trim().toLowerCase() !== (relay?.dnsName ?? ''));

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (target === DIRECT) {
      save.mutate({ ingressServerId: null });
      return;
    }
    const name = parseDnsName(dnsName);
    if (!name.ok) {
      setNameError(name.error);
      return;
    }
    save.mutate({ ingressServerId: target, dnsName: name.name });
  }

  const err = gameRelayErrorText(save.error);
  const noChoice = ingresses.data !== undefined && choices.length === 0 && !relay;

  return (
    <form className="hz-form" onSubmit={submit} noValidate>
      {noChoice ? (
        <p className="app-empty">
          {t('noIngressBefore')} <Link to="/settings#eingaenge">{t('ingressesLink')}</Link>
          {t('noIngressAfter', { server: game.serverName })}
        </p>
      ) : (
        <SelectField
          label={t('ingress')}
          value={target}
          onChange={(e) => {
            setTarget(e.target.value);
            save.reset();
          }}
          options={options}
          hint={t('ingressHint', { server: game.serverName })}
        />
      )}
      {target !== DIRECT ? (
        <Field
          label={t('dnsNameOptional')}
          mono
          autoComplete="off"
          spellCheck={false}
          maxLength={253}
          placeholder="mc.example.org"
          value={dnsName}
          onChange={(e) => {
            setDnsName(e.target.value);
            setNameError(null);
            save.reset();
          }}
          hint={
            <>
              {t('dnsHintBefore')} <Link to={DOMAINS_PATH}>{t('domainsLink')}</Link>
              {t('dnsHintAfter')}
            </>
          }
          error={nameError}
        />
      ) : null}
      {err ? <FormError title={err} /> : null}
      {save.isSuccess && !dirty ? (
        <Alert tone="ok" title={t('saved')}>
          {save.data
            ? t('runsVia', { name: game.name, ingress: save.data.ingressName })
            : t('directAgain', { name: game.name })}
        </Alert>
      ) : null}
      {noChoice ? null : (
        <div className="hz-form-actions">
          <Button type="submit" disabled={!dirty || save.isPending}>
            {save.isPending ? t('saving') : t('save')}
          </Button>
        </div>
      )}
    </form>
  );
}

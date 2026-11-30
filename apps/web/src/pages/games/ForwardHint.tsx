import type { GameRelay, ServerSummary } from '@hz/shared';
import type { ReactElement } from 'react';
import { Alert } from '@hz/ui';
import { forwardPlace, forwardRules, type Protocol } from '../../lib/games.js';
import { useT } from '../../i18n/dict.js';
import { gameMoveDict } from './i18n.js';

export interface ForwardHintProps {
  ports: readonly { name: string; port: number; protocol: Protocol; count?: number | undefined }[];
  server: ServerSummary | undefined;
  /** M15: the game goes through an ingress, so nothing has to be forwarded at home. */
  relay?: Pick<GameRelay, 'ingressName'> | null | undefined;
}

/**
 * SPEC 6.2 step 4: which ports to open so friends reach the game from outside. Text
 * only, the Zentrale never changes the router or the cloud firewall.
 */
export function ForwardHint({ ports, server, relay }: ForwardHintProps): ReactElement {
  const t = useT(gameMoveDict);
  if (relay) {
    return (
      <div className="app-forward">
        <Alert tone="ok" title={t('noRouterTitle')}>
          {t('noRouterText', { name: relay.ingressName })}
        </Alert>
      </div>
    );
  }
  const rules = forwardRules(ports);
  const place = forwardPlace(server);
  const list = (
    <ul className="app-rules code">
      {rules.map((r) => (
        <li key={r.name}>
          <span className="app-rule-port">
            {r.ports}/{r.protocol}
          </span>
          <span className="app-rule-name">{r.name}</span>
        </li>
      ))}
    </ul>
  );
  const where = server ? server.name : t('theServer');
  return (
    <div className="app-forward">
      <p className="app-text">{t('onlyNeeded', { where })}</p>
      {list}
      {place === 'home' || place === 'unknown' ? (
        <>
          <h3 className="hz-label">{t('homeRouter')}</h3>
          <ol className="app-howto">
            <li>{t('home1')}</li>
            <li>{t('home2', { where })}</li>
            <li>{t('home3')}</li>
          </ol>
        </>
      ) : null}
      {place === 'cloud' || place === 'vps' ? (
        <>
          <h3 className="hz-label">{place === 'cloud' ? t('cloudVm') : t('vps')}</h3>
          <ol className="app-howto">
            <li>{t('cloud1', { where })}</li>
            <li>{t('cloud2')}</li>
            <li>{t('cloud3', { where })}</li>
          </ol>
        </>
      ) : null}
      {place === 'oracle' || place === 'unknown' ? (
        <>
          <h3 className="hz-label">{t('oracle')}</h3>
          <ol className="app-howto">
            <li>{t('oracle1')}</li>
            <li>{t('oracle2')}</li>
            <li>{t('oracle3')}</li>
          </ol>
        </>
      ) : null}
    </div>
  );
}

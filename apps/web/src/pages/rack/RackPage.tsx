import type { ServerSummary } from '@hz/shared';
import { STATUS_TAG, StatusDot, Tile } from '@hz/ui';
import type { ReactElement } from 'react';
import { Link } from 'react-router';
import { useServers } from '../../lib/data.js';
import { formatPercent, formatTemp, formatUptimeShort } from '../../lib/format.js';
import { useT } from '../../i18n/dict.js';
import { rackDict } from './i18n.js';

type Shown = 'ok' | 'warn' | 'crit' | 'off';

export function rackStatus(s: ServerSummary): Shown {
  return s.connected ? s.status : 'off';
}

/** Home servers are drawn as 2U units, cloud machines and VPS as 1U. */
export function unitHeight(s: ServerSummary): 1 | 2 {
  return s.network === 'home' ? 2 : 1;
}

/** Problems first, then home before cloud, then by name: like a real rack, busy units on top. */
export function rackOrder(list: readonly ServerSummary[]): ServerSummary[] {
  const rank: Record<Shown, number> = { crit: 0, warn: 1, ok: 2, off: 3 };
  return [...list].sort(
    (a, b) =>
      rank[rackStatus(a)] - rank[rackStatus(b)] ||
      unitHeight(b) - unitHeight(a) ||
      a.name.localeCompare(b.name),
  );
}

/**
 * /rack: every server as a unit in a cabinet (design "Server-Schrank"), with status and
 * activity LEDs and a small display, plus the load table. Status always with shape + text.
 */
export function RackPage(): ReactElement | null {
  const t = useT(rackDict);
  const servers = useServers();
  if (!servers.data) return null;
  const list = rackOrder(servers.data);
  if (!list.length) return <p className="app-empty">{t('noServers')}</p>;
  const up = list.filter((s) => s.connected).length;
  const cRun = list.reduce((n, s) => n + s.containersRunning, 0);
  const cAll = list.reduce((n, s) => n + s.containersTotal, 0);

  return (
    <div className="app-rack-page">
      {/* The cabinet is always dark, like the terminal: LEDs and displays need it. */}
      <section className="app-rack" data-theme="dark" aria-label={t('cabinet', { n: list.length })}>
        <ul className="app-rack-units">
          {list.map((s) => {
            const st = rackStatus(s);
            const busy = s.connected && (s.cpu ?? 0) >= 5;
            return (
              <li key={s.id}>
                <Link
                  to={`/servers/${s.id}`}
                  className={`app-rack-unit app-rack-u${unitHeight(s)} app-rack-${st}`}
                  aria-label={t('unitLabel', { name: s.name, status: STATUS_TAG[st] })}
                >
                  <span className="app-rack-name">{s.name}</span>
                  <span className="app-rack-leds" aria-hidden={true}>
                    <span className={`app-led app-led-${st}`} />
                    <span className={`app-led${busy ? ' app-led-act' : ''}`} />
                  </span>
                  <span className="app-rack-tag">{STATUS_TAG[st]}</span>
                  <span className="app-rack-vent" aria-hidden={true} />
                  <span
                    className={`app-rack-lcd${st === 'crit' || st === 'warn' ? ' app-rack-lcd-warn' : ''}`}
                  >
                    {s.connected
                      ? `CPU ${formatPercent(s.cpu)} · RAM ${formatPercent(s.ramPct)}`
                      : t('offline')}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
        <p className="app-rack-legend">{t('legend')}</p>
      </section>

      <div className="app-rack-side">
        <Tile title={t('load')} icon="cpu">
          <table className="app-rack-table">
            <thead>
              <tr>
                <th scope="col">{t('server')}</th>
                <th scope="col">{t('cpu')}</th>
                <th scope="col">{t('ram')}</th>
                <th scope="col">{t('disk')}</th>
                <th scope="col">{t('temp')}</th>
                <th scope="col">{t('up')}</th>
                <th scope="col">{t('containers')}</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.id}>
                  <th scope="row">
                    <StatusDot status={rackStatus(s)} hideLabel /> {s.name}
                  </th>
                  <td>{s.connected ? formatPercent(s.cpu) : '–'}</td>
                  <td>{s.connected ? formatPercent(s.ramPct) : '–'}</td>
                  <td>{formatPercent(s.diskPct)}</td>
                  <td>{formatTemp(s.temp)}</td>
                  <td>{formatUptimeShort(s.uptimeS)}</td>
                  <td>{`${s.containersRunning} / ${s.containersTotal}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Tile>
        <Tile title={t('total')} icon="server">
          <p className="app-text">{t('serversUp', { up, n: list.length })}</p>
          <p className="app-text">{t('containersRun', { run: cRun, n: cAll })}</p>
          <Link className="app-more" to="/map">
            {t('map')}
          </Link>
        </Tile>
      </div>
    </div>
  );
}

import type { PortForwardView } from '@hz/shared';
import { portForwardViewSchema } from '@hz/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { leaseText, portsText, sortMappings } from '../../lib/portforward.js';
import { PortForwardTile } from './PortForwardTile.js';

const noop = (): void => undefined;
const SRV = 'srv-heim-0001';
const GAME = 'game-surv-0001';

function view(over: Partial<PortForwardView> = {}): PortForwardView {
  return portForwardViewSchema.parse({
    enabled: true,
    fritzReady: true,
    error: null,
    servers: [
      { serverId: SRV, name: 'heimserver', home: true, lanIp: null, suggestion: '192.168.178.20' },
    ],
    games: [
      {
        gameId: GAME,
        name: 'survival',
        serverId: SRV,
        serverName: 'heimserver',
        ports: [{ port: 25565, proto: 'tcp' }],
        enabled: true,
        approved: true,
        state: 'open',
        reason: null,
      },
    ],
    mappings: [
      {
        proto: 'udp',
        externalPort: 30000,
        internalPort: 30000,
        internalClient: '192.168.178.50',
        enabled: true,
        description: 'Konsole',
        leaseS: 0,
        owner: 'unknown',
        gameId: null,
        gameName: null,
      },
      {
        proto: 'tcp',
        externalPort: 25565,
        internalPort: 25565,
        internalClient: '192.168.178.20',
        enabled: true,
        description: 'HZ survival',
        leaseS: 3600,
        owner: 'zentrale',
        gameId: GAME,
        gameName: 'survival',
      },
    ],
    mappingsFromStore: false,
    check: null,
    ...over,
  });
}

const html = (v: PortForwardView): string =>
  renderToStaticMarkup(
    <PortForwardTile
      view={v}
      busy={false}
      error={null}
      checking={false}
      onEnabled={noop}
      onLanIp={noop}
      onGame={noop}
      onClose={noop}
      onCheck={noop}
    />,
  ).replace(/<!-- -->/g, '');

describe('Offene Ports', () => {
  it('lists own mappings with Schließen and foreign ones read only', () => {
    const out = html(view());
    expect(out).toContain('Offene Ports');
    expect(out).toContain('1 offen');
    expect(out).toContain('25565/TCP → 192.168.178.20:25565');
    expect(out).toContain('fremd · nur lesen');
    expect(out.match(/Schließen/g)).toHaveLength(1);
    expect(out).toContain('Selbstständige Portfreigaben');
    expect(out).toContain('FRITZ!Box kennt 192.168.178.20');
    // Status with shape and text.
    expect(out).toContain('offen');
    expect(out).toContain('Lease 1 h');
    expect(out).toContain('Lease dauerhaft');
  });

  it('shows Freigeben for a game that needs approval and the check result', () => {
    const v = view({
      games: [
        {
          ...(view().games[0] as PortForwardView['games'][number]),
          enabled: false,
          approved: false,
          state: 'off',
        },
      ],
      check: {
        at: '2026-11-29T18:00:00.000Z',
        readable: true,
        text: 'x',
        servers: [
          {
            serverId: SRV,
            name: 'heimserver',
            result: 'refused',
            text: 'Die FRITZ!Box lehnt ab: „Selbstständige Portfreigaben“ für den Server erlauben',
          },
        ],
      },
    });
    const out = html(v);
    expect(out).toContain('Freigeben');
    expect(out).toContain('Die FRITZ!Box lehnt ab');
  });

  it('helpers', () => {
    expect(
      portsText([
        { port: 2456, proto: 'udp' },
        { port: 2457, proto: 'udp' },
      ]),
    ).toBe('2456/UDP, 2457/UDP');
    expect(leaseText(null)).toBe('unbekannt');
    expect(leaseText(1200)).toBe('20 Min');
    expect(sortMappings(view().mappings)[0]?.owner).toBe('zentrale');
  });
});

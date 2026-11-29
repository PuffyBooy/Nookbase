import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { NasResponse } from '@hz/shared';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { beforeAll, describe, expect, it } from 'vitest';
import { setDisplayTimeZone } from '../../lib/format.js';
import { NasGuide, NasMounts, NasSsh } from './NasTile.js';

function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

const data: NasResponse = {
  mountRoot: '/opt/homelab/nas',
  mounts: [
    {
      name: 'nas',
      serverId: 'srv_heimserver01',
      serverName: 'heimserver',
      online: true,
      host: '192.168.1.20',
      share: 'zentrale',
      username: 'zentrale',
      domain: null,
      passwordSet: true,
      vers: '3.0',
      readOnly: false,
      uid: 1000,
      gid: 1000,
      autoRemount: true,
      path: '/opt/homelab/nas/nas',
      status: {
        name: 'nas',
        state: 'mounted',
        path: '/opt/homelab/nas/nas',
        credentials: true,
        freeBytes: 412e9,
        totalBytes: 2e12,
        error: null,
      },
      statusAt: 1,
    },
  ],
  ssh: {
    host: '192.168.1.20',
    port: 22,
    username: 'zentrale',
    authorizedKey: 'restrict ssh-ed25519 AAAAC3Nza homelab-zentrale',
    keyCreatedAt: 1,
    hostKey: { fingerprint: 'SHA256:' + 'A'.repeat(43), algo: 'ssh-ed25519', pinnedAt: 1 },
    running: false,
    status: {
      system: 'Linux dh2300',
      volumes: [{ mount: '/volume1', totalBytes: 2e12, usedBytes: 1e12, freeBytes: 1e12 }],
      raid: [{ name: 'md0', level: 'raid1', active: true, up: 1, expected: 2, progress: 12.5 }],
      disks: [
        {
          name: 'sda',
          model: 'WD Red',
          sizeBytes: 4e12,
          rotational: true,
          smart: 'no_permission',
          temperatureC: null,
          powerOnHours: null,
          badSectors: null,
        },
      ],
      shares: ['zentrale'],
    },
    statusAt: 1,
    error: null,
    errorAt: null,
  },
};

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

describe('Einstellungen → NAS (M41)', () => {
  it('guide: own user without admin rights, own folder, restricted key', () => {
    const h = html(<NasGuide />);
    expect(h).toContain('ohne Admin-Rechte');
    expect(h).toContain('eigenen freigegebenen Ordner');
    expect(h).toContain('authorized_keys');
    expect(h).toContain('IP-DER-ZENTRALE');
    // sudo only for exactly the read-only smartctl call of the Zentrale.
    expect(h).toContain('/usr/sbin/smartctl -j -H -A -i -n standby /dev/sd[a-z]');
    expect(h).not.toMatch(/NOPASSWD: \/usr\/sbin\/smartctl\s*</);
    expect(h).toContain('nie <code>/opt/homelab/nas</code> selbst');
  });

  it('mounts: path, state with text, never a password', () => {
    const h = html(<NasMounts data={data} />);
    expect(h).toContain('//192.168.1.20/zentrale → /opt/homelab/nas/nas');
    expect(h).toContain('Eingebunden');
    expect(h).toContain('hz-status-ok');
    expect(h).not.toMatch(/type="password"[^>]*value="[^"]+"/);
  });

  it('ssh: public key line, pinned fingerprint, RAID degraded as crit, SMART without rights', () => {
    const h = html(<NasSsh data={data} />);
    expect(h).toContain('restrict ssh-ed25519');
    expect(h).toContain('SHA256:AAAA');
    expect(h).toContain('1/2 Platten · Neuaufbau 12,5 %');
    expect(h).toContain('hz-status-crit');
    expect(h).toContain('SMART: keine Rechte');
    expect(h).not.toContain('PRIVATE KEY');
  });
});

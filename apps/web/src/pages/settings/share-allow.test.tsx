import type { ShareSetupView } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ShareServers } from './FriendAccessTile.js';

const view: ShareSetupView = {
  mode: 'funnel',
  state: 'off',
  serverId: null,
  serverName: null,
  publicUrl: null,
  steps: [],
  acl: 'manual',
  oauth: true,
  hostFunnel: null,
  candidates: [
    { serverId: 'srv-a', name: 'oracle-a1', ok: false, reason: 'no_share' },
    { serverId: 'srv-b', name: 'heimserver', ok: true, reason: null },
    { serverId: 'srv-c', name: 'raspi', ok: false, reason: 'offline' },
  ],
  updatedAt: null,
};

function html(v: ShareSetupView): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ShareServers view={v} onChanged={() => undefined} />
    </QueryClientProvider>,
  );
}

describe('share capability per server (button instead of --share)', () => {
  it('Erlauben where it is off, Entziehen where it is on, nothing for offline', () => {
    const out = html(view);
    expect(out).toContain('aria-label="Erlauben: oracle-a1"');
    expect(out).toContain('aria-label="Entziehen: heimserver"');
    expect(out).not.toContain(': raspi"');
    expect(out).toContain('ERLAUBT');
    expect(out).toContain('offline, erst wenn er wieder da ist');
  });

  it('the server carrying the gateway cannot be switched off here', () => {
    const out = html({ ...view, state: 'active', serverId: 'srv-b' });
    expect(out).toContain('trägt gerade das Gateway');
    expect(out).not.toContain('Entziehen: heimserver');
  });
});

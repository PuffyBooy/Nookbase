import type { ContainerDetailsData, DockerImage, DockerNetwork, DockerVolume } from '@hz/shared';
import { okResponseSchema } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NameConfirmBody } from '../../components/NameConfirmDialog.js';
import { api, ApiError, configureApi } from '../../lib/api.js';
import { consoleUrl, containerCloseText, containerTargets } from '../../lib/console.js';
import {
  dockerErrorText,
  removeBlocked,
  removeContainer,
  removeVolume,
  runStackAction,
  shellAllowed,
  shellHref,
  stackBlocked,
} from '../../lib/docker.js';
import { errorText } from '../../lib/errors.js';
import { setDisplayTimeZone } from '../../lib/format.js';
import { pageMeta } from '../../shell/pageMeta.js';
import { container } from '../../test-fixtures.js';
import { ContainerDetailsView } from './ContainerDetailsDialog.js';
import { ContainerRow } from './ContainerRow.js';
import { ImageRow, NetworkRow, VolumeRow } from './DockerResourcesPage.js';
import { StackActions } from './StackActions.js';

const NOW = new Date('2026-11-29T18:04:00.000Z');
const HEX = 'a'.repeat(64);
const noop = (): void => undefined;

function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let reset: (() => void) | undefined;
afterEach(() => {
  reset?.();
  reset = undefined;
  vi.unstubAllGlobals();
});

beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

function details(over: Partial<ContainerDetailsData> = {}): ContainerDetailsData {
  return {
    id: HEX,
    name: 'nextcloud',
    image: 'nextcloud:29',
    imageId: `sha256:${'b'.repeat(64)}`,
    createdAt: '2026-11-20T10:00:00.000Z',
    startedAt: '2026-11-29T15:04:00.000Z',
    finishedAt: null,
    state: 'running',
    health: 'healthy',
    exitCode: null,
    restartCount: 2,
    restartPolicy: 'unless-stopped',
    envKeys: ['POSTGRES_PASSWORD', 'TZ'],
    mounts: [
      { type: 'bind', source: '/srv/nextcloud/data', destination: '/var/www/html', rw: true },
      { type: 'volume', source: 'nc_db', destination: '/var/lib/postgresql', rw: true },
    ],
    networks: [{ name: 'nextcloud_default', ip: '172.18.0.3' }],
    ports: [{ privatePort: 80, publicPort: 8080, protocol: 'tcp', ip: '0.0.0.0' }],
    composeProject: 'nextcloud',
    composeService: 'app',
    protected: false,
    stats: null,
    ...over,
  };
}

describe('container row (M23 actions)', () => {
  it('a stopped container offers Details and Entfernen, no Shell', () => {
    const c = container({ name: 'old', state: 'exited', status: 'off', exitCode: 0 });
    const out = html(<ContainerRow c={c} now={NOW} terminal />);
    expect(out).toContain('aria-label="Details von old"');
    expect(out).toContain('aria-label="old entfernen"');
    expect(out).not.toContain('aria-label="Shell in old"');
  });

  it('a running container offers Shell only with the terminal on, never Entfernen', () => {
    const c = container({ name: 'web' });
    const on = html(<ContainerRow c={c} now={NOW} terminal />);
    expect(on).toContain('aria-label="Shell in web"');
    expect(on).toContain(`href="/console?server=${c.serverId}&amp;container=${c.id}"`);
    expect(on).not.toContain('aria-label="web entfernen"');
    const off = html(<ContainerRow c={c} now={NOW} />);
    expect(off).not.toContain('aria-label="Shell in web"');
    const offline = html(<ContainerRow c={c} now={NOW} terminal offline />);
    expect(offline).not.toContain('aria-label="Shell in web"');
  });

  it('protected and game containers get neither Shell nor Entfernen', () => {
    const prot = container({ name: 'hz-core', protected: true, state: 'exited', status: 'off' });
    const out = html(<ContainerRow c={prot} now={NOW} terminal />);
    expect(out).not.toContain('aria-label="hz-core entfernen"');
    expect(out).not.toContain('aria-label="Shell in hz-core"');
    const game = container({ name: 'mc', gameId: 'g1', state: 'exited', status: 'off' });
    expect(html(<ContainerRow c={game} now={NOW} terminal />)).not.toContain(
      'aria-label="mc entfernen"',
    );
  });

  it('the overview (readOnly) has no buttons at all', () => {
    const out = html(<ContainerRow c={container({ name: 'x' })} now={NOW} readOnly terminal />);
    expect(out).not.toContain('Details von x');
    expect(out).not.toContain('Shell in x');
  });

  it('guard helpers agree with the row', () => {
    expect(removeBlocked(container({ state: 'running' }))).toBe('läuft');
    expect(removeBlocked(container({ state: 'paused' }))).toBe('läuft');
    expect(removeBlocked(container({ state: 'exited', protected: true }))).toBe('geschützt');
    expect(removeBlocked(container({ state: 'exited', game: 'minecraft' }))).toBe(
      'über die Gameserver-Seite',
    );
    expect(removeBlocked(container({ state: 'exited' }))).toBeNull();
    const srv = { allowTerminal: true, connected: true };
    expect(shellAllowed(container({ state: 'running' }), srv)).toBe(true);
    expect(shellAllowed(container({ state: 'running', protected: true }), srv)).toBe(false);
    expect(shellAllowed(container({ state: 'exited' }), srv)).toBe(false);
    expect(shellAllowed(container(), { allowTerminal: false, connected: true })).toBe(false);
    expect(shellAllowed(container(), undefined)).toBe(false);
  });
});

describe('container details', () => {
  it('shows mounts, networks and ports and only the names of env variables', () => {
    const out = html(<ContainerDetailsView d={details()} />);
    expect(out).toContain('/srv/nextcloud/data → /var/www/html');
    expect(out).toContain('nc_db → /var/lib/postgresql');
    expect(out).toContain('nextcloud_default');
    expect(out).toContain(':8080 → 80');
    expect(out).toContain('POSTGRES_PASSWORD');
    expect(out).toContain('immer, außer gestoppt');
    expect(out).not.toMatch(/POSTGRES_PASSWORD=/);
  });

  it('the details schema has no place for env values', async () => {
    const { containerDetailsDataSchema } = await import('@hz/shared');
    const withValues = { ...details(), env: ['POSTGRES_PASSWORD=geheim'] };
    expect(containerDetailsDataSchema.safeParse(withValues).success).toBe(false);
  });
});

describe('stack actions', () => {
  const stack = [
    container({ name: 'immich-server', composeProject: 'immich' }),
    container({ name: 'immich-db', composeProject: 'immich' }),
  ];

  it('offers all five actions for a foreign compose project', () => {
    const out = html(
      <StackActions
        serverId="srv-1"
        serverName="heimserver"
        project="immich"
        containers={stack}
        offline={false}
      />,
    );
    for (const l of ['Start', 'Stopp', 'Neustart', 'Aktualisieren', 'Entfernen']) {
      expect(out).toContain(`aria-label="${l}: Stack immich"`);
    }
  });

  it('hides the actions with a reason for protected and game projects', () => {
    const prot = [...stack, container({ name: 'hz-agent', protected: true })];
    const a = html(
      <StackActions serverId="s" serverName="h" project="hz" containers={prot} offline={false} />,
    );
    expect(a).toContain('data-testid="stack-blocked"');
    expect(a).not.toContain('Stack hz"');
    const game = [container({ name: 'mc', composeProject: 'mc', game: 'minecraft' })];
    const g = html(
      <StackActions serverId="s" serverName="h" project="mc" containers={game} offline={false} />,
    );
    expect(g).toContain('Gameserver, über die Gameserver-Seite');
    expect(stackBlocked(stack)).toBeNull();
  });

  it('disables the actions while the agent is offline', () => {
    const out = html(
      <StackActions serverId="s" serverName="h" project="immich" containers={stack} offline />,
    );
    expect(out).toMatch(/disabled=""[^>]*aria-label="Neustart: Stack immich"/);
  });
});

describe('docker resources rows', () => {
  const img = (over: Partial<DockerImage> = {}): DockerImage => ({
    id: `sha256:${HEX}`,
    tags: ['nginx:1.27'],
    sizeBytes: 190_000_000,
    createdAt: '2026-11-01T10:00:00.000Z',
    containers: 0,
    dangling: false,
    protected: false,
    ...over,
  });

  it('images: remove disabled while used or protected', () => {
    expect(html(<ImageRow i={img()} offline={false} onRemove={noop} />)).not.toMatch(
      /disabled=""[^>]*aria-label="Image nginx:1.27 entfernen"/,
    );
    expect(html(<ImageRow i={img({ containers: 2 })} offline={false} onRemove={noop} />)).toMatch(
      /title="Nicht möglich: benutzt von 2 Containern"[^>]*disabled=""/,
    );
    expect(
      html(<ImageRow i={img({ protected: true })} offline={false} onRemove={noop} />),
    ).toContain('geschützt');
  });

  it('volumes and networks: protected, used and built-in ones cannot be removed', () => {
    const vol = (over: Partial<DockerVolume> = {}): DockerVolume => ({
      name: 'nc_db',
      driver: 'local',
      createdAt: null,
      sizeBytes: 1_000_000,
      containers: [],
      composeProject: 'nextcloud',
      protected: false,
      ...over,
    });
    const v = html(<VolumeRow v={vol({ protected: true })} offline={false} onRemove={noop} />);
    expect(v).toContain('geschützt');
    expect(v).not.toContain('Volume nc_db entfernen');
    const used = html(
      <VolumeRow v={vol({ containers: ['db'] })} offline={false} onRemove={noop} />,
    );
    expect(used).not.toContain('Volume nc_db entfernen');
    expect(html(<VolumeRow v={vol()} offline={false} onRemove={noop} />)).toContain(
      'aria-label="Volume nc_db entfernen"',
    );
    const net = (over: Partial<DockerNetwork> = {}): DockerNetwork =>
      ({
        id: HEX,
        name: 'bridge',
        driver: 'bridge',
        scope: 'local',
        internal: false,
        builtin: true,
        protected: false,
        containers: [],
        composeProject: null,
        ...over,
      }) as DockerNetwork;
    const n = html(<NetworkRow n={net()} offline={false} onRemove={noop} />);
    expect(n).toContain('eingebaut');
    expect(n).toMatch(/title="Nicht möglich: eingebaut" disabled=""/);
  });
});

describe('typed name and step-up', () => {
  it('the danger button stays disabled until the name is typed', () => {
    const out = html(
      <NameConfirmBody
        title="old entfernen"
        name="old"
        label="Containername"
        action="Entfernen"
        busy={false}
        error={null}
        onConfirm={noop}
        onClose={noop}
      />,
    );
    expect(out).toContain('<button disabled="" class="hz-btn hz-btn-danger');
  });

  it('container removal sends the typed name and retries after step-up', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(403, { ok: false, error: 'step_up_required' }))
      .mockResolvedValueOnce(json(200, { ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const stepUp = vi.fn(() => Promise.resolve(true));
    reset = configureApi({ onUnauthorized: noop, onStepUp: stepUp });
    await removeContainer('ctr-1', 'old', false);
    expect(stepUp).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1] ?? [];
    expect(url).toBe('/api/containers/ctr-1/remove');
    expect(init?.body).toBe('{"confirmName":"old","removeVolumes":false}');
  });

  it('volume removal and stack down carry the name; other stack ops send {}', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(200, { ok: true }))
      .mockResolvedValueOnce(json(200, { ok: true, containers: [] }))
      .mockResolvedValueOnce(json(200, { ok: true, containers: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await removeVolume('srv-1', 'nc_db');
    await runStackAction('srv-1', 'immich', 'down', 'immich');
    await runStackAction('srv-1', 'immich', 'restart');
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1]?.body])).toEqual([
      ['/api/servers/srv-1/docker/volumes/nc_db/remove', '{"confirmName":"nc_db"}'],
      ['/api/servers/srv-1/stacks/immich/down', '{"confirmName":"immich"}'],
      ['/api/servers/srv-1/stacks/immich/restart', '{}'],
    ]);
  });

  it('error texts: agent too old, protected, wrong name', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValueOnce(
        json(409, {
          ok: false,
          error: 'agent_outdated',
          message: 'Agent zu alt, bitte aktualisieren',
        }),
      ),
    );
    const err = await api('/api/x', { schema: okResponseSchema }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, error: 'agent_outdated' });
    expect(errorText(err)).toBe('Agent zu alt, bitte aktualisieren');
    expect(dockerErrorText(new ApiError(409, 'agent_outdated'))).toBe(
      'Agent zu alt, bitte aktualisieren.',
    );
    expect(dockerErrorText(new ApiError(403, 'forbidden'))).toContain('Geschützt');
    expect(dockerErrorText(new ApiError(400, 'confirm_mismatch'))).toContain('Name stimmt nicht');
  });
});

describe('console target', () => {
  it('puts the container into the console URL, encoded', () => {
    const loc = { protocol: 'https:', host: 'hz.tail.ts.net' };
    expect(consoleUrl('srv 1', loc)).toBe('wss://hz.tail.ts.net/console?serverId=srv%201');
    expect(consoleUrl('srv-1', loc, 'ctr&x=1')).toBe(
      'wss://hz.tail.ts.net/console?serverId=srv-1&container=ctr%26x%3D1',
    );
    expect(shellHref({ serverId: 's/1', id: 'c 1' })).toBe('/console?server=s%2F1&container=c%201');
  });

  it('an old agent closes the container shell with "Agent zu alt"', () => {
    expect(containerCloseText('agent_outdated', null, 'nextcloud')).toBe(
      'Agent zu alt, bitte aktualisieren.',
    );
  });

  it('offers only running, unprotected containers of the chosen server', () => {
    const list = [
      container({ name: 'b', serverId: 's1' }),
      container({ name: 'a', serverId: 's1' }),
      container({ name: 'stopped', serverId: 's1', state: 'exited' }),
      container({ name: 'core', serverId: 's1', protected: true }),
      container({ name: 'other', serverId: 's2' }),
    ];
    expect(containerTargets(list, 's1').map((c) => c.name)).toEqual(['a', 'b']);
    expect(containerTargets(list, null)).toEqual([]);
  });
});

describe('page meta', () => {
  it('has a title for the Docker resources', () => {
    expect(pageMeta('/containers/docker').title).toBeTruthy();
    expect(pageMeta('/containers/docker').serverSwitch).toBe(false);
  });
});

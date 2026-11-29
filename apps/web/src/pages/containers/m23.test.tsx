import type { ContainerDetailsData, DockerImage, DockerNetwork, DockerVolume } from '@hz/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NameConfirmBody } from '../../components/NameConfirmDialog.js';
import { ApiError, configureApi, isApiError } from '../../lib/api.js';
import { containerCloseText, consoleUrl, containerTargets } from '../../lib/console.js';
import {
  dockerErrorText,
  fetchContainerDetails,
  fetchImages,
  fetchNetworks,
  fetchVolumes,
  removeBlocked,
  removeContainer,
  removeVolume,
  runStackAction,
  shellHref,
  stackBlocked,
} from '../../lib/docker.js';
import { setDisplayTimeZone } from '../../lib/format.js';
import { container } from '../../test-fixtures.js';
import { ContainerDetailsView } from './ContainerDetailsDialog.js';
import { ContainerRow } from './ContainerRow.js';
import { CONTAINER_AREAS, ContainersNav } from './ContainersNav.js';
import { ImageRow, NetworkRow, VolumeRow } from './DockerResourcesPage.js';
import { StackActions } from './StackActions.js';

const noop = (): void => undefined;
const NOW = new Date('2026-11-25T22:04:00.000Z');
const HEX = (c: string): string => c.repeat(64);

function html(el: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

/** The opening tag of the button with this aria-label, or undefined. */
function button(out: string, label: string): string | undefined {
  return out.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0];
}
const isDisabled = (tag: string | undefined): boolean => !!tag && / disabled=""/.test(tag);

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let reset: (() => void) | undefined;
afterEach(() => {
  reset?.();
  reset = undefined;
  vi.unstubAllGlobals();
});
beforeAll(() => setDisplayTimeZone('Europe/Vienna'));

function stub(...responses: Response[]) {
  const fn = vi.fn<typeof fetch>();
  for (const r of responses) fn.mockResolvedValueOnce(r);
  vi.stubGlobal('fetch', fn);
  return fn;
}

const details: ContainerDetailsData = {
  id: HEX('a'),
  name: 'nginx',
  image: 'nginx:1.27',
  imageId: `sha256:${HEX('b')}`,
  createdAt: '2026-11-20T08:00:00.000Z',
  startedAt: '2026-11-25T19:04:00.000Z',
  finishedAt: null,
  state: 'running',
  health: 'healthy',
  exitCode: null,
  restartCount: 2,
  restartPolicy: 'unless-stopped',
  envKeys: ['DB_PASSWORD', 'TZ'],
  mounts: [
    { type: 'bind', source: '/opt/homelab/nginx/conf', destination: '/etc/nginx', rw: false },
    { type: 'volume', source: 'nginx-data', destination: '/data', rw: true },
  ],
  networks: [{ name: 'web', ip: '172.18.0.2' }],
  ports: [{ privatePort: 80, publicPort: 8080, protocol: 'tcp', ip: '0.0.0.0' }],
  composeProject: 'web',
  composeService: 'nginx',
  protected: false,
  stats: {
    cpuPercent: 2.5,
    memBytes: 312 * 1024 ** 2,
    memLimitBytes: null,
    netRxBytes: 1024 ** 2,
    netTxBytes: 2 * 1024 ** 2,
    blockReadBytes: 0,
    blockWriteBytes: 0,
    pids: 5,
  },
};

describe('container details', () => {
  it('shows mounts, networks and env names, never env values', async () => {
    const f = stub(reply(200, { details }));
    const d = await fetchContainerDetails('ctr-000001');
    expect(f.mock.calls[0]?.[0]).toBe('/api/containers/ctr-000001/details');
    const out = html(<ContainerDetailsView d={d} />);
    expect(out).toContain('/opt/homelab/nginx/conf → /etc/nginx');
    expect(out).toContain('nginx-data → /data');
    expect(out).toContain('web · 172.18.0.2');
    expect(out).toContain(':8080 → 80');
    expect(out).toContain('immer, außer gestoppt');
    expect(out).toContain('Nur die Namen. Werte werden nie angezeigt.');
    const env = out.match(/<ul[^>]*aria-label="Umgebungsvariablen"[^>]*>(.*?)<\/ul>/)?.[1];
    expect(env).toBe('<li>DB_PASSWORD</li><li>TZ</li>');
    expect(env).not.toContain('=');
  });

  it('a details response with env values is rejected by the schema', async () => {
    stub(reply(200, { details: { ...details, env: ['DB_PASSWORD=geheim'] } }));
    const err = await fetchContainerDetails('ctr-000001').catch((e: unknown) => e);
    expect(isApiError(err, 'bad_response')).toBe(true);
  });

  it('stopped container: no measurement, exit code in the status', () => {
    const out = html(
      <ContainerDetailsView
        d={{ ...details, state: 'exited', exitCode: 137, stats: null, envKeys: [] }}
      />,
    );
    expect(out).toContain('gestoppt · exit 137');
    expect(out).toContain('Keine Messung, der Container läuft nicht.');
  });
});

describe('Entfernen of a container', () => {
  it('only for stopped, unprotected, non-game containers', () => {
    expect(removeBlocked(container({ state: 'exited' }))).toBeNull();
    expect(removeBlocked(container({ state: 'created' }))).toBeNull();
    expect(removeBlocked(container({ state: 'running' }))).toBe('läuft');
    expect(removeBlocked(container({ state: 'paused' }))).toBe('läuft');
    expect(removeBlocked(container({ state: 'exited', protected: true }))).toBe('geschützt');
    expect(removeBlocked(container({ state: 'exited', gameId: 'gam-000001' }))).toBe(
      'über die Gameserver-Seite',
    );
  });

  it('row offers the button only when allowed', () => {
    const stopped = html(
      <ContainerRow c={container({ name: 'alt', state: 'exited', status: 'off' })} now={NOW} />,
    );
    expect(button(stopped, 'alt entfernen')).toBeDefined();
    expect(button(stopped, 'Details von alt')).toBeDefined();
    const running = html(<ContainerRow c={container({ name: 'web' })} now={NOW} />);
    expect(button(running, 'web entfernen')).toBeUndefined();
    const prot = html(
      <ContainerRow
        c={container({ name: 'hz-agent', state: 'exited', status: 'off', protected: true })}
        now={NOW}
      />,
    );
    expect(button(prot, 'hz-agent entfernen')).toBeUndefined();
    const game = html(
      <ContainerRow
        c={container({ name: 'mc', state: 'exited', status: 'off', gameId: 'gam-000001' })}
        now={NOW}
      />,
    );
    expect(button(game, 'mc entfernen')).toBeUndefined();
  });

  it('shell link only for running containers with the console allowed', () => {
    const c = container({ id: 'ctr-000099', serverId: 'srv-home0001', name: 'web' });
    expect(html(<ContainerRow c={c} now={NOW} terminal />)).toContain(
      'href="/console?server=srv-home0001&amp;container=ctr-000099"',
    );
    expect(html(<ContainerRow c={c} now={NOW} />)).not.toContain('Shell in web');
  });

  it('the danger button waits for the typed name', () => {
    const out = html(
      <NameConfirmBody
        title="alt entfernen"
        name="alt"
        label="Containername"
        action="Entfernen"
        busy={false}
        error={null}
        onConfirm={noop}
        onClose={noop}
      />,
    );
    expect(out).toContain('Containername');
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*type="submit"[^>]*><span>Entfernen<\/span>/);
  });

  it('sends the typed name and runs the step-up flow on 403 step_up_required', async () => {
    const onStepUp = vi.fn(() => Promise.resolve(true));
    reset = configureApi({ onStepUp });
    const f = stub(reply(403, { ok: false, error: 'step_up_required' }), reply(200, { ok: true }));
    await removeContainer('ctr-000001', 'alt', true);
    expect(onStepUp).toHaveBeenCalledTimes(1);
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1]?.[0]).toBe('/api/containers/ctr-000001/remove');
    expect(f.mock.calls[1]?.[1]?.body).toBe('{"confirmName":"alt","removeVolumes":true}');
  });

  it('cancelled step-up rejects with step_up_required', async () => {
    reset = configureApi({ onStepUp: () => Promise.resolve(false) });
    stub(reply(403, { ok: false, error: 'step_up_required' }));
    const err = await removeContainer('ctr-000001', 'alt', false).catch((e: unknown) => e);
    expect(isApiError(err, 'step_up_required')).toBe(true);
  });
});

describe('stack actions', () => {
  const props = { serverId: 'srv-home0001', serverName: 'heimserver', project: 'web' };

  it('hidden with a reason for game and protected projects', () => {
    expect(stackBlocked([container({ composeProject: 'web' })])).toBeNull();
    const game = html(
      <StackActions
        {...props}
        containers={[container({ composeProject: 'web', gameId: 'gam-000001' })]}
        offline={false}
      />,
    );
    expect(game).toContain('data-testid="stack-blocked"');
    expect(game).toContain('Gameserver, über die Gameserver-Seite');
    expect(game).not.toContain('Stack web');
    const prot = html(
      <StackActions
        {...props}
        containers={[container({ composeProject: 'web', protected: true })]}
        offline={false}
      />,
    );
    expect(prot).toContain('enthält Zentrale oder Agent, nur einzeln steuerbar');
  });

  it('all five actions, disabled while offline', () => {
    const c = [container({ composeProject: 'web' })];
    const on = html(<StackActions {...props} containers={c} offline={false} />);
    for (const l of ['Start', 'Stopp', 'Neustart', 'Aktualisieren', 'Entfernen']) {
      expect(isDisabled(button(on, `${l}: Stack web`))).toBe(false);
    }
    const off = html(<StackActions {...props} containers={c} offline />);
    expect(isDisabled(button(off, 'Neustart: Stack web'))).toBe(true);
  });

  it('down sends the typed project name, the others an empty body', async () => {
    const f = stub(
      reply(200, { ok: true, containers: [] }),
      reply(200, { ok: true, containers: [container({ composeProject: 'web' })] }),
    );
    await runStackAction('srv-home0001', 'web', 'down', 'web');
    expect(f.mock.calls[0]?.[0]).toBe('/api/servers/srv-home0001/stacks/web/down');
    expect(f.mock.calls[0]?.[1]?.body).toBe('{"confirmName":"web"}');
    const next = await runStackAction('srv-home0001', 'web', 'restart');
    expect(f.mock.calls[1]?.[1]?.body).toBe('{}');
    expect(next).toHaveLength(1);
  });

  it('down dialog: Projektname, button disabled until typed', () => {
    const out = html(
      <NameConfirmBody
        title="Stack web entfernen"
        name="web"
        label="Projektname"
        action="Entfernen"
        busy={false}
        error={null}
        onConfirm={noop}
        onClose={noop}
      />,
    );
    expect(out).toContain('placeholder="web"');
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*type="submit"/);
  });
});

const image = (over: Partial<DockerImage> = {}): DockerImage => ({
  id: `sha256:${HEX('c')}`,
  tags: ['nginx:1.27'],
  sizeBytes: 190 * 1024 ** 2,
  createdAt: '2026-11-01T10:00:00.000Z',
  containers: 0,
  dangling: false,
  protected: false,
  ...over,
});
const volume = (over: Partial<DockerVolume> = {}): DockerVolume => ({
  name: 'nginx-data',
  driver: 'local',
  createdAt: '2026-11-01T10:00:00.000Z',
  sizeBytes: 12 * 1024 ** 2,
  containers: [],
  composeProject: null,
  protected: false,
  ...over,
});
const network = (over: Partial<DockerNetwork> = {}): DockerNetwork => ({
  id: HEX('d'),
  name: 'web',
  driver: 'bridge',
  scope: 'local',
  builtin: false,
  internal: false,
  containers: [],
  composeProject: null,
  protected: false,
  ...over,
});

describe('Docker resources', () => {
  it('lists images, volumes and networks from the core', async () => {
    const f = stub(
      reply(200, { images: [image()] }),
      reply(200, { volumes: [volume()] }),
      reply(200, { networks: [network()] }),
    );
    expect(await fetchImages('srv-home0001')).toHaveLength(1);
    expect(await fetchVolumes('srv-home0001')).toHaveLength(1);
    expect(await fetchNetworks('srv-home0001')).toHaveLength(1);
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      '/api/servers/srv-home0001/docker/images',
      '/api/servers/srv-home0001/docker/volumes',
      '/api/servers/srv-home0001/docker/networks',
    ]);
  });

  it('image row: size, users, remove only when unused and unprotected', () => {
    const free = html(<ImageRow i={image()} offline={false} onRemove={noop} />);
    expect(free).toContain('nginx:1.27');
    expect(free).toContain('190 MB');
    expect(free).toContain('unbenutzt');
    expect(isDisabled(button(free, 'Image nginx:1.27 entfernen'))).toBe(false);
    const used = html(<ImageRow i={image({ containers: 2 })} offline={false} onRemove={noop} />);
    expect(used).toContain('benutzt von 2 Containern');
    expect(isDisabled(button(used, 'Image nginx:1.27 entfernen'))).toBe(true);
    const prot = html(<ImageRow i={image({ protected: true })} offline={false} onRemove={noop} />);
    expect(prot).toContain('geschützt');
    expect(isDisabled(button(prot, 'Image nginx:1.27 entfernen'))).toBe(true);
    const dangling = html(
      <ImageRow i={image({ tags: [], dangling: true })} offline={false} onRemove={noop} />,
    );
    expect(dangling).toContain('&lt;ohne Tag&gt; cccccccccccc');
  });

  it('volume row: remove disabled while in use or protected', () => {
    const free = html(<VolumeRow v={volume()} offline={false} onRemove={noop} />);
    expect(free).toContain('12 MB');
    expect(isDisabled(button(free, 'Volume nginx-data entfernen'))).toBe(false);
    const used = html(
      <VolumeRow v={volume({ containers: ['nginx'] })} offline={false} onRemove={noop} />,
    );
    expect(used).toContain('nginx');
    expect(isDisabled(button(used, 'Volume nginx-data entfernen'))).toBe(true);
    const prot = html(
      <VolumeRow v={volume({ protected: true })} offline={false} onRemove={noop} />,
    );
    expect(isDisabled(button(prot, 'Volume nginx-data entfernen'))).toBe(true);
  });

  it('network row: remove disabled for builtin, protected and in use', () => {
    const free = html(<NetworkRow n={network()} offline={false} onRemove={noop} />);
    expect(free).toContain('bridge · local · keine Container');
    expect(isDisabled(button(free, 'Netzwerk web entfernen'))).toBe(false);
    for (const over of [
      { name: 'bridge', builtin: true },
      { name: 'bridge', protected: true },
      { name: 'bridge', containers: ['nginx'] },
    ]) {
      const out = html(<NetworkRow n={network(over)} offline={false} onRemove={noop} />);
      expect(isDisabled(button(out, 'Netzwerk bridge entfernen'))).toBe(true);
    }
    expect(html(<NetworkRow n={network()} offline onRemove={noop} />)).toMatch(/disabled=""/);
  });

  it('volume removal sends the typed name (step-up from lib/api)', async () => {
    const f = stub(reply(200, { ok: true }));
    await removeVolume('srv-home0001', 'nginx-data');
    expect(f.mock.calls[0]?.[0]).toBe('/api/servers/srv-home0001/docker/volumes/nginx-data/remove');
    expect(f.mock.calls[0]?.[1]?.body).toBe('{"confirmName":"nginx-data"}');
  });

  it('409 conflict from an old agent: "Agent zu alt, bitte aktualisieren"', async () => {
    stub(
      reply(409, { ok: false, error: 'conflict', message: 'Agent zu alt, bitte aktualisieren' }),
    );
    const err = await fetchImages('srv-home0001').catch((e: unknown) => e);
    expect(isApiError(err, 'conflict')).toBe(true);
    expect(dockerErrorText(err)).toBe('Agent zu alt, bitte aktualisieren');
    expect(dockerErrorText(new ApiError(400, 'confirm_mismatch'))).toBe(
      'Name stimmt nicht. Genau so eintippen.',
    );
    expect(dockerErrorText(new ApiError(409, 'busy'))).toContain('Noch in Benutzung');
  });

  it('area nav marks the current page', () => {
    const out = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/containers/docker?server=srv-home0001']}>
        <ContainersNav />
      </MemoryRouter>,
    );
    expect(CONTAINER_AREAS).toHaveLength(2);
    expect(out).toMatch(/aria-current="page" href="\/containers\/docker\?server=srv-home0001"/);
    expect(out).toContain('href="/containers?server=srv-home0001"');
  });
});

describe('console target', () => {
  it('adds &container=<id> to the WebSocket URL', () => {
    const loc = { protocol: 'https:', host: 'zentrale.ts.net' };
    expect(consoleUrl('srv-home0001', loc, 'ctr-000042')).toBe(
      'wss://zentrale.ts.net/console?serverId=srv-home0001&container=ctr-000042',
    );
    expect(consoleUrl('srv-home0001', loc, null)).toBe(
      'wss://zentrale.ts.net/console?serverId=srv-home0001',
    );
    expect(shellHref({ serverId: 'srv-home0001', id: 'ctr-000042' })).toBe(
      '/console?server=srv-home0001&container=ctr-000042',
    );
  });

  it('agent too old for a container shell', () => {
    expect(containerCloseText('agent_outdated', null, 'web')).toBe(
      'Agent zu alt für eine Shell im Container, bitte aktualisieren.',
    );
  });

  it('targets: running, unprotected containers of that server', () => {
    const list = [
      container({ name: 'web', serverId: 'srv-home0001' }),
      container({ name: 'alt', serverId: 'srv-home0001', state: 'exited' }),
      container({ name: 'hz-agent', serverId: 'srv-home0001', protected: true }),
      container({ name: 'pi-web', serverId: 'srv-pi000001' }),
    ];
    expect(containerTargets(list, 'srv-home0001').map((c) => c.name)).toEqual(['web']);
    expect(containerTargets(list, null)).toEqual([]);
  });
});

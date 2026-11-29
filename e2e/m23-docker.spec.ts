import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUp,
  enrollServer,
  ORIGIN,
  pageFetch,
  signIn,
  withStepUpSession,
  type Totp,
} from './helpers/auth.js';
import { hexId, imageId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M23 Docker komplett (docs/ROADMAP.md, SPEC 6.1b) through the web UI against the
 * real core and a simulated agent:
 * - Details show mounts and only the names of env variables.
 * - A foreign compose project (immich, not created by the Zentrale) gets the stack
 *   actions; "Neustart" asks first and sends stack.op restart with the project name only.
 * - A stopped container is removed after typing its name and the step-up.
 * - Images, volumes and networks are listed; protected ones cannot be removed.
 * - API: wrong name 400, protected container 403, without session 401.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const NAME = `heimserver-m23-${Date.now().toString(36)}`;

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent;
let serverId = '';
const ids: Record<string, string> = {};

function containers(): SimContainer[] {
  const since = new Date(Date.now() - 2 * 86400_000).toISOString();
  const c = (name: string, over: Partial<SimContainer>): SimContainer => ({
    dockerId: hexId(),
    name,
    image: `${name}:e2e`,
    imageId: imageId(),
    state: 'running',
    health: 'none',
    statusText: 'Up 2 days',
    startedAt: since,
    ports: [],
    ...over,
  });
  return [
    c('immich-server', {
      composeProject: 'immich',
      composeService: 'server',
      composeDir: '/srv/immich',
      ports: [{ privatePort: 2283, publicPort: 2283, proto: 'tcp' }],
    }),
    c('immich-db', { composeProject: 'immich', composeService: 'db', composeDir: '/srv/immich' }),
    c('altes-tool', {
      state: 'exited',
      exitCode: 0,
      statusText: 'Exited (0) 3 days ago',
    }),
    c('hz-agent', { image: 'ghcr.io/homelab-zentrale/agent:e2e', role: 'agent' }),
  ];
}

function rpcs(action: string): Record<string, unknown>[] {
  return agent.rpcs.filter((r) => r.action === action).map((r) => r.params);
}

test.beforeAll(async ({ browser }) => {
  // signIn and the step-up session may each wait for a fresh TOTP window.
  test.setTimeout(150_000);
  const enroll = await withStepUpSession(browser, (p, t) => enrollServer(p, t, NAME, 'Zuhause'));
  expect(enroll.status).toBe(200);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  agent = new SimAgent({
    url: AGENT_URL,
    name: NAME,
    token: enroll.data.token,
    containers: containers(),
    docker: true,
  });
  await agent.connect();
  serverId = agent.serverId ?? '';
  await expect
    .poll(async () => {
      const r = await pageFetch<{ containers: { id: string; name: string; serverId: string }[] }>(
        page,
        'GET',
        '/api/containers',
      );
      for (const c of r.data.containers) if (c.serverId === serverId) ids[c.name] = c.id;
      return Object.keys(ids).length;
    })
    .toBe(4);
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
});

test('details show mounts and only env names', async () => {
  await page.goto(`/containers?server=${encodeURIComponent(serverId)}`);
  await page.getByRole('button', { name: 'Details von immich-server' }).click();
  const dialog = page.getByRole('dialog', { name: 'immich-server · Details' });
  const view = dialog.getByTestId('container-details');
  await expect(view).toBeVisible();
  await expect(dialog).toContainText('/srv/immich-server/config → /config');
  await expect(dialog).toContainText('immich-server_data → /data');
  await expect(dialog.getByRole('list', { name: 'Umgebungsvariablen' })).toContainText(
    'DB_PASSWORD',
  );
  await expect(dialog).not.toContainText('DB_PASSWORD=');
  expect(rpcs('container.inspect').at(-1)).toEqual({ id: agent.containers[0]?.dockerId });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('stack restart of a foreign compose project', async () => {
  const bar = page.getByRole('toolbar', { name: 'Stack immich' });
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Neustart: Stack immich' }).click();
  const dialog = page.getByRole('dialog', { name: 'Stack immich: Neustart?' });
  await dialog.getByRole('button', { name: 'Neustart' }).click();
  await expect(dialog).toHaveCount(0);
  expect(rpcs('stack.op')).toEqual([{ project: 'immich', op: 'restart' }]);
  // The protected agent has neither Shell nor Entfernen.
  await expect(page.getByRole('button', { name: 'hz-agent entfernen' })).toHaveCount(0);
});

test('remove a stopped container: typed name, then step-up', async () => {
  await page.getByRole('button', { name: 'altes-tool entfernen' }).click();
  const dialog = page.getByRole('dialog', { name: 'altes-tool entfernen' });
  const confirm = dialog.getByRole('button', { name: 'Entfernen' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Containername').fill('altes-tool');
  await confirm.click();
  await answerStepUp(page, totp);
  await expect(dialog.getByText('altes-tool ist entfernt.')).toBeVisible();
  expect(rpcs('container.remove')).toEqual([
    { id: expect.stringMatching(/^[0-9a-f]{64}$/), removeVolumes: false },
  ]);
  await dialog.getByRole('button', { name: 'Fertig' }).click();
  await expect(page.getByRole('button', { name: 'Details von altes-tool' })).toHaveCount(0);
});

test('images, volumes and networks are listed; protected ones stay', async () => {
  await page.goto(`/containers/docker?server=${encodeURIComponent(serverId)}`);
  const images = page.getByRole('list', { name: `Images auf ${NAME}` });
  await expect(images.getByTestId('docker-image')).toHaveCount(4);
  await expect(images).toContainText('immich-server:e2e');
  await expect(images).toContainText('ohne Tag');
  await expect(
    images.getByRole('button', { name: 'Image ghcr.io/homelab-zentrale/agent:e2e entfernen' }),
  ).toBeDisabled();

  const volumes = page.getByTestId('docker-volume');
  await expect(volumes.filter({ hasText: 'alte_daten' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Volume hz-agent_data entfernen' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Volume alte_daten entfernen' })).toBeEnabled();

  const networks = page.getByTestId('docker-network');
  await expect(networks.filter({ hasText: 'immich_default' })).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Netzwerk bridge entfernen' })).toBeDisabled();
});

test('API refusals: wrong name, protected, no session', async () => {
  const down = await pageFetch<{ error: string }>(
    page,
    'POST',
    `/api/servers/${serverId}/stacks/immich/down`,
    { confirmName: 'falsch' },
  );
  expect(down).toEqual({ status: 400, data: { ok: false, error: 'confirm_mismatch' } });
  const prot = await pageFetch<{ error: string }>(
    page,
    'POST',
    `/api/containers/${ids['hz-agent']}/remove`,
    { confirmName: 'hz-agent' },
  );
  expect(prot.status).toBe(403);
  const anon = await fetch(`${ORIGIN}/api/servers/${serverId}/docker/images`);
  expect(anon.status).toBe(401);
  expect(rpcs('stack.op')).toHaveLength(1);
});

import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUp,
  enrollServer,
  ORIGIN,
  signIn,
  withStepUpSession,
  type Totp,
} from './helpers/auth.js';
import { hexId, imageId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M23 Docker komplett (docs/ROADMAP.md, SPEC 6.1b) against the real core and a simulated
 * agent:
 * - Details of a container show mounts, networks and only the names of the env vars.
 * - A stack restart of a compose project runs stack.op restart on the agent.
 * - A stopped container is removed after typing its name and the step-up.
 * - Images, Volumes, Netzwerke lists an image, a volume and a network; remove is disabled
 *   for protected and built-in ones.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `srv-m23-${SUFFIX}`;

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent;
let serverId = '';

function containers(): SimContainer[] {
  const base = { health: 'none' as const, imageId: imageId(), ports: [] };
  return [
    {
      ...base,
      dockerId: hexId(),
      name: 'web-nginx',
      image: 'nginx:1.27',
      composeProject: 'web',
      composeService: 'nginx',
      state: 'running',
      statusText: 'Up 3 hours',
      startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      ports: [{ privatePort: 80, publicPort: 8080, proto: 'tcp' }],
      cpu: 1.2,
      memBytes: 48 * 1024 ** 2,
    },
    {
      ...base,
      dockerId: hexId(),
      name: 'web-db',
      image: 'postgres:16',
      composeProject: 'web',
      composeService: 'db',
      state: 'running',
      statusText: 'Up 3 hours',
      startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    },
    {
      ...base,
      dockerId: hexId(),
      name: 'alt-job',
      image: 'busybox:1.36',
      state: 'exited',
      exitCode: 0,
      statusText: 'Exited (0) 2 days ago',
    },
    {
      ...base,
      dockerId: hexId(),
      name: 'homelab-agent',
      image: 'ghcr.io/example/homelab-agent:latest',
      state: 'running',
      health: 'healthy',
      statusText: 'Up 2 days',
      role: 'agent',
    },
  ];
}

function row(name: string) {
  return page.locator('.hz-row').filter({ has: page.locator('.hz-row-name', { hasText: name }) });
}

function rpcs(action: string): Record<string, unknown>[] {
  return agent.rpcs.filter((r) => r.action === action).map((r) => r.params);
}

async function openContainers(): Promise<void> {
  await page.goto(`/containers?server=${serverId}`);
  await expect(row('web-nginx')).toBeVisible({ timeout: 15_000 });
}

test.beforeAll(async ({ browser }) => {
  // signIn and the step-up session may each wait for a fresh TOTP window.
  test.setTimeout(180_000);
  // Enroll in a second session, so this page has no step-up yet (remove must ask).
  const token = await withStepUpSession(browser, async (p, t) => {
    const res = await enrollServer(p, t, NAME, 'Zuhause');
    expect(res.status).toBe(200);
    return res.data.token;
  });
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
    token,
    metricsEveryMs: 2000,
    containers: containers(),
  });
  await agent.connect();
  serverId = agent.serverId ?? '';
  expect(serverId).not.toBe('');
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
});

test('Details: mounts, networks and only env names', async () => {
  await openContainers();
  await row('web-nginx').getByRole('button', { name: 'Details von web-nginx' }).click();
  const dialog = page.getByRole('dialog', { name: 'web-nginx · Details' });
  const kv = dialog.getByTestId('container-details');
  await expect(kv).toContainText('läuft', { timeout: 15_000 });
  await expect(kv).toContainText('immer, außer gestoppt');
  await expect(dialog.getByRole('list', { name: 'Mounts' })).toContainText('web-data → /data');
  await expect(dialog.getByRole('list', { name: 'Netzwerke' })).toContainText(
    'web_default · 172.18.0.2',
  );
  await expect(dialog.getByRole('list', { name: 'Ports' })).toContainText(':8080 → 80');
  const env = dialog.getByRole('list', { name: 'Umgebungsvariablen' });
  await expect(env).toContainText('DB_PASSWORD');
  await expect(env).not.toContainText('=');
  await expect(dialog).toContainText('Werte werden nie angezeigt');
  expect(rpcs('container.inspect').length).toBeGreaterThan(0);
  await dialog.getByRole('button', { name: 'Schließen' }).click();
  await expect(dialog).toBeHidden();
});

test('Entfernen only for the stopped container, not for running or protected ones', async () => {
  await openContainers();
  await expect(row('web-nginx').getByRole('button', { name: 'web-nginx entfernen' })).toHaveCount(
    0,
  );
  await expect(
    row('homelab-agent').getByRole('button', { name: 'homelab-agent entfernen' }),
  ).toHaveCount(0);
  await expect(row('alt-job').getByRole('button', { name: 'alt-job entfernen' })).toBeVisible();
});

test('stack restart of the compose project', async () => {
  await openContainers();
  await page.getByRole('button', { name: 'Neustart: Stack web' }).click();
  const dialog = page.getByRole('dialog', { name: 'Stack web: Neustart?' });
  await expect(dialog).toContainText('web');
  await dialog.getByRole('button', { name: 'Neustart' }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  expect(rpcs('stack.op')).toContainEqual({ project: 'web', op: 'restart' });
  await expect(page.getByRole('status').filter({ hasText: 'web neu gestartet' })).toBeAttached();
  await expect(row('web-nginx').locator('.hz-status-label')).toHaveText('UP');
});

test('a stopped container is removed after typing its name and the step-up', async () => {
  await openContainers();
  await row('alt-job').getByRole('button', { name: 'alt-job entfernen' }).click();
  const dialog = page.getByRole('dialog', { name: 'alt-job entfernen' });
  const confirm = dialog.getByRole('button', { name: 'Entfernen' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Containername').fill('alt-jo');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Containername').fill('alt-job');
  await confirm.click();
  // This session has no step-up yet (enrolled in a second one): the code dialog asks.
  await answerStepUp(page, totp);
  await expect(dialog).toContainText('alt-job ist entfernt.', { timeout: 15_000 });
  expect(rpcs('container.remove')).toContainEqual({ id: expect.any(String), removeVolumes: false });
  await dialog.getByRole('button', { name: 'Fertig' }).click();
  await expect(row('alt-job')).toHaveCount(0);
});

test('Images, Volumes, Netzwerke of the server', async () => {
  await page.goto(`/containers/docker?server=${serverId}`);
  const nav = page.getByRole('navigation', { name: 'Bereiche der Container' });
  await expect(nav.getByRole('link', { name: 'Images, Volumes, Netzwerke' })).toHaveAttribute(
    'aria-current',
    'page',
  );

  const images = page.getByRole('list', { name: `Images auf ${NAME}` });
  await expect(images).toContainText('nginx:1.27', { timeout: 15_000 });
  await expect(images).toContainText('190 MB');
  await expect(
    images.getByRole('button', { name: 'Image ghcr.io/example/homelab-agent:latest entfernen' }),
  ).toBeDisabled();
  await expect(images.getByRole('button', { name: 'Image nginx:1.27 entfernen' })).toBeDisabled();

  const volumes = page.getByRole('list', { name: `Volumes auf ${NAME}` });
  await expect(volumes).toContainText('web-data');
  await expect(volumes.getByRole('button', { name: 'Volume web-data entfernen' })).toBeDisabled();
  await expect(volumes.getByRole('button', { name: 'Volume scratch entfernen' })).toBeEnabled();

  const networks = page.getByRole('list', { name: `Netzwerke auf ${NAME}` });
  await expect(networks).toContainText('web_default');
  await expect(networks.getByRole('button', { name: 'Netzwerk bridge entfernen' })).toBeDisabled();

  // The dangling image is free: removing it calls image.remove and drops the row.
  const dangling = images.getByTestId('docker-image').filter({ hasText: 'ohne Tag' });
  await dangling.getByRole('button', { name: /entfernen$/ }).click();
  const dialog = page.getByRole('dialog', { name: /^Image .* entfernen\?$/ });
  await dialog.getByRole('button', { name: 'Entfernen' }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });
  await expect(dangling).toHaveCount(0);
  expect(rpcs('image.remove')).toContainEqual({ id: `sha256:${'b'.repeat(64)}` });
});

import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, signIn, withStepUpSession } from './helpers/auth.js';
import { hexId, imageId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M24 stage 1 (docs/M24-KI-PLAN.md) against the real core and a simulated agent, with
 * no AI key and the module `ai` off:
 * - A container without CPU limit, on :latest and with a port on 0.0.0.0 shows up as
 *   suggestions on "Vorschläge", with severity as shape and text, reason and evidence.
 * - "Anwenden" shows the diff first and then runs container.limit on the agent; after
 *   the next inventory the suggestion is gone.
 * - The server detail lists the suggestions of that server.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `srv-m24-${SUFFIX}`;
const APP = `m24app-${SUFFIX}`;

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let agent: SimAgent;
let serverId = '';

function containers(): SimContainer[] {
  return [
    {
      dockerId: hexId(),
      imageId: imageId(),
      name: APP,
      image: 'webapp:latest',
      state: 'running',
      health: 'healthy',
      statusText: 'Up 3 hours',
      startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
      ports: [{ privatePort: 3000, publicPort: 3000, ip: '0.0.0.0', proto: 'tcp' }],
      cpuLimit: null,
    },
  ];
}

function suggestion(title: string) {
  return page.getByTestId('suggestion').filter({ hasText: title });
}

test.beforeAll(async ({ browser }) => {
  // signIn and the step-up session may each wait for a fresh TOTP window.
  test.setTimeout(180_000);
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
  await signIn(page);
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

test('Vorschläge without a key: limit, :latest and public port', async () => {
  await page.goto('/suggestions');
  await page.getByRole('button', { name: 'Neu prüfen' }).click();
  const limit = suggestion(`${APP} auf ${NAME} ohne CPU-Limit`);
  await expect(limit).toBeVisible({ timeout: 15_000 });
  await expect(limit).toContainText('INFO');
  await expect(limit).toContainText('kein --cpus gesetzt');
  await expect(suggestion(`${APP} auf ${NAME} nutzt :latest`)).toBeVisible();
  await expect(page.getByTestId('suggestion').filter({ hasText: APP })).toHaveCount(3);
  // No key, module off: only a hint, no AI button.
  await expect(page.getByRole('button', { name: 'KI-Analyse' })).toHaveCount(0);
  await expect(page.getByText('Modul „KI-Vorschläge“')).toBeVisible();
});

test('Anwenden shows the diff, sets the limit and the suggestion goes away', async () => {
  await page.goto('/suggestions');
  const title = `${APP} auf ${NAME} ohne CPU-Limit`;
  await suggestion(title).getByRole('button', { name: 'Anwenden …' }).click();
  const dialog = page.getByRole('dialog', { name: 'CPU-Limit setzen' });
  await expect(dialog.getByRole('table', { name: 'Änderungen' })).toContainText('kein Limit');
  await dialog.getByRole('button', { name: 'Anwenden', exact: true }).click();
  await expect(dialog).toContainText('Angewendet', { timeout: 15_000 });
  expect(agent.rpcs.filter((r) => r.action === 'container.limit')).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Fertig' }).click();

  // The agent reported the limit with a fresh inventory: the cause is gone.
  await expect(async () => {
    await page.getByRole('button', { name: 'Neu prüfen' }).click();
    await expect(suggestion(title)).toHaveCount(0, { timeout: 2000 });
  }).toPass({ timeout: 20_000 });
  await expect(suggestion(`${APP} auf ${NAME} nutzt :latest`)).toBeVisible();
});

test('server detail lists the suggestions of the server', async () => {
  await page.goto(`/servers/${serverId}`);
  await expect(suggestion(`${APP} auf ${NAME} nutzt :latest`)).toBeVisible({ timeout: 15_000 });
});

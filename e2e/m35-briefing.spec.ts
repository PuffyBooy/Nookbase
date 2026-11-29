import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, pageFetch, signIn } from './helpers/auth.js';
import { SimAgent, hexId, imageId } from './helpers/sim-agent.js';

/**
 * M35 acceptance (docs/ROADMAP.md, docs/M35-BRIEFING-PLAN.md): a container restart shows
 * up in the briefing at the top of the overview with status shape and text, "Gelesen"
 * collapses it and the core remembers that across a reload, and the wall shows the
 * compact line since 22:00.
 */

const SHOTS = 'docs/screenshots/m35';
const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const NAME = `heimserver-m35-${Date.now().toString(36)}`;
const CONTAINER = `briefing-web-${Date.now().toString(36).slice(-4)}`;

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;
let agent: SimAgent;

test.beforeAll(async ({ browser }) => {
  // signIn and the step-up for the enrollment may each wait for a fresh TOTP window.
  test.setTimeout(120_000);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  const totp = await signIn(page);
  const res = await enrollServer(page, totp, NAME, 'Zuhause');
  expect(res.status).toBe(200);
  agent = new SimAgent({
    url: AGENT_URL,
    name: NAME,
    token: res.data.token,
    containers: [
      {
        dockerId: hexId(),
        name: CONTAINER,
        image: 'nginx:1.27',
        imageId: imageId(),
        state: 'running',
        health: 'none',
        statusText: 'Up 3 days',
        startedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        ports: [],
      },
    ],
  });
  await agent.connect();
});

test.afterAll(async () => {
  agent?.disconnect();
  await context.close();
});

test('a restart shows up in the briefing, "Gelesen" collapses it for good', async () => {
  // Wait for the inventory, then restart the container through the normal route.
  let id = '';
  await expect
    .poll(async () => {
      const r = await pageFetch<{ containers: { id: string; name: string }[] }>(
        page,
        'GET',
        '/api/containers',
      );
      id = r.data.containers.find((c) => c.name === CONTAINER)?.id ?? '';
      return id;
    })
    .not.toBe('');
  const restart = await pageFetch(page, 'POST', `/api/containers/${id}/restart`);
  expect(restart.status).toBe(200);

  await page.goto('/');
  const briefing = page.getByTestId('briefing');
  await expect(briefing).toBeVisible();
  await expect(briefing).toHaveAttribute('data-collapsed', 'false');
  const row = briefing.getByTestId('briefing-row').filter({ hasText: CONTAINER });
  await expect(row).toContainText('Neustart');
  // Status always with shape and text.
  await expect(row.locator('.hz-status-label')).toHaveText(/^(UP|WARN|DOWN|OFF|INFO)$/);
  await expect(page.locator('.hz-tile-head', { hasText: 'Briefing' })).toContainText(/Seit/);
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/briefing.png` });

  await page.getByRole('button', { name: 'Gelesen' }).click();
  await expect(briefing.getByTestId('briefing-row').filter({ hasText: CONTAINER })).toHaveCount(0);

  // Server-side: still read after a reload.
  await page.reload();
  await expect(page.getByTestId('briefing')).toBeVisible();
  await expect(
    page.getByTestId('briefing').getByTestId('briefing-row').filter({ hasText: CONTAINER }),
  ).toHaveCount(0);
  const collapsed = await page.getByTestId('briefing').getAttribute('data-collapsed');
  if (collapsed === 'true') {
    await expect(page.getByTestId('briefing')).toContainText('nichts Neues');
    await page.getByRole('button', { name: 'Anzeigen' }).click();
    await expect(page.getByTestId('briefing')).toContainText('Was passiert ist');
  }
});

test('the wall shows the compact briefing since 22:00', async () => {
  await page.goto('/wall');
  const line = page.getByTestId('wall-briefing');
  await expect(line).toBeVisible();
  await expect(line).toContainText('Seit 22:00');
  await expect(line).toContainText('Neustart');
  // Counts only, never names.
  await expect(line).not.toContainText(CONTAINER);
  await expect(line.locator('.hz-status-label')).toHaveText(/^(UP|WARN|DOWN|OFF|INFO)$/);
});

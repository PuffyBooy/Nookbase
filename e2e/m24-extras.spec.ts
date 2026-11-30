import { readFile } from 'node:fs/promises';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, signIn, withStepUpSession } from './helpers/auth.js';
import { hexId, imageId, SimAgent } from './helpers/sim-agent.js';

/**
 * M24 Zusatzpakete (docs/M24-KI-PLAN.md) against the real core and a simulated agent,
 * without an AI key:
 * - "Warum?" on the OOM alert of a sim container names OOM and the higher limit.
 * - The command palette parses "… neu starten" without a request and offers no
 *   "KI fragen" row while the AI module is off.
 * - The server recipe downloads as YAML without secrets and its preview lists the steps.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `srv-x24-${SUFFIX}`;
const APP = `oomapp-${SUFFIX}`;

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let agent: SimAgent;
let serverId = '';

test.beforeAll(async ({ browser }) => {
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
    acceptDownloads: true,
  });
  page = await context.newPage();
  await signIn(page);
  agent = new SimAgent({
    url: AGENT_URL,
    name: NAME,
    token,
    metricsEveryMs: 2000,
    containers: [
      {
        dockerId: hexId(),
        imageId: imageId(),
        name: APP,
        image: 'webapp:1.4',
        state: 'running',
        health: 'none',
        statusText: 'Up 3 hours',
        startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
        ports: [],
      },
    ],
  });
  await agent.connect();
  serverId = agent.serverId ?? '';
  expect(serverId).not.toBe('');
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
});

test('"Warum?" on an OOM alert names OOM and suggests a higher limit', async () => {
  // The core only takes events for containers it knows from an inventory.
  await page.goto('/containers');
  await expect(page.getByText(APP).first()).toBeVisible({ timeout: 15_000 });
  agent.oomKill(APP);
  await page.goto('/alerts');
  const line = page.getByTestId('alert-line').filter({ hasText: APP }).first();
  await expect(line).toBeVisible({ timeout: 15_000 });
  await line.getByRole('button', { name: /^Warum:/ }).click();
  const dialog = page.getByTestId('explain-dialog');
  await expect(dialog.getByTestId('explain-hint').first()).toContainText(
    'Zu wenig Speicher (OOM-Kill)',
  );
  await expect(dialog.getByTestId('explain-hint').first()).toContainText('sicher');
  await expect(dialog.getByTestId('explain-next')).toContainText('Höheres Speicherlimit');
  // Module ai off: no AI button, only the hint.
  await expect(dialog.getByRole('button', { name: 'KI fragen …' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Schließen' }).click();
});

test('palette: a fixed command needs no request, no AI row without the module', async () => {
  await page.goto('/');
  const asked: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/api/ai/')) asked.push(r.url());
  });
  await expect(page.getByRole('navigation', { name: 'Hauptnavigation' })).toBeVisible();
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Befehlspalette' });
  await expect(palette).toBeVisible();
  const input = palette.getByRole('combobox');
  await expect(input).toBeFocused();
  await input.fill(`${APP} neu starten`);
  await expect(palette.getByRole('option').first()).toContainText(`${APP} neu starten`);
  await input.fill('warum ist der pi langsam');
  await expect(palette.getByRole('option', { name: /KI fragen/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(asked).toEqual([]);
});

test('Server-Rezept: export without secrets, preview lists the steps', async () => {
  await page.goto(`/servers/${serverId}`);
  const tile = page.getByTestId('recipe-tile');
  await expect(tile).toBeVisible({ timeout: 15_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    tile.getByRole('button', { name: 'Rezept exportieren' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.rezept\.yaml$/);
  const path = await download.path();
  const yaml = await readFile(path, 'utf8');
  expect(yaml).toContain('kind: homelab-zentrale/server-rezept');
  expect(yaml).not.toMatch(/PASSWORD|ADMIN_TOKEN/);

  await tile.getByRole('button', { name: 'Rezept anwenden …' }).click();
  const dialog = page.getByTestId('recipe-import');
  await dialog.getByLabel('oder YAML einfügen').fill(yaml);
  await dialog.getByRole('button', { name: 'Vorschau' }).click();
  await expect(dialog.getByRole('list', { name: 'Schritte' })).toBeAttached();
  await expect(dialog).toContainText(`Von ${NAME}`);
  await dialog.getByRole('button', { name: 'Schließen' }).click();
});

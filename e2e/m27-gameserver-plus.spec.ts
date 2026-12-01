import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { ORIGIN, pageFetch, signIn } from './helpers/auth.js';

/**
 * M27 Gameserver Plus smoke against the real core: the game catalog with neutral
 * generated tiles, the game page with profiles and the rule-based RAM advice, and
 * the friend console blocks behind the share API.
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  await signIn(page);
});

test.afterAll(async () => {
  await context?.close();
});

test('catalog: a tile per game, no publisher artwork', async () => {
  await page.goto('/games/new');
  const res = await pageFetch<{ entries: { id: string }[] }>(page, 'GET', '/api/games/catalog');
  expect(res.status).toBe(200);
  const body = res.data;
  expect(body.entries.length).toBeGreaterThanOrEqual(13);

  const catalog = page.getByTestId('catalog');
  await expect(catalog).toBeVisible();
  await expect(catalog.locator('.hz-tpl')).toHaveCount(body.entries.length);
  // Pictures only through the core (/api/media), never a foreign host.
  for (const src of await catalog
    .locator('img')
    .evaluateAll((l) => l.map((i) => i.getAttribute('src')))) {
    expect(src).toMatch(/^\/api\/media\/game\//);
  }
  const mc = catalog.locator('.hz-tpl').filter({ hasText: 'Minecraft Java' });
  // Generated cover (colours and pattern per game), never a publisher image.
  await expect(mc.locator('.app-cover')).toHaveCount(1);
  await expect(mc).toContainText('Spieler');
});

test('game page: profile fills the form, RAM by fixed rules, AI never needed', async () => {
  await page.goto('/games/new');
  await page
    .getByTestId('catalog')
    .locator('.hz-tpl')
    .filter({ hasText: 'Minecraft Java' })
    .click();
  const order = page.getByTestId('quick-order');
  await expect(order).toBeVisible();
  await expect(order.getByRole('button', { name: 'Bestellen' })).toBeVisible();

  const neo = order.getByRole('radio', { name: /Modded \(NeoForge\)/ });
  await neo.click();
  await expect(neo).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByLabel('Server-Typ')).toHaveValue('NEOFORGE');

  await order.getByLabel('Spieler gleichzeitig').fill('25');
  await order.getByLabel('Anzahl Mods').fill('60');
  await expect(order.getByTestId('ram-advice')).toContainText('Empfohlen 6 GB');
  await expect(order.getByTestId('ram-advice')).toContainText('+2 GB für 25 Spieler');
  // The full form stays reachable below.
  await expect(page.getByRole('button', { name: 'Aufsetzen' })).toBeVisible();
});

test('friend console: unknown link gets nothing, admin routes need a session', async () => {
  const anon = await context.browser()?.newContext({ baseURL: ORIGIN });
  const r = await anon?.request.get('/api/games/catalog');
  expect(r?.status()).toBe(401);
  const blocks = await anon?.request.get('/s/api/console/blocks', {
    headers: { authorization: 'Bearer ' + 'x'.repeat(43) },
  });
  expect(blocks?.ok()).toBe(false);
  await anon?.close();
});

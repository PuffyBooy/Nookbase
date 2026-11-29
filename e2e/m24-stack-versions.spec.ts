import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, signIn, withStepUpSession } from './helpers/auth.js';
import { hexId, imageId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M24 Docker schnell wechseln (docs/M24-KI-PLAN.md, SPEC 6.1c) against the real core
 * and a simulated agent:
 * - The stack page lists the saved versions.
 * - Pinning creates a new version; switching back to the older one runs stack.apply
 *   with the digests of that version and reports "Neue Version läuft".
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `srv-m24-${SUFFIX}`;

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let agent: SimAgent;
let serverId = '';

function containers(): SimContainer[] {
  const base = { health: 'none' as const, ports: [], statusText: 'Up 3 hours' };
  return [
    {
      ...base,
      dockerId: hexId(),
      imageId: imageId(),
      name: 'shop-web',
      image: 'nginx:1.27',
      composeProject: 'shop',
      composeService: 'web',
      state: 'running',
    },
    {
      ...base,
      dockerId: hexId(),
      imageId: imageId(),
      name: 'shop-db',
      image: 'postgres:16',
      composeProject: 'shop',
      composeService: 'db',
      state: 'running',
    },
  ];
}

const applies = () => agent.rpcs.filter((r) => r.action === 'stack.apply').map((r) => r.params);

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

test('versions list: save the current state', async () => {
  await page.goto(`/containers?server=${serverId}`);
  await page.getByRole('link', { name: 'Versionen: Stack shop' }).click();
  await expect(page).toHaveURL(new RegExp(`/containers/stacks/${serverId}/shop`));
  await expect(page.getByText('Noch keine Version')).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Version speichern' }).click();
  const rows = page.getByTestId('stack-revision');
  await expect(rows).toHaveCount(1, { timeout: 15_000 });
  await expect(rows.first()).toContainText('web: nginx:1.27');
  await expect(rows.first()).toContainText('UP');
});

test('pin, then switch back to the older version', async () => {
  await page.getByRole('link', { name: 'Images', exact: true }).click();
  await page.getByRole('button', { name: 'Auf Digest festnageln' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Festnageln' }).click();
  await expect(page.getByTestId('stack-job')).toContainText('Neue Version läuft', {
    timeout: 20_000,
  });
  await expect(page.getByTestId('stack-service').first()).toContainText('festgenagelt');

  await page.getByRole('link', { name: 'Versionen', exact: true }).click();
  const rows = page.getByTestId('stack-revision');
  await expect(rows).toHaveCount(2, { timeout: 15_000 });
  await expect(rows.first()).toContainText('Festgenagelt');
  await rows
    .nth(1)
    .getByRole('button', { name: /Zu dieser Version wechseln/ })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('Änderung der Images')).toContainText('web:', {
    timeout: 15_000,
  });
  await dialog.getByRole('button', { name: 'Wechseln' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('stack-job')).toContainText('Neue Version läuft', {
    timeout: 20_000,
  });
  const last = applies().at(-1) as { images: Record<string, string>; rollback: unknown };
  expect(last.rollback).toBeNull();
  expect(last.images.web).toMatch(/^nginx:1\.27@sha256:[0-9a-f]{64}$/);
  expect(last.images.db).toMatch(/^postgres:16@sha256:[0-9a-f]{64}$/);
});

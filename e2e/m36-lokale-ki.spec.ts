import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, setModules, signIn, type Totp } from './helpers/auth.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M36 smoke (docs/M36-LOKALE-KI-PLAN.md) against the real core and a simulated agent,
 * no Ollama: with the module `ai` on, Einstellungen → KI shows the section "Lokale KI",
 * and the performance check for the simulated server answers with a verdict as shape
 * and text, cores, RAM and the reasons. Nothing is installed.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `srv-m36-${SUFFIX}`;

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent | undefined;

test.beforeAll(async ({ browser }) => {
  // signIn and the step-up may each wait for a fresh TOTP window.
  test.setTimeout(180_000);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  const enroll = await enrollServer(page, totp, NAME, 'Zuhause');
  expect(enroll.status).toBe(200);
  await setModules(page, totp, { ai: true });
  agent = new SimAgent({
    url: AGENT_URL,
    name: NAME,
    token: enroll.data.token,
    metricsEveryMs: 2000,
    ramUsed: 4 * 1024 ** 3,
    ramTotal: 16 * 1024 ** 3,
  });
  await agent.connect();
  expect(agent.serverId ?? '').not.toBe('');
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
});

test('Einstellungen → KI shows "Lokale KI" and the performance check', async () => {
  await page.goto('/settings#ki');
  const section = page.getByRole('region', { name: 'Lokale KI' });
  await expect(section).toBeVisible({ timeout: 15_000 });
  await expect(section).toContainText('Optional');
  await section.getByLabel('Server').selectOption({ label: NAME });
  await section.getByRole('button', { name: 'Leistung prüfen' }).click();
  await expect(section.getByText(/GEEIGNET|KNAPP|ZU SCHWACH/)).toBeVisible({ timeout: 15_000 });
  await expect(section).toContainText('Kerne');
  await expect(section).toContainText('RAM frei');
  // Nothing was installed by the check.
  await expect(section.getByRole('button', { name: 'Lokale KI entfernen' })).toHaveCount(0);
});

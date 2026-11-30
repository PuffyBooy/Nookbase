import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import {
  answerStepUpIfAsked,
  enrollServer,
  ORIGIN,
  pageFetch,
  setModules,
  signIn,
  stepUpCall,
  type Totp,
} from './helpers/auth.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M41 NAS-Integration (docs/ROADMAP.md) against the real core and a simulated home
 * server: Settings → Backup → "NAS" shows the guide, a share is added (step-up), the
 * agent mounts it at /opt/homelab/nas/<name>, the password never comes back, and
 * "Aushängen" (step-up) takes it down.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const HOME = `heim-m41-${SUFFIX}`;
const NAME = `nas${SUFFIX}`.slice(0, 20);
const SMB_PASSWORD = 'e2e-' + 'n'.repeat(8);

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let home: SimAgent;

function tileByTitle(p: Page, title: string): Locator {
  return p.locator(`section.hz-tile:has(.hz-tile-title > span:text-is("${title}"))`);
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    locale: 'de-AT',
    viewport: { width: 1280, height: 1000 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  await setModules(page, totp, { storage: true });
  const enroll = await enrollServer(page, totp, HOME, 'Keller');
  expect(enroll.status).toBe(200);
  home = new SimAgent({ url: AGENT_URL, name: HOME, token: enroll.data.token, containers: [] });
  await home.connect();
});

test.afterAll(async () => {
  await stepUpCall(page, totp, 'DELETE', `/api/storage/nas/mounts/${NAME}`).catch(() => undefined);
  home?.disconnect();
  await context?.close();
});

test('guide, add a share with step-up, mounted; password never shown; unmount', async () => {
  await page.goto('/settings#nas');
  const tile = tileByTitle(page, 'NAS');
  await expect(tile).toBeVisible({ timeout: 15_000 });
  await expect(tile).toContainText('ohne Admin-Rechte');
  await expect(tile).toContainText('/opt/homelab/nas/<name>');

  await tile.getByRole('button', { name: 'Freigabe hinzufügen' }).click();
  const form = tile.locator('form', {
    has: page.getByRole('button', { name: 'Speichern und einbinden' }),
  });
  await form.getByLabel('Name', { exact: true }).fill(NAME);
  await form.getByLabel('Server', { exact: true }).selectOption({ label: HOME });
  await form.getByLabel('NAS-Adresse').fill('192.168.1.20');
  await form.getByLabel('Passwort').fill(SMB_PASSWORD);
  await form.getByRole('button', { name: 'Speichern und einbinden' }).click();
  await answerStepUpIfAsked(page, totp);

  await expect(tile).toContainText(`//192.168.1.20/zentrale → /opt/homelab/nas/${NAME}`, {
    timeout: 20_000,
  });
  await expect(tile).toContainText('Eingebunden');
  expect(home.nasMounts.get(NAME)).toBe(true);
  expect(home.nasPasswordsReceived).toBe(1);

  const api = await pageFetch<unknown>(page, 'GET', '/api/storage/nas');
  expect(JSON.stringify(api.data)).not.toContain(SMB_PASSWORD);
  await expect(page.locator('body')).not.toContainText(SMB_PASSWORD);

  const res = await new AxeBuilder({ page })
    .include('section.hz-tile')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze();
  const serious = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => v.id)).toEqual([]);

  const row = tile.locator('.hz-row', { hasText: `/opt/homelab/nas/${NAME}` });
  await row.getByRole('button', { name: 'Aushängen' }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(row).toContainText('Nicht eingebunden', { timeout: 20_000 });
  expect(home.nasMounts.get(NAME)).toBe(false);
});

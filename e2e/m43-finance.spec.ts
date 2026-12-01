import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_LEGACY_UI_ENV, E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';

/**
 * M43 Finanzen (docs/ROADMAP.md) smoke test against an own core with HZ_DEMO=1: the core
 * answers with an Austrian demo household instead of Firefly III and Ghostfolio.
 * - Module off: the routes answer 404.
 * - Module on (step-up): the page shows the month in numbers, the goals as pictures
 *   (Motorrad from a Firefly piggy bank), 12 months, categories and accounts.
 * - A manual goal takes a deposit; a new goal gets an own photo that is shown filled.
 * Screenshots in test-results/screenshots/m43/ in dark, light and wall.
 */

const PORT = 8093;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m43';
const SHOTS = 'test-results/screenshots/m43';

/** Smallest valid PNG (1 x 1, opaque). */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let core: ChildProcess | null = null;
let context: BrowserContext;
let page: Page;
let totp: TOTP;
let lastStep = -1;

async function freshCode(): Promise<string> {
  let step = Math.floor(Date.now() / 30_000);
  if (step <= lastStep) {
    await new Promise((r) => setTimeout(r, (lastStep + 1) * 30_000 - Date.now() + 250));
    step = Math.floor(Date.now() / 30_000);
  }
  lastStep = step;
  return totp.generate();
}

async function waitForHealth(): Promise<void> {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    try {
      // Loopback only: the core this spec started itself.
      const res = await fetch(`${ORIGIN}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('finance core did not start');
}

async function api<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  return page.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(p as string, {
        method: m as string,
        headers: b === undefined ? {} : { 'Content-Type': 'application/json' },
        body: b === undefined ? null : JSON.stringify(b),
        credentials: 'same-origin',
      });
      return { status: res.status, data: (await res.json().catch(() => null)) as never };
    },
    [method, path, body] as const,
  );
}

async function themes(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['dark', 'light', 'wall'] as const) {
    await page.emulateMedia({ colorScheme: theme === 'wall' ? 'dark' : theme });
    await page.evaluate(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))',
    );
    await page.evaluate(`document.documentElement.dataset.theme = '${theme}'`);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.evaluate('document.fonts.ready');
    await page.waitForTimeout(700);
    await page.screenshot({ path: `${SHOTS}/${name}-${theme}.png`, fullPage: true });
  }
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate("document.documentElement.dataset.theme = 'dark'");
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(DATA, { recursive: true });
  core = spawn('node', ['apps/core/dist/index.js'], {
    env: {
      ...process.env,
      HZ_SECRET_KEY: Buffer.alloc(32, 4).toString('base64'),
      HZ_PORT: String(PORT),
      HZ_DATA_DIR: DATA,
      HZ_SETUP_TOKEN: E2E_SETUP_TOKEN,
      ...E2E_LEGACY_UI_ENV,
      HZ_DEMO: '1',
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  await waitForHealth();

  context = await browser.newContext({ baseURL: ORIGIN, colorScheme: 'dark' });
  page = await context.newPage();
  await page.goto(`/setup#token=${E2E_SETUP_TOKEN}`);
  await page.getByLabel('Benutzername').fill(USER);
  await page.getByLabel('Passwort', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Passwort wiederholen').fill(PASSWORD);
  await page.getByRole('button', { name: 'Weiter' }).click();
  const secret = await page.getByTestId('totp-secret').getAttribute('data-secret');
  totp = new TOTP({ secret: Secret.fromBase32(secret ?? ''), digits: 6, period: 30 });
  await page.getByLabel('Code aus der App').fill(await freshCode());
  await page.getByRole('button', { name: 'Bestätigen' }).click();
  await page.getByRole('button', { name: 'Ich habe sie gesichert' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
});

test.afterAll(async () => {
  await context?.close();
  core?.kill('SIGTERM');
});

test('module off: routes answer 404 and the page says it is off', async () => {
  expect((await api('GET', '/api/finance/overview')).status).toBe(404);
  await page.goto('/finance');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Finanzen ist ausgeschaltet');
  // Switching on needs step-up (MODULES_ENABLE_STEP_UP).
  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
  expect((await api('PUT', '/api/settings/modules', { finance: true })).status).toBe(200);
});

test('Finanzen shows numbers, goals as pictures, 12 months, categories and accounts', async () => {
  await page.goto('/finance');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Finanzen');
  const metrics = page.getByTestId('finance-metrics');
  await expect(metrics).toContainText('Kontostand');
  await expect(metrics).toContainText('Einnahmen');
  await expect(metrics).toContainText('Ausgaben');
  await expect(metrics).toContainText('Sparquote');
  await expect(metrics).toContainText('Vermögen');
  await expect(metrics).toContainText('Übrig');
  // Motorrad fills from the Firefly piggy bank (4.850 € of 12.900 € in the demo).
  await expect(page.getByRole('img', { name: /^Motorrad, \d+ % gespart$/ })).toBeVisible();
  await expect(page.getByTestId('finance-goals')).toContainText('4.850 € von 12.900 €');
  await expect(page.locator('.hz-mbars-col')).toHaveCount(12);
  await expect(page.getByTestId('finance-categories')).toContainText('Lebensmittel');
  await expect(page.getByTestId('finance-accounts')).toContainText('••');
  // Month switcher: back one month and forward again.
  const month = await page.getByTestId('finance-month').innerText();
  await page.getByRole('button', { name: /^Vormonat/ }).click();
  await expect(page.getByTestId('finance-month')).not.toHaveText(month);
  await page.getByRole('button', { name: /^Nächster Monat/ }).click();
  await expect(page.getByTestId('finance-month')).toHaveText(month);
  await themes('finance');
  // Phone width: no label collisions, nothing wider than the screen.
  const desk = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate('document.fonts.ready');
  await page.waitForTimeout(500);
  expect(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')).toBe(
    true,
  );
  await page.screenshot({ path: `${SHOTS}/finance-mobile-dark.png`, fullPage: true });
  if (desk) await page.setViewportSize(desk);
});

test('a manual goal takes a deposit', async () => {
  await page.goto('/finance');
  await page.getByRole('button', { name: 'Notgroschen: Einzahlen' }).click();
  const dialog = page.getByRole('dialog', { name: /Notgroschen: Einzahlen/ });
  await dialog.getByLabel('Betrag €').fill('150');
  await dialog.getByLabel('Notiz (optional)').fill('Test');
  await dialog.getByRole('button', { name: 'Einzahlen', exact: true }).last().click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('finance-goals')).toContainText('6.650 € von 9.000 €');
});

test('a new goal with an own photo is shown filled', async () => {
  await page.goto('/finance');
  await page.getByRole('button', { name: 'Neues Ziel' }).click();
  const dialog = page.getByRole('dialog', { name: 'Neues Sparziel' });
  await dialog.getByLabel('Name').fill('Vespa');
  await dialog.getByLabel('Zielbetrag €').fill('4.000');
  await dialog.getByLabel('Schon gespart €').fill('1.000');
  // Not a picture: refused before the upload.
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'bild.png',
    mimeType: 'image/png',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await expect(dialog).toContainText('Nur PNG, JPEG oder WebP.');
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'vespa.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  await dialog.getByRole('button', { name: 'Ziel anlegen' }).click();
  await expect(dialog).toBeHidden();
  const card = page.locator('.app-goal').filter({ hasText: 'Vespa' });
  await expect(card.getByRole('img', { name: 'Vespa, 25 % gespart' })).toBeVisible();
  await expect(card.locator('img.hz-goal-img')).toHaveCount(2);
  // The browser loaded the stored photo (a refused or broken image has no size).
  await expect
    .poll(() =>
      card
        .locator('img.hz-goal-full')
        .evaluate((img) => (img as unknown as { naturalWidth: number }).naturalWidth),
    )
    .toBeGreaterThan(0);
  await themes('finance-photo');
});

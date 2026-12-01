import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';

/**
 * M42 "Für alle deploybar und anpassbar": a fresh installation in English (no
 * E2E_LEGACY_UI_ENV) with HZ_DEMO=1 on its own core (port 8142, own data folder, own
 * TOTP). Setup → wizard (name, logo, accent, language, modules, start page) → overview in
 * German → this device back to English in Einstellungen → Darstellung → wizard again and
 * skip. English screenshots for the README in docs/screenshots/m42/.
 */

const PORT = 8142;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m42';
const SHOTS = 'docs/screenshots/m42';
/** A 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  'utf8',
);

test.describe.configure({ mode: 'serial', timeout: 120_000 });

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
  throw new Error('m42 core did not start');
}

async function shot(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate('document.fonts.ready');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

/**
 * Answers the step-up dialog if it shows up (module switches with credentials). Waits
 * until either the dialog or `done` is visible, so a late dialog is not missed.
 */
async function stepUpIfAsked(done: Locator): Promise<void> {
  const dialog = page.getByRole('dialog', { name: /Confirm with code|Mit Code bestätigen/ });
  await expect(dialog.or(done).first()).toBeVisible();
  if (await dialog.isVisible()) {
    await dialog.getByLabel('Code').fill(await freshCode());
    await dialog.getByRole('button', { name: /Confirm|Bestätigen/ }).click();
  }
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
      HZ_DEMO: '1',
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  await waitForHealth();
  context = await browser.newContext({ baseURL: ORIGIN, colorScheme: 'dark' });
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
  core?.kill('SIGTERM');
});

test('a new installation starts in English and opens the wizard after the setup', async () => {
  await page.goto(`/setup#token=${E2E_SETUP_TOKEN}`);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Create the admin account.');
  await page.getByLabel('Username').fill(USER);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repeat password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Next' }).click();
  const secret = await page.getByTestId('totp-secret').getAttribute('data-secret');
  totp = new TOTP({ secret: Secret.fromBase32(secret ?? ''), digits: 6, period: 30 });
  await page.getByLabel('Code from the app').fill(await freshCode());
  await page.getByRole('button', { name: 'Confirm' }).click();
  await page.getByRole('button', { name: 'I have saved them' }).click();

  await expect(page).toHaveURL(`${ORIGIN}/welcome`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Name your hub.');
  // Back to the start page sends a new admin to the wizard again.
  await page.goto('/');
  await expect(page).toHaveURL(`${ORIGIN}/welcome`);
});

test('wizard: name and logo, SVG refused', async () => {
  await page.getByLabel('Name', { exact: true }).fill('Lab North');
  await page.getByTestId('logo-input').setInputFiles({
    name: 'logo.svg',
    mimeType: 'image/svg+xml',
    buffer: SVG,
  });
  await expect(page.getByText('Only PNG or WebP.')).toBeVisible();
  await page.getByTestId('logo-input').setInputFiles({
    name: 'logo.png',
    mimeType: 'image/png',
    buffer: PNG,
  });
  await expect(page.getByRole('img', { name: 'Logo preview' })).toBeVisible();
  await shot('wizard-name-dark');
  await page.getByRole('button', { name: 'Next' }).click();
});

test('wizard: accent colour through the CSS variables', async () => {
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pick the colours.');
  await page.getByTestId('accent-choices').getByText('Violet').click();
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'violet');
  const accent = await page.evaluate<string>(
    "getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()",
  );
  expect(accent).toBe('#a78bfa');
  // The theme preview applies at once; back to the device theme for the screenshots.
  const themes = page.getByTestId('theme-choices');
  await themes.getByText('Light', { exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await themes.getByText('Follow the device', { exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await shot('wizard-look-dark');
  await page.getByRole('button', { name: 'Next' }).click();
});

test('wizard: language switch to German applies at once', async () => {
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Choose the language.');
  await page.getByTestId('language-choices').getByText('Deutsch').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sprache wählen.');
  await expect(page.locator('html')).toHaveAttribute('lang', 'de-AT');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Module einschalten.');
  // GitHub needs a fresh code to switch on (step-up).
  const github = page.getByTestId('wizard-modules').getByRole('switch', { name: 'GitHub' });
  await expect(github).toHaveAttribute('aria-checked', 'false');
  await github.click();
  await stepUpIfAsked(
    page.locator(
      '[data-testid="wizard-modules"] [role="switch"][aria-label="GitHub"][aria-checked="true"]',
    ),
  );
  await expect(github).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Startseite anordnen.');
  await page.getByTestId('layout-choices').getByText('Kompakt').click();
  await page.getByRole('button', { name: 'Fertig' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(page.getByRole('navigation', { name: 'Hauptnavigation' })).toContainText(
    'Übersicht',
  );
  await expect(page).toHaveTitle(/Lab North$/);
  // The wizard is done: the start page stays.
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN}/`);
});

test('this device can switch back to English; the wizard opens again from the settings', async () => {
  await page.goto('/settings#darstellung');
  const tile = page.getByTestId('appearance');
  await tile.getByLabel('Sprache auf diesem Gerät').selectOption('en');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toContainText('Overview');
  // After a reload too (the device choice is kept in this browser).
  await page.goto('/');
  // The sidebar link (the GitHub tile on the overview links to Settings too).
  await expect(page.locator('a[href="/settings"]', { hasText: 'Settings' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText(/läuft|Problem/);
  await shot('overview-dark');
  await page.evaluate("document.documentElement.dataset.theme = 'light'");
  await shot('overview-light');
  await page.evaluate("document.documentElement.dataset.theme = 'dark'");

  await page.goto('/settings#darstellung');
  await page.getByRole('link', { name: 'Open setup wizard' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/welcome`);
  // An unsaved preview does not stay behind after skipping.
  await page.getByRole('button', { name: 'Next' }).click();
  await page.getByTestId('accent-choices').getByText('Amber').click();
  await expect(page.locator('html')).not.toHaveAttribute('data-accent', 'violet');
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/`);
  await expect(page.locator('html')).toHaveAttribute('data-accent', 'violet');
  // Skipped stays skipped: the start page is not sent back to the wizard.
  await page.goto('/');
  await expect(page).toHaveURL(`${ORIGIN}/`);
  // The sidebar link (the GitHub tile on the overview links to Settings too).
  await expect(page.locator('a[href="/settings"]', { hasText: 'Settings' })).toBeVisible();
});

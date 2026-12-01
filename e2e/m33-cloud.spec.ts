import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_LEGACY_UI_ENV, E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';

/**
 * M33 Cloud-Ausbau (docs/ROADMAP.md) smoke test against an own core. No provider is
 * called: the spec checks the module gate of a provider, the budget tile over all clouds
 * (forecast, hard stop, setting the limit) and the Hetzner account tile (token checked in
 * the browser, never sent when malformed).
 */

const PORT = 8091;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m33';

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let core: ChildProcess | null = null;
let context: BrowserContext | null = null;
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
  throw new Error('m33 core did not start');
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

function stop(): void {
  core?.kill('SIGTERM');
  core = null;
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  // Retry-safe: a core of an earlier attempt goes first, the data starts empty.
  stop();
  await context?.close();
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(DATA, { recursive: true });
  core = spawn('node', ['apps/core/dist/index.js'], {
    env: {
      ...process.env,
      HZ_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
      HZ_PORT: String(PORT),
      HZ_DATA_DIR: DATA,
      HZ_SETUP_TOKEN: E2E_SETUP_TOKEN,
      ...E2E_LEGACY_UI_ENV,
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
  context = null;
  stop();
});

test('a provider module is off by default; switching it on needs step-up', async () => {
  expect((await api('GET', '/api/cloud/hetzner')).status).toBe(404);
  expect(
    (await api('PUT', '/api/settings/modules', { cloud: true, cloudhetzner: true })).status,
  ).toBe(403);
  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
  expect(
    (await api('PUT', '/api/settings/modules', { cloud: true, cloudhetzner: true })).status,
  ).toBe(200);
  expect((await api('GET', '/api/cloud/hetzner')).status).toBe(200);
  expect((await api('GET', '/api/cloud/vultr')).status).toBe(404);
});

test('budget tile over all clouds: forecast, hard stop, set the limit', async () => {
  await page.goto('/cloud');
  const tile = page.getByTestId('cloud-budget');
  await expect(tile).toContainText('Prognose');
  await expect(tile).toContainText('Monat bisher');
  await expect(page.getByRole('switch', { name: 'Harte Grenze bei 100 %' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.getByLabel('Budget €/Monat (alle Clouds)').fill('35');
  await page.getByRole('button', { name: 'Budget speichern' }).click();
  await expect(page.getByTestId('cloud-budget-form')).toContainText('Gespeichert.');
  await expect
    .poll(async () => (await api<{ limitEur: number }>('GET', '/api/cloud/budget')).data.limitEur)
    .toBe(35);
  await page.reload();
  await expect(page.getByTestId('cloud-budget')).toContainText('35,00');
});

test('Hetzner account tile: not set up, a malformed token is refused in the browser', async () => {
  await page.goto('/cloud');
  await expect(page.getByTestId('provider-status-hetzner')).toContainText(
    'Hetzner Cloud ist noch nicht eingerichtet',
  );
  const form = page.getByTestId('provider-form-hetzner');
  await form.getByLabel('API-Token (Lesen und Schreiben)').fill('zu-kurz');
  await form.getByRole('button', { name: 'Speichern' }).click();
  await expect(form).toContainText('Hetzner-API-Token: 64 Buchstaben und Ziffern.');
  const s = await api<{ secretSet: boolean }>('GET', '/api/cloud/hetzner');
  expect(s.data.secretSet).toBe(false);
  // Only one amber button on the page: no account form uses it.
  await expect(page.locator('.hz-btn-primary')).toHaveCount(0);
});

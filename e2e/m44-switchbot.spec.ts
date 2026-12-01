import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_LEGACY_UI_ENV, E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';

/**
 * SwitchBot smoke test against an own core with HZ_DEMO=1: the core talks to an
 * in-memory demo cloud instead of api.switch-bot.com.
 * - Module off: the routes answer 404; the page shows the setup guide once it is on.
 * - Token and secret saved (step-up): the lock and the devices show up under "Zuhause".
 * - Zusperren works at once; Aufsperren asks to confirm and then for the code.
 * Screenshots in test-results/screenshots/m44/ in dark, light and wall.
 */

const PORT = 8096;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m44';
const SHOTS = 'test-results/screenshots/m44';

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
  throw new Error('switchbot core did not start');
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
      HZ_SECRET_KEY: Buffer.alloc(32, 6).toString('base64'),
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

test('module off: routes answer 404; on, the page shows the guide', async () => {
  expect((await api('GET', '/api/switchbot')).status).toBe(404);
  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
  expect((await api('PUT', '/api/settings/modules', { switchbot: true })).status).toBe(200);
  await page.goto('/switchbot');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('SwitchBot');
  await expect(page.getByTestId('switchbot-guide')).toBeVisible();
  // The nav lists it in "Zuhause".
  await expect(page.getByRole('link', { name: /SwitchBot/ }).first()).toBeVisible();
});

test('with token and secret the lock and the devices show up', async () => {
  await page.getByLabel('Token').fill('demo-aaaaaaaaaaaaaaaaaaaa');
  await page.getByLabel('Secret').fill('demo-bbbbbbbb');
  await page.getByRole('button', { name: 'Speichern' }).click();
  await expect(page.getByText('Gespeichert.')).toBeVisible();
  await expect(page.getByTestId('switchbot-lock')).toContainText('zugesperrt');
  await expect(page.getByTestId('switchbot-device')).toHaveCount(6);
  // Values in Austrian format.
  await expect(
    page.getByTestId('switchbot-device').filter({ hasText: 'Schlafzimmer' }),
  ).toContainText('21,4 °C');
  await themes('switchbot');
});

test('Zusperren at once, Aufsperren with confirm and code', async () => {
  await page.goto('/switchbot');
  await page.getByTestId('switchbot-lock-btn').click();
  await expect
    .poll(
      async () =>
        (await api<{ events: { kind: string }[] }>('GET', '/api/switchbot/events')).data.events[0]
          ?.kind,
    )
    .toBe('lock');
  // The step-up from saving may still be active (15 min): then no code dialog.
  await page.getByTestId('switchbot-unlock-btn').click();
  const confirm = page.getByRole('dialog', { name: /aufsperren\?/ });
  await confirm.getByRole('button', { name: 'Aufsperren' }).click();
  const stepUp = page.getByRole('dialog', { name: 'Mit Code bestätigen' });
  if (await stepUp.isVisible().catch(() => false)) {
    await stepUp.getByLabel('Code').fill(await freshCode());
    await stepUp.getByRole('button', { name: 'Bestätigen' }).click();
  }
  await expect(confirm).toHaveCount(0);
  await expect(page.getByTestId('switchbot-lock')).toContainText('offen');
  const ev = await api<{ events: { kind: string; by: string }[] }>('GET', '/api/switchbot/events');
  expect(ev.data.events[0]).toMatchObject({ kind: 'unlock', by: 'admin' });
  await themes('switchbot-unlocked');
});

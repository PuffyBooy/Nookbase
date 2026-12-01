import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_LEGACY_UI_ENV, E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';
import { FAKE_HA_TOKEN, FakeHa } from './helpers/fake-ha.js';

/**
 * M39 Teil 2 guest door link smoke (docs/ROADMAP.md), own core and the fake Home
 * Assistant like M31: the admin creates the link with step-up, the guest opens
 * /s/d/<token> without login, confirms, HA gets one lock.open; after the 5 minute
 * window the page says the link is no longer valid. The core has no test clock, so this
 * spec waits for the real window.
 */

const PORT = 8095;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m38-door';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 7)]);

test.describe.configure({ mode: 'serial', timeout: 240_000 });

let core: ChildProcess | null = null;
let context: BrowserContext;
let guestCtx: BrowserContext;
let page: Page;
let totp: TOTP;
let lastStep = -1;
const ha = new FakeHa();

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
  throw new Error('door core did not start');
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

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  ha.put('camera.tuer', 'idle', { friendly_name: 'Kamera Tür' });
  ha.cameras.set('camera.tuer', JPEG);
  await ha.start();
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

  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
  // /s/* belongs to module games (share gateway), the guest link to module door.
  const on = await api('PUT', '/api/settings/modules', {
    homeassistant: true,
    door: true,
    games: true,
  });
  expect(on.status).toBe(200);
  expect((await api('PUT', '/api/ha/settings', { url: ha.url, token: FAKE_HA_TOKEN })).status).toBe(
    200,
  );
  const door = await api('PUT', '/api/door/settings', {
    ringEntity: null,
    openerEntity: 'lock.haustuer',
    cameraEntity: 'camera.tuer',
    announceEntity: null,
    arrivalEntity: null,
    retentionDays: 7,
    ringIgnoresQuietHours: true,
    discord: false,
    wallOpenDevices: [],
  });
  expect(door.status, JSON.stringify(door.data)).toBe(200);
});

test.afterAll(async () => {
  await guestCtx?.close();
  await context?.close();
  core?.kill('SIGTERM');
  await ha.stop();
});

test('a guest opens the door once with the link; after the window it is dead', async ({
  browser,
}) => {
  test.setTimeout(420_000);
  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
  const made = await api<{ urls: { tailnet: string } }>('POST', '/api/invites', {
    kind: 'door',
    label: 'Oma',
    hours: 1,
  });
  expect(made.status).toBe(201);
  const token = made.data.urls.tailnet.split('/s/d/')[1] ?? '';
  expect(token).toHaveLength(43);

  guestCtx = await browser.newContext({ colorScheme: 'dark', timezoneId: 'Europe/Vienna' });
  const guest = await guestCtx.newPage();
  await guest.goto(`${ORIGIN}/s/d/${token}`);
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Tür öffnen');
  await guest.getByRole('button', { name: 'Tür öffnen' }).click();
  await guest.getByRole('button', { name: 'Ja, jetzt öffnen' }).click();
  await expect(guest.locator('body')).toContainText('Die Tür ist offen.');
  await expect.poll(() => ha.callsFor('lock', 'open').length).toBe(1);
  // Nothing about the home on the guest page.
  await expect(guest.locator('img')).toHaveCount(0);
  await expect(guest.locator('body')).not.toContainText('Oma');

  // The 5 minute window (real time), then the link is dead for good.
  await guest.waitForTimeout(5 * 60_000 + 2_000);
  await guest.reload();
  await expect(guest.locator('body')).toContainText('Dieser Link gilt nicht mehr.');
  expect(ha.callsFor('lock', 'open')).toHaveLength(1);
});

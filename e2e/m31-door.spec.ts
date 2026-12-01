import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_LEGACY_UI_ENV, E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';
import { FAKE_HA_TOKEN, FakeHa } from './helpers/fake-ha.js';

/**
 * M31 Tür und Gegensprechanlage (docs/ROADMAP.md) smoke test against an own core and
 * the fake Home Assistant (e2e/helpers/fake-ha.ts):
 * - Module door on with step-up, HA connected, door entities set.
 * - A ring (BTicino Intercom event entity) shows the ring tile with the snapshot on
 *   "Tür" and the big tile on a wall device; that device has no permission, so it
 *   shows no "Öffnen" button and no image.
 * - A fresh session opens the door: confirm, then the step-up dialog; HA gets lock.open.
 */

const PORT = 8092;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m31';
const RING = 'event.klingel';
/** Smallest JPEG-looking body (the core checks the magic bytes). */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 7)]);

test.describe.configure({ mode: 'serial', timeout: 240_000 });

let core: ChildProcess | null = null;
let context: BrowserContext;
let wallContext: BrowserContext;
let page: Page;
let wall: Page;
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
  ha.put(RING, 'unknown', { friendly_name: 'Klingel', event_type: 'doorbell' });
  ha.put('camera.tuer', 'idle', { friendly_name: 'Kamera Tür' });
  ha.cameras.set('camera.tuer', JPEG);
  await ha.start();
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(DATA, { recursive: true });
  core = spawn('node', ['apps/core/dist/index.js'], {
    env: {
      ...process.env,
      HZ_SECRET_KEY: Buffer.alloc(32, 5).toString('base64'),
      HZ_PORT: String(PORT),
      HZ_DATA_DIR: DATA,
      HZ_SETUP_TOKEN: E2E_SETUP_TOKEN,
      ...E2E_LEGACY_UI_ENV,
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  await waitForHealth();

  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
  });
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
  await wallContext?.close();
  await context?.close();
  core?.kill('SIGTERM');
  await ha.stop();
});

test('module door is off, switching it on needs step-up', async ({ browser }) => {
  expect((await api('GET', '/api/door')).status).toBe(404);
  await page.goto('/door');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('ist ausgeschaltet');
  expect((await api('PUT', '/api/settings/modules', { door: true })).status).toBe(403);
  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
  const on = await api('PUT', '/api/settings/modules', { homeassistant: true, door: true });
  expect(on.status).toBe(200);
  const haSet = await api('PUT', '/api/ha/settings', { url: ha.url, token: FAKE_HA_TOKEN });
  expect(haSet.status).toBe(200);
  const door = await api('PUT', '/api/door/settings', {
    ringEntity: RING,
    openerEntity: 'lock.haustuer',
    cameraEntity: 'camera.tuer',
    announceEntity: null,
    arrivalEntity: null,
    retentionDays: 7,
    ringIgnoresQuietHours: true,
    discord: false,
    wallOpenDevices: [],
  });
  expect(door.status).toBe(200);
  // A wall device without door permission.
  const dev = await api<{ url: string }>('POST', '/api/settings/wall-devices', {
    name: 'Tablet Flur',
  });
  expect(dev.status).toBe(200);
  const link = new URL(dev.data.url);
  wallContext = await browser.newContext({ baseURL: ORIGIN, colorScheme: 'dark' });
  wall = await wallContext.newPage();
  await wall.goto(`/wall${link.search}`);
  await expect(wall.getByTestId('wall')).toBeVisible();
  await expect(wall).toHaveURL(`${ORIGIN}/wall`);
});

test('a ring shows the ring tile with image; the wall device has no open button', async () => {
  await page.goto('/door');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tür');
  ha.setState(RING, new Date().toISOString());
  const ringTile = page.getByTestId('door-ring');
  await expect(ringTile).toBeVisible({ timeout: 10_000 });
  await expect(ringTile.getByRole('img', { name: 'Bild beim Klingeln' })).toBeVisible();
  await expect(wall.getByTestId('wall-door')).toBeVisible({ timeout: 10_000 });
  await expect(wall.locator('.app-wall-door')).toContainText('Es klingelt an der Haustür');
  await expect(wall.getByTestId('wall-door-open')).toHaveCount(0);
  await expect(wall.getByTestId('wall-door').getByRole('img')).toHaveCount(0);
});

test('a fresh session opens the door only with confirm and step-up', async () => {
  expect((await api('POST', '/api/auth/logout', {})).status).toBe(200);
  await page.goto('/login');
  await page.getByLabel('Benutzername').fill(USER);
  await page.getByLabel('Passwort').fill(PASSWORD);
  await page.getByLabel('Code').fill(await freshCode());
  await page.getByRole('button', { name: 'Anmelden' }).click();
  await expect(page).not.toHaveURL(/\/login$/);
  // Without step-up the core refuses.
  expect((await api('POST', '/api/door/open', { confirm: true })).status).toBe(403);
  expect(ha.callsFor('lock', 'open')).toHaveLength(0);

  await page.goto('/door');
  // The ring tile or the door tile (after the 60 s window) has the button.
  await page.getByRole('button', { name: 'Tür öffnen' }).first().click();
  const confirm = page.getByRole('dialog', { name: /Tür öffnen\?/ });
  await confirm.getByRole('button', { name: 'Tür öffnen' }).click();
  const stepUp = page.getByRole('dialog', { name: 'Mit Code bestätigen' });
  await stepUp.getByLabel('Code').fill(await freshCode());
  await stepUp.getByRole('button', { name: 'Bestätigen' }).click();
  await expect(confirm).toHaveCount(0);
  await expect.poll(() => ha.callsFor('lock', 'open').length).toBe(1);
  const events = await api<{ events: { kind: string; source: string | null }[] }>(
    'GET',
    '/api/door/events',
  );
  expect(events.data.events[0]).toMatchObject({ kind: 'open', source: 'phone' });
});

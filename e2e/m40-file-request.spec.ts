import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { answerStepUpIfAsked, ORIGIN, signIn, stepUpCall, type Totp } from './helpers/auth.js';

/**
 * M40 smoke (docs/ROADMAP.md): the admin creates a Datei-Sammel-Link on /files (step-up,
 * link shown once), a guest opens /s/u/<token>, sees only the upload form, a wrong type
 * is refused, an STL arrives; without a scanner it waits in quarantine until the admin
 * releases it (step-up); a revoke ends the link at once.
 */

const RUN = Date.now().toString(36);
const LABEL = `Druck ${RUN}`;
const STL = Buffer.from('solid teil\nfacet normal 0 0 1\nendfacet\nendsolid teil\n');

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let admin: BrowserContext;
let page: Page;
let guestCtx: BrowserContext;
let guest: Page;
let totp: Totp;
let token = '';

test.beforeAll(async ({ browser }) => {
  // signIn and step-up may wait for a fresh TOTP window.
  test.setTimeout(120_000);
  admin = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await admin.newPage();
  totp = await signIn(page);
  const res = await stepUpCall(page, totp, 'PUT', '/api/settings/modules', {
    games: true,
    filerequest: true,
  });
  expect(res.status).toBe(200);
});

test.afterAll(async () => {
  await guestCtx?.close();
  // Later specs share this core: back to the default (module off).
  if (page) await stepUpCall(page, totp, 'PUT', '/api/settings/modules', { filerequest: false });
  await admin?.close();
});

test('the admin creates a link; it is shown once', async () => {
  await page.goto('/files');
  await expect(page.getByTestId('file-requests')).toBeVisible();
  await page.getByRole('button', { name: 'Link erstellen' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sammel-Link erstellen' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Titel').fill(LABEL);
  await expect(dialog.getByLabel('Ordner')).toHaveValue(LABEL);
  await dialog.getByLabel('Höchstens Dateien').fill('3');
  await dialog.getByRole('button', { name: 'Link erstellen' }).click();
  await answerStepUpIfAsked(page, totp);

  const done = page.getByRole('dialog', { name: `Link für „${LABEL}“` });
  await expect(done.getByText('Der Link wird nur jetzt angezeigt.')).toBeVisible();
  const link = ((await done.locator('.app-copy-inline').last().textContent()) ?? '').trim();
  const m = /\/s\/u\/([A-Za-z0-9_-]{43})$/.exec(link);
  expect(m, `link: ${link}`).not.toBeNull();
  token = m?.[1] ?? '';
  await done.getByRole('button', { name: 'Fertig' }).click();
  const row = page.getByTestId('file-request').filter({ hasText: LABEL });
  await expect(row).toContainText('AKTIV');
  await expect(row).toContainText('0 von 3 Dateien');
});

test('the guest sees only the upload form; a wrong type is refused, an STL arrives', async ({
  browser,
}) => {
  guestCtx = await browser.newContext({
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 390, height: 800 },
  });
  guest = await guestCtx.newPage();
  // The token never leaves the origin and is never in a request URL other than the page.
  const leaks: string[] = [];
  guest.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin !== ORIGIN || (u.pathname.includes(token) && r.resourceType() !== 'document')) {
      leaks.push(r.url());
    }
  });
  await guest.goto(`${ORIGIN}/s/u/${token}`);
  await expect(guest.getByRole('heading', { name: LABEL })).toBeVisible();
  await expect(guest.getByText('noch 3 Dateien')).toBeVisible();
  await expect(guest.getByText('Erlaubt: .3mf, .stl')).toBeVisible();
  // Nothing else: no links, no list.
  await expect(guest.locator('a')).toHaveCount(0);

  const file = guest.getByLabel('Datei', { exact: true });
  await file.setInputFiles({
    name: 'tool.exe',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('MZ'),
  });
  await guest.getByRole('button', { name: 'Hochladen' }).click();
  await expect(guest.getByText('Erlaubt sind nur .3mf, .stl.')).toBeVisible();

  // The server refuses it too, without the page's own check.
  const exeStatus = await guest.evaluate(async (t) => {
    const r = await fetch('/s/api/file-request/upload', {
      method: 'POST',
      headers: {
        authorization: `Upload ${t}`,
        'content-type': 'application/octet-stream',
        'x-upload-name': 'tool.exe',
        'x-upload-size': '2',
      },
      body: 'MZ',
    });
    return r.status;
  }, token);
  expect(exeStatus).toBe(415);

  // Right extension, wrong content: refused by the magic-byte check on the server.
  await file.setInputFiles({
    name: 'getarnt.stl',
    mimeType: 'model/stl',
    buffer: Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]),
  });
  await guest.getByRole('button', { name: 'Hochladen' }).click();
  await expect(
    guest.getByText('Dieser Dateityp ist nicht erlaubt, oder der Inhalt passt nicht zur Endung.'),
  ).toBeVisible();
  await expect(guest.getByText('noch 3 Dateien')).toBeVisible();

  await file.setInputFiles({ name: 'teil.stl', mimeType: 'model/stl', buffer: STL });
  await guest.getByRole('button', { name: 'Hochladen' }).click();
  await expect(guest.getByText('Danke, die Datei ist angekommen.')).toBeVisible();
  await expect(guest.getByText('noch 2 Dateien')).toBeVisible();
  expect(leaks).toEqual([]);
});

test('the file waits in quarantine; the admin releases it with step-up', async () => {
  await page.reload();
  const row = page.getByTestId('file-upload').filter({ hasText: LABEL });
  await expect(row).toContainText('teil.stl');
  await expect(row).toContainText('QUARANTÄNE');
  await row.getByRole('button', { name: 'teil.stl freigeben' }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(row).toContainText('FREI');
  await expect(row).toContainText(`abgelegt in ${LABEL}/teil.stl`);
});

test('a revoke ends the link at once', async () => {
  const row = page.getByTestId('file-request').filter({ hasText: LABEL });
  await row.getByRole('button', { name: 'Widerrufen' }).click();
  const dialog = page.getByRole('dialog', { name: `„${LABEL}“ widerrufen` });
  await dialog.getByRole('button', { name: 'Widerrufen' }).click();
  await expect(row).toContainText('WIDERRUFEN');
  await guest.reload();
  await expect(guest.getByText('Dieser Link wurde widerrufen.')).toBeVisible();
});

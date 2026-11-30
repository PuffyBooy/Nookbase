import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUpIfAsked,
  enrollServer,
  ORIGIN,
  pageFetch,
  signIn,
  stepUpCall,
  withStepUpSession,
  type Totp,
} from './helpers/auth.js';
import { FAKE_FP, FakePrinter } from './helpers/fake-printer.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M30 3D-Drucker (docs/ROADMAP.md, docs/M30-BAMBU-PLAN.md) against the real core and a
 * simulated agent that answers printer.* like a P2S in LAN mode (helpers/fake-printer.ts):
 * set up the printer and confirm its certificate, status and progress appear, pause and
 * resume work, cancel needs the name and the code, a .3mf is uploaded and started (code),
 * a finished print raises an alert, the wall shows remaining time and the camera image.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const NAME = `srv-m30-${Date.now().toString(36)}`;
/** Fake LAN access code (not a secret). */
const CODE = ['1234', '5678'].join('');
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(4096, 1)]);

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent;
const fake = new FakePrinter();

/** The printer tile including its header (status shape and text). */
const tile = () => page.locator('section.hz-tile', { has: page.getByTestId('printer-tile') });

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  // Enroll and switch the module on in a second session, so this page still asks for the code.
  const token = await withStepUpSession(browser, async (p, t) => {
    const res = await enrollServer(p, t, NAME, 'Zuhause');
    expect(res.status).toBe(200);
    const mod = await stepUpCall(p, t, 'PUT', '/api/settings/modules', { printer: true });
    expect(mod.status).toBe(200);
    return res.data.token;
  });
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  agent = new SimAgent({ url: AGENT_URL, name: NAME, token, containers: [], rpc: fake.answer });
  await agent.connect();
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
});

test('set up the printer and confirm its certificate', async () => {
  await page.goto('/printer');
  const form = page.getByTestId('printer-form');
  await expect(form).toBeVisible({ timeout: 15_000 });
  await form.getByLabel('Name', { exact: true }).fill('Werkstatt P2S');
  await form.getByLabel('Server im selben Netz').selectOption({ label: NAME });
  await form.getByLabel('IP-Adresse').fill('192.168.1.50');
  await form.getByLabel('Seriennummer').fill('22E8BJ000000001');
  await form.getByLabel('Zugangscode (LAN)').fill(CODE);
  // LAN mode plus developer mode are on at the printer: control allowed.
  await form.getByLabel(/Steuern erlauben/).check();
  await form.getByRole('button', { name: 'Speichern' }).click();
  // Adding a printer (it gets an access code) needs step-up.
  await answerStepUpIfAsked(page, totp);

  await page.getByRole('button', { name: 'Zertifikat abrufen' }).click();
  const probe = page.getByTestId('printer-probe');
  await expect(probe).toContainText(FAKE_FP.slice(0, 11));
  await probe.getByRole('button', { name: 'Fingerabdruck stimmt, vertrauen' }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(tile()).toContainText('Bereit', { timeout: 15_000 });
  // The access code is never shown again.
  expect(await page.content()).not.toContain(CODE);
  const connect = agent.rpcs.find((r) => r.action === 'printer.connect');
  expect(connect?.params).toMatchObject({ host: '192.168.1.50', model: 'p2s', camera: 'rtsps' });
});

test('status, progress, remaining time and temperatures appear', async () => {
  fake.printing('Benchy', 42, 83);
  await expect(tile()).toContainText('Druckt', { timeout: 15_000 });
  await expect(tile()).toContainText('42 %');
  await expect(tile()).toContainText('1 h 23 min');
  await expect(tile()).toContainText('219,5 / 220 °C');
  await expect(tile()).toContainText('A1-1 PLA · 80 % · aktiv');
});

test('pause and resume', async () => {
  await tile().getByRole('button', { name: 'Pause' }).click();
  await expect(tile()).toContainText('Pausiert', { timeout: 15_000 });
  await tile().getByRole('button', { name: 'Fortsetzen' }).click();
  await expect(tile()).toContainText('Druckt', { timeout: 15_000 });
  expect(fake.commands.map((c) => c.kind)).toEqual(['pause', 'resume']);
});

test('cancel needs the printer name and the code', async () => {
  await tile().getByRole('button', { name: 'Abbrechen' }).click();
  const dialog = page.getByRole('dialog', { name: 'Druck auf Werkstatt P2S abbrechen' });
  const confirm = dialog.getByRole('button', { name: 'Druck abbrechen' });
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel('Druckername').fill('Werkstatt P2S');
  await confirm.click();
  // Step-up from adding the printer may still be valid.
  await answerStepUpIfAsked(page, totp);
  await expect(dialog).toContainText('Druck abgebrochen.', { timeout: 15_000 });
  expect(fake.commands.at(-1)).toEqual({ kind: 'stop' });
  await page.keyboard.press('Escape');
});

test('upload a .3mf and start it (code)', async () => {
  fake.state = 'idle';
  fake.errorCode = 0;
  await page.goto('/printer');
  await expect(tile()).toContainText('Bereit', { timeout: 15_000 });
  await page.getByTestId('printer-upload').setInputFiles({
    name: 'Drache.3mf',
    mimeType: 'application/octet-stream',
    buffer: ZIP,
  });
  const row = page.locator('.hz-row').filter({ hasText: 'Drache.3mf' });
  await expect(row).toBeVisible({ timeout: 15_000 });
  expect(fake.files.get('Drache.3mf')).toBe(ZIP.length);
  await row.getByRole('button', { name: 'Drucken' }).click();
  const dialog = page.getByRole('dialog', { name: 'Drache.3mf drucken' });
  await dialog.getByRole('button', { name: 'Druck starten' }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(dialog).toContainText('Druck gestartet.', { timeout: 15_000 });
  expect(fake.commands.at(-1)).toMatchObject({ kind: 'print', job: { file: 'Drache.3mf' } });
  await dialog.getByRole('button', { name: 'Schließen' }).click();
  await expect(tile()).toContainText('Druckt', { timeout: 15_000 });
});

test('a finished print raises an alert (push)', async () => {
  fake.finish();
  await expect(tile()).toContainText('Fertig', { timeout: 15_000 });
  await expect
    .poll(
      async () => {
        const r = await pageFetch<{ alerts: { title: string }[] }>(
          page,
          'GET',
          '/api/alerts?state=all&limit=50',
        );
        return (r.data?.alerts ?? []).map((a) => a.title);
      },
      { timeout: 15_000 },
    )
    .toContain('Werkstatt P2S: Druck fertig');
});

test('the wall shows remaining time and the camera image', async () => {
  fake.printing('Drache', 10, 125);
  await page.goto('/wall');
  const wall = page.getByTestId('wall-printers');
  await expect(wall).toContainText('Werkstatt P2S', { timeout: 20_000 });
  await expect(wall).toContainText('2 h 05 min', { timeout: 20_000 });
  await expect(wall.locator('img[src^="/api/printer/wall/camera?i=0"]')).toBeVisible();
  const img = await page.request.get('/api/printer/wall/camera?i=0');
  // Playwright's request context has no Secure cookie over http: the route still needs a session.
  expect(img.status()).toBe(401);
});

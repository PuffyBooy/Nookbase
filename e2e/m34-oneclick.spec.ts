import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import { E2E_LEGACY_UI_ENV, E2E_SETUP_TOKEN } from '../playwright.config.js';
import { PASSWORD, USER, loopbackOrigin } from './helpers/auth.js';
import { FakeHaOnboarding, FakePiholeV6 } from './helpers/fake-oneclick.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M34 "Alles per Klick installieren" against an own core with HZ_DEMO=1 (only then
 * is 127.0.0.1 a connect target; otherwise only a Tailscale IP), a simulated agent
 * (Tailscale IP 127.0.0.1) and fake apps on 127.0.0.1:
 * - Home Assistant mit einem Klick: wizard (server, port, account), step-up,
 *   compose.write + compose.up on the agent, the core creates the HA owner, gets a
 *   long-lived token and connects the module; HACS/BTicino only as guides.
 * - Pi-hole mit einem Klick (Heimnetz, own password, port 53 exception): connected
 *   as DNS filter, the FRITZ!Box hint names the menu path.
 * Screenshots in test-results/screenshots/m34/ (dark, light, wall), each checked with axe.
 */

const PORT = 8134;
const ORIGIN = loopbackOrigin(PORT);
const DATA = 'test-results/data-m34';
const SHOTS = 'test-results/screenshots/m34';
const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const SERVER = `heim-m34-${SUFFIX}`;
const PI_PASSWORD = `pihole-${SUFFIX}-passwort`;
const THEMES = ['dark', 'light', 'wall'] as const;
type Theme = (typeof THEMES)[number];

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let core: ChildProcess | null = null;
let context: BrowserContext;
let page: Page;
let totp: TOTP;
let lastStep = -1;
let agent: SimAgent;
let ha: FakeHaOnboarding;
let pi: FakePiholeV6;
const findings: string[] = [];

/** A TOTP code of a step not used yet (the core refuses a code twice). */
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
  throw new Error('m34 core did not start');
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

async function stepUp(): Promise<void> {
  expect((await api('POST', '/api/auth/step-up', { code: await freshCode() })).status).toBe(200);
}

/** Answers the step-up dialog if it shows up (step-up may still be active). */
async function answerStepUpIfAsked(timeout: number): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'Mit Code bestätigen' });
  const shown = await dialog
    .waitFor({ state: 'visible', timeout })
    .then(() => true)
    .catch(() => false);
  if (!shown) return;
  await dialog.getByLabel('Code').fill(await freshCode());
  await dialog.getByRole('button', { name: 'Bestätigen' }).click();
}

function tileByTitle(p: Page, title: string): Locator {
  return p.locator(`section.hz-tile:has(.hz-tile-title > span:text-is("${title}"))`);
}

async function setTheme(p: Page, theme: Theme): Promise<void> {
  await p.emulateMedia({ colorScheme: theme === 'wall' ? 'dark' : theme });
  await p.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  await p.evaluate(`document.documentElement.dataset.theme = '${theme}'`);
  await p.waitForTimeout(100);
  await expect(p.locator('html')).toHaveAttribute('data-theme', theme);
}

async function shots(p: Page, name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of THEMES) {
    await setTheme(p, theme);
    await p.evaluate('document.fonts.ready');
    await p.waitForTimeout(250);
    await p.screenshot({ path: `${SHOTS}/${name}-${theme}.png` });
    const res = await new AxeBuilder({ page: p })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    for (const v of res.violations) {
      if (v.impact === 'serious' || v.impact === 'critical') {
        findings.push(`${name}/${theme}: ${v.id} (${v.nodes.length})`);
      }
    }
  }
  await setTheme(p, 'dark');
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  ha = await new FakeHaOnboarding().start();
  pi = await new FakePiholeV6(PI_PASSWORD).start();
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
      HZ_DEMO: '1',
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  await waitForHealth();
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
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
  await stepUp();
  expect((await api('PUT', '/api/settings/modules', { apps: true })).status).toBe(200);
  const enroll = await api<{ token: string }>('POST', '/api/servers/enroll', {
    name: SERVER,
    location: 'Keller',
  });
  expect(enroll.status).toBe(200);
  agent = new SimAgent({
    url: AGENT_URL,
    name: SERVER,
    token: enroll.data.token,
    containers: [],
    apps: true,
    tailscaleIp: '127.0.0.1',
  });
  await agent.connect();
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
  core?.kill('SIGTERM');
  await ha?.stop();
  await pi?.stop();
});

test('Home Assistant mit einem Klick: install, owner account, token, module connected', async () => {
  await page.goto('/apps');
  const tile = tileByTitle(page, 'Mit einem Klick');
  await expect(tile).toBeVisible();
  await shots(page, 'oneclick-kachel');
  await tile.getByRole('button', { name: /^Home Assistant Konto anlegen/ }).click();

  const dialog = page.getByRole('dialog', { name: 'Home Assistant mit einem Klick' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Server').selectOption(agent.serverId ?? '');
  await dialog.getByLabel('Web-Port').fill(String(ha.port));
  await dialog.getByRole('button', { name: 'Weiter' }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Anna Muster');
  await dialog.getByLabel('Benutzername').fill('anna');
  await shots(page, 'oneclick-konto');
  await dialog.getByRole('button', { name: 'Weiter' }).click();
  await dialog.getByRole('button', { name: 'Installieren (mit Code)' }).click();
  await answerStepUpIfAsked(5_000);
  await expect(dialog).toBeHidden();

  const dir = '/opt/homelab/apps/home-assistant';
  await expect.poll(() => agent.rpcs.map((r) => r.action).join(',')).toContain('compose.up');
  expect(agent.rpcs.find((r) => r.action === 'compose.write')?.params.dir).toBe(dir);
  expect(String(agent.writtenFiles.get(dir)?.['compose.yml'])).not.toContain('network_mode');

  const row = tile.getByRole('region', { name: `Home Assistant auf ${SERVER}` });
  await expect(row).toContainText('Verbunden', { timeout: 90_000 });
  expect(ha.users).toEqual([{ name: 'Anna Muster', username: 'anna' }]);
  await expect(row).toContainText('Optional: HACS');
  await expect(row).toContainText('Backup täglich 03:00');
  const settings = await api<{ url: string; tokenSet: boolean; status: string }>(
    'GET',
    '/api/ha/settings',
  );
  expect(settings.data.url).toBe(`http://127.0.0.1:${ha.port}`);
  expect(settings.data.tokenSet).toBe(true);
  expect(settings.data.status).toBe('connected');
  await shots(page, 'oneclick-ha-verbunden');
});

test('Pi-hole mit einem Klick: DNS filter connected, FRITZ!Box hint with the menu path', async () => {
  const tile = tileByTitle(page, 'Mit einem Klick');
  await tile.getByRole('button', { name: /^Pi-hole Admin-Passwort/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Pi-hole mit einem Klick' });
  await dialog.getByLabel('Server').selectOption(agent.serverId ?? '');
  await expect(dialog.getByLabel('Erreichbar')).toHaveValue('all');
  await dialog.getByLabel('Web-Port').fill(String(pi.port));
  await dialog.getByRole('button', { name: 'Weiter' }).click();
  await dialog.getByRole('switch', { name: /Passwort selbst wählen/ }).click();
  await dialog.getByLabel('Passwort', { exact: true }).fill(PI_PASSWORD);
  await dialog.getByRole('button', { name: 'Weiter' }).click();
  await dialog.getByRole('switch', { name: 'Ausnahme erlauben' }).click();
  await dialog.getByRole('button', { name: 'Installieren (mit Code)' }).click();
  await answerStepUpIfAsked(5_000);
  await expect(dialog).toBeHidden();

  const row = tile.getByRole('region', { name: `Pi-hole auf ${SERVER}` });
  await expect(row).toContainText('Verbunden', { timeout: 90_000 });
  await expect(row).toContainText('Lokaler DNS-Server');
  await expect(row).toContainText('Heimnetz → Netzwerk');
  const dns = await api<{ url: string; variant: string; status: string }>(
    'GET',
    '/api/dnsfilter/settings',
  );
  expect(dns.data).toMatchObject({ url: `http://127.0.0.1:${pi.port}`, variant: 'pihole' });
  // The password never comes back in the list.
  const list = await api<unknown>('GET', '/api/apps/oneclick');
  expect(JSON.stringify(list.data)).not.toContain(PI_PASSWORD);
  await shots(page, 'oneclick-pihole-verbunden');
});

test('no serious axe findings', () => {
  expect(findings).toEqual([]);
});

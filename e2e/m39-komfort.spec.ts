import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUpIfAsked,
  enrollServer,
  ORIGIN,
  pageFetch,
  signIn,
  withStepUpSession,
  type Totp,
} from './helpers/auth.js';
import { FAKE_FRITZ_PASSWORD, FAKE_FRITZ_USER, FakeFritz } from './helpers/fake-integrations.js';
import { hexId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M39 Komfort part 1 (docs/M39-KOMFORT-PLAN.md) against the real core and a simulated agent:
 * - The overview button opens "Was ist kaputt?": the unhealthy container is listed with
 *   explanation, next step and a link to its logs.
 * - Aufräumen shows the stopped container, nothing is preselected; removing it asks
 *   once more (what happens) and for the step-up, then only container.remove is sent.
 * - A server whose agent went away is listed before the unhealthy container (fixed order).
 * - A new FRITZ!Box device shows on the overview; "Ignorieren" hides it for good.
 * - The update assistant shows "Was passiert" for the current step.
 * - axe without serious findings on the three pages.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `heim-m39-${SUFFIX}`;
const TAG = SUFFIX.slice(-4);
const SICK = `m39-sick-${TAG}`;
const OLD = `m39-old-${TAG}`;
const GONE = `weg-m39-${SUFFIX}`;
const DEVICE = `m39-tv-${TAG}`;

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent;
let serverId = '';
let gone: SimAgent | undefined;
const fritz = new FakeFritz();
const findings: string[] = [];

function ctr(name: string, over: Partial<SimContainer> = {}): SimContainer {
  return {
    dockerId: hexId(),
    name,
    image: `${name}:latest`,
    state: 'running',
    health: 'none',
    statusText: 'Up 2 hours',
    ports: [],
    ...over,
  };
}

async function axe(p: Page, name: string): Promise<void> {
  const res = await new AxeBuilder({ page: p })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  for (const v of res.violations) {
    if (v.impact === 'serious' || v.impact === 'critical') {
      findings.push(`${name}: ${v.id} (${v.nodes.length})`);
    }
  }
}

test.beforeAll(async ({ browser }) => {
  // signIn and the step-up session may each wait for a fresh TOTP window.
  test.setTimeout(180_000);
  // Enroll in a second session, so this page has no step-up yet (removing must ask).
  await fritz.start();
  const [token, goneToken] = await withStepUpSession(browser, async (p, t) => {
    const res = await enrollServer(p, t, NAME, 'Zuhause');
    expect(res.status).toBe(200);
    const res2 = await enrollServer(p, t, GONE, 'Keller');
    expect(res2.status).toBe(200);
    // FRITZ!Box on the fake box; the first read of the devices takes the baseline.
    const mods = await pageFetch(p, 'PUT', '/api/settings/modules', { fritzbox: true });
    expect(mods.status).toBe(200);
    const put = await pageFetch<{ status: string }>(p, 'PUT', '/api/fritzbox/settings', {
      url: fritz.url,
      username: FAKE_FRITZ_USER,
      secret: FAKE_FRITZ_PASSWORD,
    });
    expect(put.status).toBe(200);
    expect((await pageFetch(p, 'GET', '/api/devices/new')).status).toBe(200);
    return [res.data.token, res2.data.token] as const;
  });
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  agent = new SimAgent({
    url: AGENT_URL,
    name: NAME,
    token,
    metricsEveryMs: 2000,
    containers: [
      ctr(SICK, { health: 'unhealthy', statusText: 'Up 5 minutes (unhealthy)' }),
      ctr(OLD, { state: 'exited', exitCode: 0, statusText: 'Exited (0) 3 days ago' }),
    ],
  });
  await agent.connect();
  serverId = agent.serverId ?? '';
  expect(serverId).not.toBe('');
  // A second server that reports once and goes away (offline after the 30 s grace).
  gone = new SimAgent({ url: AGENT_URL, name: GONE, token: goneToken, containers: [] });
  await gone.connect();
  gone.disconnect();
});

test.afterAll(async () => {
  agent?.disconnect();
  gone?.disconnect();
  await fritz.stop();
  await context?.close();
});

test('"Was ist kaputt?" lists the unhealthy container with explanation and next step', async () => {
  await page.goto(`/servers/${serverId}`);
  await page.getByRole('link', { name: 'Was ist kaputt?' }).click();
  await expect(page).toHaveURL(new RegExp(`/problems\\?server=${serverId}$`));
  const row = page.getByTestId('problem').filter({ hasText: SICK });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row).toContainText('Healthcheck');
  await expect(row).toContainText('Nächster Schritt:');
  await expect(row).toContainText('DOWN');
  await expect(row.getByRole('link', { name: 'Logs ansehen' })).toHaveAttribute(
    'href',
    /\/containers\/.+\/logs$/,
  );
  await page.screenshot({ path: 'test-results/m39/problems.png' });
  await axe(page, 'problems');

  await page.goto('/');
  await expect(page.getByTestId('problems-button')).toBeVisible({ timeout: 15_000 });
});

test('the offline server comes first, before the unhealthy container', async () => {
  test.setTimeout(120_000);
  await expect
    .poll(
      async () => {
        await page.goto('/problems');
        const rows = page.getByTestId('problem');
        await expect(rows.first()).toBeVisible({ timeout: 15_000 });
        const titles = await rows.locator('.hz-row-name').allTextContents();
        const off = titles.indexOf(`${GONE} offline`);
        const sick = titles.indexOf(`${SICK} ungesund`);
        return off >= 0 && sick >= 0 && off < sick;
      },
      { timeout: 90_000, intervals: [5_000] },
    )
    .toBe(true);
  const row = page.getByTestId('problem').filter({ hasText: `${GONE} offline` });
  await expect(row).toContainText('Tailscale');
  await expect(row.getByRole('link', { name: 'Server ansehen' })).toBeVisible();
});

test('a new device on the FRITZ!Box shows up; "Ignorieren" hides it for good', async () => {
  fritz.extraHosts.push({
    ip: '192.168.178.77',
    mac: `AA:BB:CC:39:${hexId().slice(0, 2)}:${hexId().slice(0, 2)}`.toUpperCase(),
    name: DEVICE,
  });
  expect((await pageFetch(page, 'POST', '/api/fritzbox/test', {})).status).toBe(200);
  await page.goto('/');
  const row = page.getByTestId('new-device').filter({ hasText: DEVICE });
  await expect(row).toBeVisible({ timeout: 15_000 });
  await expect(row.getByRole('button', { name: `${DEVICE} anbinden` })).toBeVisible();
  await row.getByRole('button', { name: `${DEVICE} ignorieren` }).click();
  await expect(row).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId('problems-button')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('new-device').filter({ hasText: DEVICE })).toHaveCount(0);
  const api = await pageFetch<{ devices: { name: string }[] }>(page, 'GET', '/api/devices/new');
  expect(api.data.devices.map((d) => d.name)).not.toContain(DEVICE);
});

test('Aufräumen removes only the selection after the confirmation and step-up', async () => {
  await page.goto(`/cleanup?server=${serverId}`);
  const preview = page.getByTestId('tidy-preview');
  await expect(preview).toContainText(`Container ${OLD}`, { timeout: 15_000 });
  const remove = page.getByRole('button', { name: /entfernen/ });
  await expect(remove).toBeDisabled();
  await axe(page, 'cleanup');
  await preview.getByRole('switch', { name: new RegExp(`Container ${OLD}`) }).click();
  await expect(remove).toBeEnabled();
  await remove.click();
  const dialog = page.getByTestId('tidy-confirm');
  await expect(dialog).toContainText('Was passiert:');
  await expect(page.getByTestId('tidy-confirm-list')).toHaveText(`Container ${OLD}`);
  const before = agent.rpcs.length;
  await dialog.getByRole('button', { name: 'Entfernen' }).click();
  await answerStepUpIfAsked(page, totp, 10_000);
  await expect(page.getByText(/1 entfernt/)).toBeVisible({ timeout: 15_000 });
  const sent = agent.rpcs
    .slice(before)
    .filter((r) =>
      ['container.remove', 'image.remove', 'volume.remove', 'system.cleanup'].includes(r.action),
    );
  expect(sent).toEqual([
    { action: 'container.remove', params: { id: expect.any(String), removeVolumes: false } },
  ]);
});

test('Update-Assistent says what happens before each step', async () => {
  await page.goto(`/update-assistant?server=${serverId}`);
  await page.getByLabel('Was aktualisieren?').selectOption('system');
  await expect(page.getByTestId('wizard-what')).toContainText('Was passiert: Nur Auswahl.');
  await page.getByRole('button', { name: 'Weiter' }).click();
  await expect(page.getByTestId('wizard-what')).toContainText('Es ändert sich nichts.');
  await expect(page.getByRole('button', { name: 'Jetzt prüfen' })).toBeVisible();
  await axe(page, 'update-assistant');
  expect(findings).toEqual([]);
});

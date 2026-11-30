import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUpIfAsked,
  enrollServer,
  ORIGIN,
  signIn,
  withStepUpSession,
  type Totp,
} from './helpers/auth.js';
import { hexId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M39 Komfort part 1 (docs/M39-KOMFORT-PLAN.md) against the real core and a simulated agent:
 * - The overview button opens "Was ist kaputt?": the unhealthy container is listed with
 *   explanation, next step and a link to its logs.
 * - Aufräumen shows the stopped container, nothing is preselected; removing it asks
 *   once more (what happens) and for the step-up, then only container.remove is sent.
 * - The update assistant shows "Was passiert" for the current step.
 * - axe without serious findings on the three pages.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const NAME = `heim-m39-${SUFFIX}`;
const TAG = SUFFIX.slice(-4);
const SICK = `m39-sick-${TAG}`;
const OLD = `m39-old-${TAG}`;

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent;
let serverId = '';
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
  const token = await withStepUpSession(browser, async (p, t) => {
    const res = await enrollServer(p, t, NAME, 'Zuhause');
    expect(res.status).toBe(200);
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
});

test.afterAll(async () => {
  agent?.disconnect();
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

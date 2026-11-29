import { createHmac } from 'node:crypto';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { answerStepUpIfAsked, ORIGIN, setModules, signIn, type Totp } from './helpers/auth.js';

/**
 * M25 smoke (GitHub-Ausbau) against the real core without GitHub access: the new
 * areas (Pull Requests, Actions, Releases, Automatik) are reachable from the GitHub
 * navigation and show their empty states; "Push aus dem CI" is switched on with
 * step-up, the secret is shown once, and /api/github/notify answers 401 without and
 * 202 with a valid HMAC signature. Everything that talks to GitHub runs against the
 * fake GitHub in the core tests (apps/core/test/github-m25*.test.ts).
 */

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;

test.beforeAll(async ({ browser }) => {
  // signIn may wait for a fresh TOTP window (hooks have their own 30-s default).
  test.setTimeout(120_000);
  context = await browser.newContext({ baseURL: ORIGIN, colorScheme: 'dark' });
  page = await context.newPage();
  totp = await signIn(page);
  await setModules(page, totp, { github: true });
});

test.afterAll(async () => {
  await context.close();
});

test('GitHub areas are reachable and show their empty states', async () => {
  await page.goto('/github/pulls');
  const nav = page.getByRole('navigation', { name: 'Bereiche von GitHub' });
  await expect(nav.getByRole('link', { name: 'Pull Requests' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(page.getByText('Keine offenen Pull Requests.')).toBeVisible();
  await nav.getByRole('link', { name: 'Automatik' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/github/automation`);
  await expect(page.getByText('Keine Previews.', { exact: false })).toBeVisible();
  await expect(page.getByText('Push aus dem CI').first()).toBeVisible();
});

test('Push aus dem CI: step-up, secret once, notify only with a valid signature', async ({
  request,
}) => {
  await page.goto('/github/automation');
  const sw = page.getByRole('switch', { name: 'Push aus dem CI' });
  await expect(sw).toBeVisible();
  if ((await sw.getAttribute('aria-checked')) !== 'true') {
    await sw.click();
    await answerStepUpIfAsked(page, totp);
  }
  await expect(sw).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: /Secret erzeugen/ }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(
    page.getByText('Das Secret wird nur jetzt angezeigt.', { exact: false }),
  ).toBeVisible();
  const secret = ((await page.locator('code.app-copy-inline').textContent()) ?? '').trim();
  expect(secret).toMatch(/^[0-9a-f]{64}$/);

  const repo = 'admin/blog';
  const unsigned = await request.post('/api/github/notify', { data: { repo } });
  expect(unsigned.status()).toBe(401);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac('sha256', secret).update(`${ts}.${repo}`).digest('hex')}`;
  const ok = await request.post('/api/github/notify', {
    data: { repo },
    headers: { 'x-hz-timestamp': ts, 'x-hz-signature': sig },
  });
  expect(ok.status()).toBe(202);
  // Replay of the same message.
  const again = await request.post('/api/github/notify', {
    data: { repo },
    headers: { 'x-hz-timestamp': ts, 'x-hz-signature': sig },
  });
  expect(again.status()).toBe(401);

  // After a reload the secret is gone from the page.
  await page.reload();
  await expect(page.getByText('Secret ist gesetzt')).toBeVisible();
  await expect(page.getByText(secret)).toHaveCount(0);

  // Off again (step-up still active): notify answers 404.
  await page.getByRole('switch', { name: 'Push aus dem CI' }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(page.getByRole('switch', { name: 'Push aus dem CI' })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  const off = await request.post('/api/github/notify', { data: { repo } });
  expect(off.status()).toBe(404);
});

import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUpIfAsked,
  enrollServer,
  ORIGIN,
  pageFetch,
  setModules,
  signIn,
  stepUpCall,
  type Totp,
} from './helpers/auth.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M38 smoke (docs/ROADMAP.md): a friend opens their personal link and gets the portal
 * (game with rights and status, start right from the tile). Shared core with a
 * simulated agent, like M26.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const RUN = Date.now().toString(36);
const AGENT_NAME = `pi-m38-${RUN}`;
const GAME = `portal-${RUN}`;
const FRIEND = 'Mia';

let guestSeq = 0;
/**
 * Each friend browser comes from its own address (the e2e core trusts X-Forwarded-For
 * from loopback): the share API allows 10 calls per IP and minute, and every spec runs
 * from 127.0.0.1, so friends of earlier tests would use up the budget of later ones.
 */
function guestOptions(): { extraHTTPHeaders: Record<string, string> } {
  guestSeq += 1;
  return { extraHTTPHeaders: { 'x-forwarded-for': `198.51.100.${String(10 + guestSeq)}` } };
}

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let admin: BrowserContext;
let page: Page;
let friendCtx: BrowserContext;
let agent: SimAgent;
let totp: Totp;
let gameId = '';

async function gameStatus(id: string): Promise<string> {
  const res = await pageFetch<{ games: { id: string; status: string }[] }>(
    page,
    'GET',
    '/api/games',
  );
  return res.data.games.find((g) => g.id === id)?.status ?? 'missing';
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(300_000);
  admin = await browser.newContext({ baseURL: ORIGIN, colorScheme: 'dark' });
  page = await admin.newPage();
  totp = await signIn(page);
  const enroll = await enrollServer(page, totp, AGENT_NAME, 'Raspberry Pi');
  expect(enroll.status).toBe(200);
  await setModules(page, totp, { games: true });
  agent = new SimAgent({
    url: AGENT_URL,
    name: AGENT_NAME,
    token: enroll.data.token,
    games: true,
    ramUsed: 2 * 1024 ** 3,
    ramTotal: 32 * 1024 ** 3,
  });
  await agent.connect();
  const created = await pageFetch<{ game: { id: string } }>(page, 'POST', '/api/games', {
    templateId: 'minecraft-java',
    serverId: agent.serverId,
    name: GAME,
    values: {},
  });
  expect(created.status).toBe(202);
  gameId = created.data.game.id;
  await expect.poll(() => gameStatus(gameId), { timeout: 90_000, intervals: [1000] }).toBe('ok');
});

test.afterAll(async () => {
  agent?.disconnect();
  await friendCtx?.close();
  await admin?.close();
});

test('the friend portal shows the game with rights and starts it from the tile', async ({
  browser,
}) => {
  const made = await stepUpCall<{ urls: { tailnet: string } }>(page, totp, 'POST', '/api/friends', {
    name: FRIEND,
    expires: '7d',
    grants: [{ gameId, perms: ['power', 'wish'] }],
  });
  expect(made.status).toBe(201);
  const token = made.data.urls.tailnet.split('/s/')[1] ?? '';
  const stop = await pageFetch(page, 'POST', `/api/games/${gameId}/stop`);
  expect(stop.status).toBe(200);
  await expect.poll(() => gameStatus(gameId), { timeout: 30_000 }).toBe('off');

  friendCtx = await browser.newContext({
    ...guestOptions(),
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
  });
  const friend = await friendCtx.newPage();
  await friend.goto(`${ORIGIN}/s/${token}`);
  await expect(friend.getByRole('heading', { level: 1 })).toHaveText(`Hallo ${FRIEND}`);
  const tile = friend.locator('.hz-tile').filter({ hasText: GAME });
  await expect(tile).toContainText('Du darfst: Starten und Stoppen · Wünsche');
  await tile.getByRole('button', { name: `${GAME} starten` }).click();
  await expect.poll(() => gameStatus(gameId), { timeout: 30_000 }).not.toBe('off');
  // Nothing about the server or other friends on the page.
  await expect(friend.locator('body')).not.toContainText(AGENT_NAME);
});

test('M39 Teil 2: a game invitation becomes a new friend, a revoked one is dead', async ({
  browser,
}) => {
  const made = await stepUpCall<{ urls: { tailnet: string } }>(page, totp, 'POST', '/api/invites', {
    kind: 'game',
    label: 'Jonas',
    expires: '1d',
    access: '30d',
    gameId,
    perms: ['wish'],
  });
  expect(made.status).toBe(201);
  const token = made.data.urls.tailnet.split('/s/e/')[1] ?? '';
  expect(token).toHaveLength(43);

  const ctx = await browser.newContext({
    ...guestOptions(),
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
  });
  const guest = await ctx.newPage();
  await guest.goto(`${ORIGIN}/s/e/${token}`);
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Einladung');
  await expect(guest.locator('body')).toContainText(GAME);
  // M44: the invitation makes a lasting account (user name and password).
  await guest.getByLabel('Benutzername').fill('jonas');
  await guest.getByLabel('Passwort', { exact: true }).fill('jonas-passwort-42');
  await guest.getByLabel('Passwort wiederholen').fill('jonas-passwort-42');
  await guest.getByRole('button', { name: 'Annehmen' }).click();
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Hallo Jonas');
  await expect(guest).toHaveURL(`${ORIGIN}/s/login`);
  await expect(guest.locator('body')).toContainText('Angemeldet als jonas');
  await expect(
    guest.locator('.hz-tile').filter({ hasText: GAME }).filter({ hasText: 'Du darfst' }),
  ).toContainText('Du darfst: Wünsche');
  // The invitation shows as redeemed in the portal.
  await expect(guest.locator('.hz-tile').filter({ hasText: 'Deine Einladungen' })).toContainText(
    GAME,
  );

  // Sign out, then back in with user name and password.
  await guest.getByRole('button', { name: 'Abmelden' }).click();
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Anmelden');
  await guest.getByLabel('Benutzername').fill('jonas');
  await guest.getByLabel('Passwort').fill('jonas-passwort-42');
  await guest.getByRole('button', { name: 'Anmelden' }).click();
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Hallo Jonas');

  // Used once: the same invitation page now says it is no longer valid.
  await guest.goto(`${ORIGIN}/s/e/${token}`);
  await expect(guest.locator('body')).toContainText('Diese Einladung gilt nicht mehr.');

  // A revoked invitation is dead at once.
  const second = await stepUpCall<{ invite: { id: string }; urls: { tailnet: string } }>(
    page,
    totp,
    'POST',
    '/api/invites',
    { kind: 'game', label: 'Ben', expires: '1d', access: '1d', gameId, perms: ['wish'] },
  );
  expect(second.status).toBe(201);
  const revoked = await pageFetch(page, 'POST', `/api/invites/${second.data.invite.id}/revoke`);
  expect(revoked.status).toBe(200);
  await guest.goto(`${ORIGIN}/s/e/${second.data.urls.tailnet.split('/s/e/')[1] ?? ''}`);
  await expect(guest.locator('body')).toContainText('Diese Einladung gilt nicht mehr.');
  await ctx.close();
});

test('sign-up link: the admin picks only a role, the person registers and lands signed in', async ({
  browser,
}) => {
  await page.goto('/games/friends');
  await page.getByRole('button', { name: 'Freund einladen' }).click();
  const dialog = page.getByRole('dialog', { name: 'Einladungslink erstellen' });
  await expect(dialog.getByLabel('Wofür')).toHaveValue('account');
  await dialog.getByLabel('Für wen').fill('Mia');
  await dialog.getByLabel('Rolle').selectOption('trusted');
  // No rights per game here: the role decides.
  await expect(dialog.getByRole('switch')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Link erstellen' }).click();
  await answerStepUpIfAsked(page, totp);
  const done = page.getByRole('dialog', { name: 'Einladung für Mia' });
  const url = ((await done.locator('.app-copy-inline').last().textContent()) ?? '').trim();
  const token = /\/s\/e\/([A-Za-z0-9_-]{43})$/.exec(url)?.[1] ?? '';
  expect(token, url).toHaveLength(43);
  await done.getByRole('button', { name: 'Fertig' }).click();

  const ctx = await browser.newContext({
    ...guestOptions(),
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
  });
  const guest = await ctx.newPage();
  await guest.goto(`${ORIGIN}/s/e/${token}`);
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Registrieren');
  await expect(guest.locator('body')).toContainText('Deine Rolle: Vertraut.');
  await guest.getByLabel('Benutzername').fill('mia');
  await guest.getByLabel('Passwort', { exact: true }).fill('mia-passwort-4242');
  await guest.getByLabel('Passwort wiederholen').fill('mia-passwort-4242');
  await guest.getByRole('button', { name: 'Konto anlegen' }).click();
  await expect(guest.getByRole('heading', { level: 1 })).toHaveText('Hallo Mia');
  await expect(guest.locator('body')).toContainText('Angemeldet als mia');
  await ctx.close();
});

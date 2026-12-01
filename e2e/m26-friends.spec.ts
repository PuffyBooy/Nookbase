import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  answerStepUpIfAsked,
  enrollServer,
  ORIGIN,
  setModules,
  signIn,
  stepUpCall,
  type Totp,
} from './helpers/auth.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M26 smoke (docs/ROADMAP.md): the admin invites a friend with two game servers on
 * /games/friends, the friend opens the personal link and sees both, opens one, enters
 * the Minecraft name for the whitelist, and a revoke ends the link at once (410, then
 * "Link widerrufen." on the page). Shared core with a simulated agent, like M7.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const RUN = Date.now().toString(36);
// Unique per run: a retried beforeAll must not hit the names of the first try (409).
const AGENT_NAME = `oracle-m26-${RUN}`;
const GAMES = [`fr-survival-${RUN}`, `fr-creative-${RUN}`];
const FRIEND = 'Lena';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let admin: BrowserContext;
let page: Page;
let friendCtx: BrowserContext;
let friend: Page;
let agent: SimAgent;
let totp: Totp;
let link = '';
let token = '';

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

async function gameStatus(id: string): Promise<string> {
  const res = await api<{ games: { id: string; status: string }[] }>('GET', '/api/games');
  return res.data.games.find((g) => g.id === id)?.status ?? 'missing';
}

test.beforeAll(async ({ browser }) => {
  // Hooks get the default 30 s; signIn and step-up may wait for a fresh TOTP window,
  // then each game setup polls until online.
  test.setTimeout(300_000);
  admin = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await admin.newPage();
  totp = await signIn(page);
  const enroll = await enrollServer(page, totp, AGENT_NAME, 'Oracle Cloud');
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

  for (const name of GAMES) {
    const created = await api<{ game: { id: string } }>('POST', '/api/games', {
      templateId: 'minecraft-java',
      serverId: agent.serverId,
      name,
      values: {},
    });
    expect(created.status, name).toBe(202);
    const id = created.data.game.id;
    await expect.poll(() => gameStatus(id), { timeout: 90_000, intervals: [1000] }).toBe('ok');
  }
});

test.afterAll(async () => {
  agent?.disconnect();
  await friendCtx?.close();
  await admin?.close();
});

test('a friend with a personal link for two game servers shows on the friends page', async () => {
  // Inviting in the UI is the sign-up link now (m38-portal); the personal link of M26
  // stays as an API path for existing setups.
  await page.goto('/games/friends');
  const games = await api<{ games: { id: string; name: string }[] }>('GET', '/api/games');
  const grants = games.data.games
    .filter((g) => GAMES.includes(g.name))
    .map((g) => ({ gameId: g.id, perms: ['power', 'whitelist_request'] }));
  expect(grants).toHaveLength(GAMES.length);
  const made = await stepUpCall<{ urls: { tailnet: string } }>(page, totp, 'POST', '/api/friends', {
    name: FRIEND,
    expires: '30d',
    grants,
  });
  expect(made.status).toBe(201);
  link = made.data.urls.tailnet;
  const m = /\/s\/([A-Za-z0-9_-]{43})$/.exec(link);
  expect(m, `friend url: ${link}`).not.toBeNull();
  token = m?.[1] ?? '';

  await page.reload();
  const row = page.getByTestId('friend').filter({ hasText: FRIEND });
  await expect(row).toHaveCount(1);
  for (const name of GAMES) await expect(row).toContainText(name);
});

test('the friend sees both games, opens one and enters the Minecraft name', async ({ browser }) => {
  friendCtx = await browser.newContext({
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  friend = await friendCtx.newPage();
  // The token never leaves the origin and is never in a request URL other than the page.
  const leaks: string[] = [];
  friend.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin !== ORIGIN || (u.pathname.includes(token) && r.resourceType() !== 'document')) {
      leaks.push(r.url());
    }
  });

  await friend.goto(`${ORIGIN}/s/${token}`);
  await expect(friend.getByRole('heading', { level: 1 })).toHaveText(`Hallo ${FRIEND}`);
  for (const name of GAMES) {
    await expect(friend.getByRole('button', { name: `${name} öffnen` })).toBeVisible();
  }
  await expect(friend.locator('a')).toHaveCount(0);

  await friend.getByRole('button', { name: `${GAMES[0]} öffnen` }).click();
  await expect(friend.getByRole('heading', { level: 1 })).toHaveText(GAMES[0] ?? '');
  await friend.getByRole('button', { name: 'Alle Gameserver' }).click();
  await expect(friend.getByRole('heading', { level: 1 })).toHaveText(`Hallo ${FRIEND}`);

  const wl = friend.locator('.hz-tile').filter({ hasText: 'Minecraft-Name' });
  await wl.getByLabel('Minecraft-Name').fill('Max Muster');
  await wl.getByRole('button', { name: 'Eintragen' }).click();
  await expect(wl.getByLabel('Minecraft-Name')).toHaveAttribute('aria-invalid', 'true');
  await wl.getByLabel('Minecraft-Name').fill('Lena_26');
  await wl.getByRole('button', { name: 'Eintragen' }).click();
  await expect(friend.getByText('Whitelist: wartet auf Freigabe')).toHaveCount(GAMES.length);
  expect(leaks).toEqual([]);
});

test('revoking ends the link at once', async () => {
  const row = page.getByTestId('friend').filter({ hasText: FRIEND });
  await row.getByRole('button', { name: `${FRIEND} widerrufen` }).click();
  const confirm = page.getByRole('dialog', { name: `${FRIEND} widerrufen?` });
  await confirm.getByRole('button', { name: 'Widerrufen' }).click();
  await answerStepUpIfAsked(page, totp);
  await expect(confirm).toHaveCount(0);
  await expect(row.getByRole('button', { name: `${FRIEND} löschen` })).toBeVisible();

  const status = await friend.evaluate(async (t) => {
    const res = await fetch('/s/api/friend', { headers: { Authorization: `Share ${t}` } });
    return res.status;
  }, token);
  expect(status).toBe(410);
  await friend.getByRole('button', { name: 'Aktualisieren' }).click();
  await expect(friend.getByRole('heading', { level: 1 })).toHaveText('Link widerrufen.');
});

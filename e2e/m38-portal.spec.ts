import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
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

  friendCtx = await browser.newContext({ colorScheme: 'dark', timezoneId: 'Europe/Vienna' });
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

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, setModules, signIn, type Totp } from './helpers/auth.js';
import { hexId, SimAgent, type SimContainer } from './helpers/sim-agent.js';

/**
 * M37 Live-Karte (docs/M37-LIVE-KARTE-PLAN.md) against the real core and two simulated agents:
 * - /map shows the core, both servers, the stack with its containers and the NAS.
 * - Clicking a server opens its details with the Tailscale link; Enter on a focused node too.
 * - An agent drops: its node turns DOWN and the link "getrennt", live without a reload.
 * - List view and wall view; axe without serious findings; the API carries no Tailscale IP.
 */

const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const HOME = `heim-m37-${SUFFIX}`;
const NAS = `nas-m37-${SUFFIX}`;
const HOME_IP = '100.88.37.11';
// The shared core keeps what a failed attempt created: on a retry beforeAll runs
// again, so stack and container names carry a short per-attempt tag too (short,
// so the labels are not clipped in the boxes).
const TAG = SUFFIX.slice(-4);
const STACK = `mapcloud-${TAG}`;
const DB = `mapc-db-${TAG}`;
const APP = `mapc-app-${TAG}`;
const PIHOLE = `pihole-${TAG}`;

test.describe.configure({ mode: 'serial', timeout: 120_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let home: SimAgent;
let nas: SimAgent;
let homeId = '';
const findings: string[] = [];

function ctr(name: string, project?: string): SimContainer {
  return {
    dockerId: hexId(),
    name,
    image: `${name}:latest`,
    ...(project ? { composeProject: project, composeService: name } : {}),
    state: 'running',
    health: 'none',
    statusText: 'Up 2 hours',
    ports: [],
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

const node = (p: Page, label: string) =>
  p.locator(`[data-node]:has(text.app-map-label:text-is("${label}"))`);

test.beforeAll(async ({ browser }) => {
  test.setTimeout(120_000);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1400, height: 900 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  await setModules(page, totp, { storage: true });
  const e1 = await enrollServer(page, totp, HOME, 'Wohnzimmer');
  expect(e1.status).toBe(200);
  home = new SimAgent({
    url: AGENT_URL,
    name: HOME,
    token: e1.data.token,
    tailscaleIp: HOME_IP,
    containers: [ctr(DB, STACK), ctr(APP, STACK), ctr(PIHOLE)],
  });
  await home.connect();
  homeId = home.serverId ?? '';
  const e2 = await enrollServer(page, totp, NAS, 'Abstellraum');
  expect(e2.status).toBe(200);
  nas = new SimAgent({
    url: AGENT_URL,
    name: NAS,
    token: e2.data.token,
    containers: [],
    storage: {
      platform: { kind: 'ugreen', vendor: 'UGREEN', model: 'DXP2800' },
      smart: 'off',
      arrays: [],
      volumes: [],
      disks: [],
    },
  });
  await nas.connect();
});

test.afterAll(async () => {
  home?.disconnect();
  nas?.disconnect();
  await context?.close();
});

test('map shows servers, stacks, containers and the NAS; click opens details', async () => {
  await page.goto('/map');
  await expect(page.getByTestId('map-svg')).toBeVisible({ timeout: 15_000 });
  await expect(node(page, 'Zentrale')).toBeVisible();
  await expect(node(page, HOME)).toBeVisible();
  await expect(node(page, STACK)).toBeVisible();
  await expect(node(page, DB)).toBeVisible();
  await expect(node(page, PIHOLE)).toBeVisible();
  await expect(node(page, NAS)).toHaveAccessibleName(/, NAS, (Warnung|Läuft)/, {
    timeout: 20_000,
  });
  await expect(node(page, HOME)).toHaveAccessibleName(/ (UP|WARN)( [^,]*)?, Server, /);

  await node(page, HOME).click();
  const details = page.getByTestId('map-details');
  await expect(details).toContainText('Tailscale · verbunden');
  await expect(details).toContainText(STACK);
  await expect(page.getByRole('link', { name: 'Server öffnen' })).toHaveAttribute(
    'href',
    `/servers/${homeId}`,
  );
  await page.screenshot({ path: 'test-results/m37/map-dark.png' });
  await axe(page, 'map-dark');

  // Keyboard: focus a node and press Enter.
  await node(page, PIHOLE).focus();
  await page.keyboard.press('Enter');
  await expect(details).toContainText('Container');
  await expect(node(page, PIHOLE)).toHaveAttribute('aria-pressed', 'true');

  const api = await page.evaluate(async () => (await fetch('/api/map')).text());
  expect(api).toContain(HOME);
  expect(api).not.toContain(HOME_IP);
});

test('a node half outside the viewport opens on click', async () => {
  // With many servers on the map some boxes sit at the edge of the viewport. Its
  // focus on pointerdown must not re-centre the view, or the click is lost.
  await page.goto('/map');
  const vp = page.locator('.app-map-viewport');
  await expect(node(page, HOME)).toBeVisible({ timeout: 15_000 });
  await vp.focus();
  for (let i = 0; i < 6; i++) await page.keyboard.press('+');
  let placed = false;
  for (let i = 0; i < 120 && !placed; i++) {
    const v = await vp.boundingBox();
    const b = await node(page, HOME).boundingBox();
    if (!v || !b) break;
    const right = v.x + v.width;
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    if (cy < v.y + 20) await page.keyboard.press('ArrowUp');
    else if (cy > v.y + v.height - 20) await page.keyboard.press('ArrowDown');
    else if (cx >= right - 8) await page.keyboard.press('ArrowRight');
    else if (b.x + b.width <= right + 4) await page.keyboard.press('ArrowLeft');
    else placed = true;
  }
  expect(placed).toBe(true);
  await node(page, HOME).click();
  await expect(page.getByTestId('map-details')).toContainText('Tailscale · verbunden');
  await expect(node(page, HOME)).toHaveAttribute('aria-pressed', 'true');
});

test('an agent that drops: its link turns down live', async () => {
  await page.goto('/map');
  await node(page, HOME).click();
  await expect(page.getByTestId('map-details')).toContainText('Tailscale · verbunden');
  home.disconnect();
  await expect(page.getByTestId('map-details')).toContainText('Tailscale · getrennt', {
    timeout: 30_000,
  });
  // The link is drawn dashed (down), the server status follows the usual offline rules.
  await expect(
    page.locator('path.app-map-edge-tailscale.app-map-edge-hot.app-map-edge-down'),
  ).toHaveCount(1);
  await home.connect();
  await expect(page.getByTestId('map-details')).toContainText('Tailscale · verbunden', {
    timeout: 30_000,
  });
});

test('list view and wall view', async () => {
  await page.goto('/map');
  await page.getByRole('button', { name: 'Liste' }).click();
  const list = page.getByRole('list', { name: 'Alle Geräte und Dienste' });
  await expect(list).toContainText(HOME);
  await expect(list).toContainText(APP);
  await axe(page, 'map-list');

  await page.goto('/map?wand=1');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'wall');
  await expect(node(page, HOME)).toBeVisible({ timeout: 15_000 });
  await page.screenshot({ path: 'test-results/m37/map-wall.png' });
  await axe(page, 'map-wall');
  await page.getByRole('link', { name: 'Wandansicht beenden' }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'wall');
  expect(findings).toEqual([]);
});

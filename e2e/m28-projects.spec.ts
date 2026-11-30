import { mkdirSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { enrollServer, ORIGIN, setModules, signIn, type Totp } from './helpers/auth.js';
import { SimAgent } from './helpers/sim-agent.js';

/**
 * M28 Projekte hosten (docs/ROADMAP.md) against the real core and a simulated agent:
 * module projects on, "Projekt hinzufügen" with a repo link, "Erkennen" reads the repo
 * on the server (project.inspect), the detected static site is created and deployed
 * (project.build, compose.write/up, HTTP check), then it shows up in the list and the
 * detail page says "läuft". The fake agent answers the project actions like project.ts.
 * Screenshots in test-results/screenshots/m28/.
 */

const SHOTS = 'test-results/screenshots/m28';
const AGENT_URL = `${ORIGIN.replace(/^http/, 'ws')}/agent`;
const SUFFIX = Date.now().toString(36);
const SERVER = `heim-m28-${SUFFIX}`;
const PROJECT = `site-${SUFFIX}`;
const REPO = `https://github.com/e2e/${PROJECT}`;
const SHA = 'abcdef0'.repeat(6).slice(0, 40);
const TS_IP = '100.64.0.28';

test.describe.configure({ mode: 'serial', timeout: 180_000 });

let context: BrowserContext;
let page: Page;
let totp: Totp;
let agent: SimAgent | undefined;

/** compose.write -> services of the next compose.up; compose.up -> running services. */
const running = new Map<string, string>();
let pending: string[] = [];
const images = new Set<string>();

function projectRpc(
  rpc: { id: string; action: string; params: Record<string, unknown> },
  send: (msg: object) => void,
): boolean {
  const { id, params } = rpc;
  const ok = (data: unknown): true => {
    send({ type: 'rpc.result', id, ok: true, data });
    return true;
  };
  const name = String(params.name ?? '');
  switch (rpc.action) {
    case 'project.inspect':
      return ok({
        sha: SHA,
        entries: [
          { name: 'index.html', type: 'file' },
          { name: 'style.css', type: 'file' },
        ],
        sub: { public: [], dist: [] },
        files: {},
        tooLarge: [],
      });
    case 'project.build':
      ok({ streamId: id });
      send({
        type: 'stream.data',
        streamId: id,
        channel: 'stdout',
        chunk: 'Step 1/4 : FROM caddy\n',
      });
      images.add(`hz-project-${name}:${String(params.sha).slice(0, 12)}`);
      send({ type: 'stream.end', streamId: id, code: 0 });
      return true;
    case 'project.status':
      return ok({
        containers: [...running.entries()].map(([service, startedAt]) => ({
          name: `hzp-${name}-${service.replace('app-', '')}`,
          service,
          state: 'running',
          running: true,
          startedAt,
          restartCount: 0,
        })),
        images: [...images],
      });
    case 'project.cleanup':
      return ok({ removed: 0 });
    case 'compose.write': {
      if (!String(params.dir ?? '').startsWith('/opt/homelab/projects/')) return false;
      const files = params.files as Record<string, string>;
      pending = [...(files['compose.yml'] ?? '').matchAll(/^ {2}([a-z0-9-]+):$/gm)].map(
        (m) => m[1] ?? '',
      );
      return ok({ dir: params.dir, files: Object.keys(files) });
    }
    case 'compose.up': {
      if (!String(params.dir ?? '').startsWith('/opt/homelab/projects/')) return false;
      for (const s of [...running.keys()]) if (!pending.includes(s)) running.delete(s);
      for (const s of pending) if (!running.has(s)) running.set(s, new Date().toISOString());
      return ok({ output: '' });
    }
    case 'check.http':
      return ok({ ok: true, ms: 4, status: 200 });
    case 'proxy.set':
      return ok({ routes: [], running: false });
    default:
      return false;
  }
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000);
  context = await browser.newContext({
    baseURL: ORIGIN,
    colorScheme: 'dark',
    timezoneId: 'Europe/Vienna',
    viewport: { width: 1280, height: 900 },
  });
  page = await context.newPage();
  totp = await signIn(page);
  await setModules(page, totp, { projects: true });
  // Retry-safe: a retry loads the spec again with a new suffix (new server, new project).
  const enroll = await enrollServer(page, totp, SERVER, 'Keller');
  expect(enroll.status).toBe(200);
  agent = new SimAgent({
    url: AGENT_URL,
    name: SERVER,
    token: enroll.data.token,
    containers: [],
    tailscaleIp: TS_IP,
    rpcHook: projectRpc,
  });
  await agent.connect();
});

test.afterAll(async () => {
  agent?.disconnect();
  await context?.close();
});

test('add a project from a repo link: detect, create, deploy, list and detail', async () => {
  mkdirSync(SHOTS, { recursive: true });
  await page.goto('/projects');
  await expect(page.locator('.hz-tile-title', { hasText: 'Projekte' })).toBeVisible();
  await page.getByRole('button', { name: 'Projekt hinzufügen' }).click();

  const dialog = page.getByRole('dialog', { name: 'Projekt hinzufügen' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Repo-Link').fill(REPO);
  await dialog.getByLabel('Zielserver').selectOption(agent?.serverId ?? '');
  await expect(dialog.getByLabel('Projektname')).toHaveValue(PROJECT);
  await dialog.getByRole('button', { name: 'Erkennen', exact: true }).click();
  await expect(dialog.getByText('Erkannt: Statische Seite')).toBeVisible();
  await expect(dialog.getByLabel('Port im Container')).toHaveValue('8080');
  await page.screenshot({ path: `${SHOTS}/projekt-erkannt.png` });
  expect(agent?.rpcs.find((r) => r.action === 'project.inspect')?.params.repoUrl).toBe(REPO);

  await dialog.getByRole('button', { name: 'Anlegen und deployen' }).click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL(/\/projects\/[A-Za-z0-9_-]+$/);
  await expect(page.getByText(PROJECT).first()).toBeVisible();
  await expect(page.getByText('läuft', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await page.screenshot({ path: `${SHOTS}/projekt-detail.png` });

  const actions = agent?.rpcs.map((r) => r.action) ?? [];
  expect(actions).toContain('project.build');
  expect(actions).toContain('compose.up');
  expect(actions).toContain('check.http');

  await page.goto('/projects');
  const row = page.locator('.hz-row', { hasText: PROJECT });
  await expect(row).toBeVisible();
  await expect(row).toContainText('läuft');
  await expect(row).toContainText('nur Tailnet');
  await page.screenshot({ path: `${SHOTS}/projekte.png` });
});

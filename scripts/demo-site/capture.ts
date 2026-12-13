import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { chromium, type Page } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import type { DemoSnapshot } from '../../apps/web/src/demo/types.js';

/**
 * Records the public live demo (docs/DEMO.md): starts a throwaway core with HZ_DEMO=1 on
 * loopback, signs in as a fresh admin, switches the demo modules on and walks the pages
 * in a browser. Every GET /api response and every live frame lands in one JSON file,
 * which the static demo build (VITE_HZ_STATIC_DEMO=1) answers from. Only demo data:
 * the core runs with its own empty data folder and no real connections.
 *
 *   pnpm build && pnpm exec tsx scripts/demo-site/capture.ts [out.json]
 */

const PORT = Number(process.env.HZ_DEMO_CAPTURE_PORT ?? 8177);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const DATA = 'test-results/data-demo-site';
const OUT = process.argv[2] ?? 'apps/web/demo-snapshot.json';
const SETUP_TOKEN = 'demo-site-setup-token-0123456789abcdef';
/** Throwaway credentials of the capture core; it is deleted right after. */
const USER = 'demo';
const PASSWORD = 'demo-capture-only-never-used-elsewhere';

/**
 * Modules switched on in the demo: the ones with demo data. GitHub, Home Assistant, cloud,
 * door, SwitchBot, printer and projects would only show their setup forms.
 */
const DEMO_MODULES = [
  'games',
  'storage',
  'apps',
  'finance',
  'tasks',
  'selfheal',
  'speedtest',
  'domains',
  'logsearch',
  'vulnscan',
  'fail2ban',
] as const;

/** Start pages of the walk; detail links found on them are followed one level. */
const DEMO_ROUTES = [
  '/',
  '/servers',
  '/containers',
  '/vms',
  '/games',
  '/games/friends',
  '/games/accounts',
  '/websites',
  '/network',
  '/alerts',
  '/apps',
  '/internet',
  '/automation',
  '/logs',
  '/security',
  '/suggestions',
  '/map',
  '/rack',
  '/finance',
  '/storage',
  '/settings',
];

let lastStep = -1;
async function freshCode(totp: TOTP): Promise<string> {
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
      const res = await fetch(`${ORIGIN}/api/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('demo capture core did not start');
}

async function postJson(page: Page, path: string, method: string, body: unknown): Promise<number> {
  return page.evaluate(
    async ([p, m, b]) => {
      const res = await fetch(p, {
        method: m,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(b),
      });
      return res.status;
    },
    [path, method, body] as const,
  );
}

async function main(): Promise<void> {
  rmSync(DATA, { recursive: true, force: true });
  mkdirSync(DATA, { recursive: true });
  const core: ChildProcess = spawn('node', ['apps/core/dist/index.js'], {
    // Only what the core needs: no HZ_* settings of the developer's shell leak in.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      HZ_HOST: '127.0.0.1',
      HZ_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'),
      HZ_PORT: String(PORT),
      HZ_DATA_DIR: DATA,
      HZ_SETUP_TOKEN: SETUP_TOKEN,
      HZ_DEMO: '1',
      HZ_SETUP_WIZARD: '0',
      HZ_DEFAULT_LANGUAGE: 'en',
      NODE_ENV: 'test',
    },
    stdio: 'ignore',
  });
  const browser = await chromium.launch();
  try {
    await waitForHealth();
    const context = await browser.newContext({
      baseURL: ORIGIN,
      colorScheme: 'dark',
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    // First admin of the throwaway core.
    await page.goto(`/setup#token=${SETUP_TOKEN}`);
    await page.getByLabel('Username').fill(USER);
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await page.getByLabel('Repeat password').fill(PASSWORD);
    await page.getByRole('button', { name: 'Next' }).click();
    const secret = await page.getByTestId('totp-secret').getAttribute('data-secret');
    const totp = new TOTP({ secret: Secret.fromBase32(secret ?? ''), digits: 6, period: 30 });
    await page.getByLabel('Code from the app').fill(await freshCode(totp));
    await page.getByRole('button', { name: 'Confirm' }).click();
    await page.getByRole('button', { name: 'I have saved them' }).click();
    await page.waitForURL(`${ORIGIN}/`);

    // Modules with demo data on (needs a fresh step-up).
    const stepUp = await postJson(page, '/api/auth/step-up', 'POST', {
      code: await freshCode(totp),
    });
    if (stepUp !== 200) throw new Error(`step-up failed: ${stepUp}`);
    const modules = Object.fromEntries(DEMO_MODULES.map((m) => [m, true]));
    const put = await postJson(page, '/api/settings/modules', 'PUT', modules);
    if (put !== 200) throw new Error(`modules failed: ${put}`);

    const snapshot: DemoSnapshot = {
      capturedAt: new Date().toISOString(),
      responses: {},
      live: { snapshots: {}, updates: [] },
    };
    page.on('response', async (res) => {
      const req = res.request();
      const url = new URL(req.url());
      if (req.method() !== 'GET' || !url.pathname.startsWith('/api/')) return;
      if (url.pathname.startsWith('/api/auth/') && url.pathname !== '/api/auth/state') return;
      if (!(res.headers()['content-type'] ?? '').includes('application/json')) return;
      try {
        const key = url.pathname + url.search;
        snapshot.responses[key] = { status: res.status(), body: await res.json() };
      } catch {
        // body gone (navigation); the next visit records it again
      }
    });
    page.on('websocket', (ws) => {
      ws.on('framereceived', ({ payload }) => {
        if (typeof payload !== 'string') return;
        const msg = JSON.parse(payload) as { type: string; topic?: string; data?: unknown };
        if (msg.type === 'snapshot' && msg.topic) snapshot.live.snapshots[msg.topic] = msg.data;
        else if (msg.type === 'update' && snapshot.live.updates.length < 400)
          snapshot.live.updates.push(msg);
      });
    });

    // Walk the pages; then follow detail links one level down.
    const seen = new Set<string>();
    const queue = [...DEMO_ROUTES];
    while (queue.length > 0 && seen.size < 160) {
      const path = queue.shift() as string;
      if (seen.has(path)) continue;
      seen.add(path);
      await page.goto(path);
      await page.waitForLoadState('networkidle').catch(() => undefined);
      await page.waitForTimeout(600);
      const links = await page.$$eval('main a[href^="/"]', (as) =>
        as.map((a) => a.getAttribute('href') ?? ''),
      );
      for (const href of links) {
        const clean = href.split('#')[0] ?? '';
        if (!clean || seen.has(clean) || /\/(setup|login|logout|s\/|welcome)/.test(clean)) continue;
        if (clean.split('/').length > 4) continue;
        queue.push(clean);
      }
    }
    // A few seconds on the overview for live updates.
    await page.goto('/');
    await page.waitForTimeout(12_000);

    const text = JSON.stringify(snapshot);
    // The demo is public: stop on anything that looks like a secret or a real address.
    const leak =
      /ghp_|github_pat_|\.ts\.net|-----BEGIN|recoveryCodes|"(?:token|secret|password)":"[^"]/i.exec(
        text,
      );
    if (leak) throw new Error(`snapshot looks like it holds a secret: ${leak[0]}`);
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, text);
    console.warn(
      `demo snapshot: ${Object.keys(snapshot.responses).length} responses, ` +
        `${Object.keys(snapshot.live.snapshots).length} live topics, ${seen.size} pages -> ${OUT}`,
    );
    await context.close();
  } finally {
    await browser.close();
    core.kill('SIGTERM');
    rmSync(DATA, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, devices } from '@playwright/test';

/** Fixed setup token for e2e only (HZ_SETUP_TOKEN is accepted only with NODE_ENV=test). */
export const E2E_SETUP_TOKEN = 'e2e-setup-token-0123456789abcdef';

/**
 * M42: the specs before M42 assert German texts and expect the overview right after the
 * setup. Their cores start in German without the first-start wizard. e2e/m42-setup.spec.ts
 * starts its own core without these, like a fresh English installation.
 */
export const E2E_LEGACY_UI_ENV = { HZ_DEFAULT_LANGUAGE: 'de', HZ_SETUP_WIZARD: '0' } as const;

/** Ports of the e2e core and the UI gallery; override to run beside another e2e core. */
const PORT = process.env.HZ_E2E_PORT ?? '8099';
const UI_PORT = process.env.HZ_E2E_UI_PORT ?? '5174';

/**
 * Wall time in seconds per spec file (CI, one worker, incl. hooks and TOTP waits), used
 * to split the suite into shards. Rough numbers are enough; new files count as 60 s.
 * Refresh with a JSON reporter run when the split gets lopsided.
 */
const SPEC_SECONDS: Record<string, number> = {
  'm38-door-guest': 332,
  'm30-printer': 168,
  'm9-console': 148,
  'm9-a11y': 134,
  'm39-komfort': 122,
  'm9-wall': 121,
  'm16-m17-servers': 115,
  'm2-servers': 107,
  'm7-share': 100,
  'm10-throttle': 95,
  'm24-extras': 92,
  'm24-suggestions': 90,
  'm24-stack-versions': 89,
  'm23-docker': 81,
  'm37-map': 78,
  'm21-apps': 72,
  'm14-integrations': 71,
  'm31-door': 71,
  'm26-friends': 69,
  'm34-oneclick': 68,
  'm18-ops': 67,
  'm25-github': 65,
  'm40-file-request': 61,
  'm5-github': 60,
  'm11-servers': 60,
  'm13-storage': 51,
  'm22-cloud': 47,
  'm8-ha': 39,
  'm13-backup-target': 35,
  'm20-automatik': 31,
  'm33-cloud': 31,
  'm38-portal': 31,
  'm3-containers': 30,
  'm6-games': 30,
  'm1-ui-gallery': 26,
  'm43-finance': 26,
  'm35-briefing': 22,
  'm4-checks': 21,
  'm1-auth': 19,
  'm27-gameserver-plus': 15,
  'm41-nas': 11,
  'm15-relay': 9,
  'm12-games': 8,
  'm0-shell': 1,
  'm28-projects': 1,
  'm36-lokale-ki': 1,
};

/**
 * HZ_E2E_SHARD=<i>/<n> runs only the spec files of shard i, each shard with its own core
 * (CI runs the shards as parallel jobs). Files go to the shard with the least time so far,
 * longest first. Playwright's own --shard is not used: it would rerun the whole
 * `chromium` project in every shard that has `chromium-late` files.
 */
function shardFiles(): Set<string> | null {
  const m = /^(\d+)\/(\d+)$/.exec(process.env.HZ_E2E_SHARD ?? '');
  if (!m) return null;
  const [index, total] = [Number(m[1]), Number(m[2])];
  if (index < 1 || index > total) throw new Error(`bad HZ_E2E_SHARD ${process.env.HZ_E2E_SHARD}`);
  const files = readdirSync(fileURLToPath(new URL('./e2e', import.meta.url)))
    .filter((f) => f.endsWith('.spec.ts'))
    .map((f) => ({ f, s: SPEC_SECONDS[f.replace(/\.spec\.ts$/, '')] ?? 60 }))
    .sort((a, b) => b.s - a.s || a.f.localeCompare(b.f));
  const load = Array.from({ length: total }, () => 0);
  const mine = new Set<string>();
  for (const { f, s } of files) {
    const target = load.indexOf(Math.min(...load));
    load[target] = (load[target] ?? 0) + s;
    if (target === index - 1) mine.add(f);
  }
  return mine;
}

const shard = shardFiles();
/** Restricts a project's files to the current shard (all files without HZ_E2E_SHARD). */
const inShard = (re: RegExp): RegExp[] =>
  shard
    ? [...shard]
        .filter((f) => re.test(f))
        .map((f) => new RegExp(`(^|/)${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
    : [re];

export default defineConfig({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'off',
  },
  webServer: [
    // Core serves the built web app (run `pnpm build` first).
    {
      command: 'rm -rf test-results/data && node apps/core/dist/index.js',
      url: `http://127.0.0.1:${PORT}/api/health`,
      reuseExistingServer: !process.env.CI,
      env: {
        HZ_SECRET_KEY: Buffer.alloc(32, 0).toString('base64'),
        HZ_PORT: PORT,
        HZ_DATA_DIR: 'test-results/data',
        HZ_SETUP_TOKEN: E2E_SETUP_TOKEN,
        ...E2E_LEGACY_UI_ENV,
        NODE_ENV: 'test',
      },
    },
    // Vite dev server for the dev-only UI gallery (/dev/ui).
    {
      command: `pnpm --filter @hz/web exec vite --port ${UI_PORT} --strictPort`,
      url: `http://127.0.0.1:${UI_PORT}/dev/ui`,
      reuseExistingServer: !process.env.CI,
    },
  ],
  // All specs share one core. Milestones 10+ sort before m2 by name, so they run
  // in a second project after m0-m9 (which expect an empty hub at the start).
  projects: [
    {
      name: 'chromium',
      testMatch: inShard(/(^|\/)m\d-[^/]*\.spec\.ts$/),
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'chromium-late',
      testMatch: inShard(/(^|\/)m\d{2,}-[^/]*\.spec\.ts$/),
      dependencies: ['chromium'],
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});

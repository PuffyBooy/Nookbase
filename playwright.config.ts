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
    { name: 'chromium', testMatch: /m\d-.*\.spec\.ts$/, use: { ...devices['Desktop Chrome'] } },
    {
      name: 'chromium-late',
      testMatch: /m\d{2,}-.*\.spec\.ts$/,
      dependencies: ['chromium'],
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});

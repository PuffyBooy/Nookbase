import { defineConfig, devices } from '@playwright/test';

/** Fixed setup token for e2e only (HZ_SETUP_TOKEN is accepted only with NODE_ENV=test). */
export const E2E_SETUP_TOKEN = 'e2e-setup-token-0123456789abcdef';

/** Core port for e2e; HZ_E2E_PORT lets parallel checkouts run side by side. */
export const E2E_PORT = /^\d{2,5}$/.test(process.env.HZ_E2E_PORT ?? '')
  ? (process.env.HZ_E2E_PORT as string)
  : '8099';
export const E2E_ORIGIN = `http://127.0.0.1:${E2E_PORT}`;

export default defineConfig({
  testDir: './e2e',
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: E2E_ORIGIN,
    trace: 'off',
  },
  webServer: [
    // Core serves the built web app (run `pnpm build` first).
    {
      command: 'rm -rf test-results/data && node apps/core/dist/index.js',
      url: `${E2E_ORIGIN}/api/health`,
      reuseExistingServer: !process.env.CI,
      env: {
        HZ_SECRET_KEY: Buffer.alloc(32, 0).toString('base64'),
        HZ_PORT: E2E_PORT,
        HZ_DATA_DIR: 'test-results/data',
        HZ_SETUP_TOKEN: E2E_SETUP_TOKEN,
        NODE_ENV: 'test',
      },
    },
    // Vite dev server for the dev-only UI gallery (/dev/ui).
    {
      command: 'pnpm --filter @hz/web exec vite --port 5174 --strictPort',
      url: 'http://127.0.0.1:5174/dev/ui',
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

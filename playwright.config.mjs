// Browser end-to-end tests. They start the real server against a disposable
// PostgreSQL database whose name ends in _test (E2E_DATABASE_URL, falling back
// to TEST_DATABASE_URL from .env.test) and drive Chromium through the main flows.
//   npm run test:e2e
import { defineConfig, devices } from '@playwright/test';

const url = process.env.E2E_DATABASE_URL || process.env.TEST_DATABASE_URL;
if (!url || !new URL(url).pathname.endsWith('_test'))
  throw new Error('Set E2E_DATABASE_URL (or TEST_DATABASE_URL) to a database ending in _test.');
const port = Number(process.env.E2E_PORT || 2899);

export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '*.spec.mjs',
  globalSetup: './tests/e2e/global-setup.mjs',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, grep: /@mobile/ },
  ],
  webServer: {
    command: 'node server/migrate.mjs && node server/start.mjs',
    url: `http://127.0.0.1:${port}/api/health`,
    reuseExistingServer: false,
    env: {
      DATABASE_URL: url,
      PORT: String(port),
      HOST: '127.0.0.1',
      NODE_ENV: 'development',
      PUBLIC_ORIGINS: `http://127.0.0.1:${port}`,
      MAIL_TRANSPORT: 'log',
      // Every browser test signs up a fresh account from 127.0.0.1.
      REGISTER_LIMIT_PER_IP: '200',
      LOG_LEVEL: 'warn',
    },
  },
});

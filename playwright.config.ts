import { defineConfig, devices } from '@playwright/test';

// Tests of the shared browser fixture, `files/e2e/fixtures.ts`, in the apps' two layouts.
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  // Most of a test's time is waiting, so CI runs one per core. The development server is short
  // of memory and runs one at a time.
  workers: process.env.CI ? 4 : 1,
  timeout: 60_000,
  // A flaky test here means a flaky fixture in every app.
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: 'list',
  use: { actionTimeout: 20_000 },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'android', use: { ...devices['Pixel 7'] } },
  ],
});

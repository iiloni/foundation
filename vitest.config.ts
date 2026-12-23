import { defineConfig } from 'vitest/config';

// Web files keep the apps' test runner and DOM, so their tests run the same here and there.
export default defineConfig({
  test: { environment: 'jsdom', include: ['files/apps/web/src/**/*.test.{ts,tsx}'] },
});
